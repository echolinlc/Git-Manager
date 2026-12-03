// src/extension/commands.ts
import * as vscode from 'vscode';
import { basename, join } from 'path';
import {
  planSwitch, executeSwitch, updateSubmodulesLatest, commitPointerChanges,
  rollbackToPoint, execGit, resolveVersion, scanSubmodules, GitError,
  initSubmodules,
  initSubmodulesRecursive,
} from '../git/index.js';
import { openSubmoduleDiff, registerDiffContentProvider } from '../scm/diffContent.js';
import { showGitlinkDetail } from '../scm/gitlinkDetail.js';
import type { ScmManager } from '../scm/scmManager.js';
import {
  planBatchMulti, collectVersionCandidates, executeBatchPlans, mergeBatchResults, scanDirForRepos,
  collectSubmodulePaths, normalizeRepoPath, mergeDiscovered,
  opKindLabel, isVersionOp, isRecursiveOp,
} from '../orchestrator/index.js';
import type { LayerTarget } from '../orchestrator/index.js';
import type { RollbackPoint, SwitchSubTarget, SwitchPlan, VersionInfo } from '../git/types.js';
import type { SnapshotStore } from './store.js';
import type { StatusBar } from './statusBar.js';
import type { TreeNode } from '../views/treeNodes.js';
import { evaluateHeadTip, type HeadTipCheck } from './lockGuard.js';

/** 会话级回滚点缓存（repoPath → 最近一次操作的回滚点） */
export const lastRollbackPoints = new Map<string, RollbackPoint>();

/**
 * 工作区 git 仓库自动发现（Feature 1/2）：
 * 逐工作区目录扫描，第一遍收集仓库，第二遍收集这些仓库的一级子模块目录，
 * 再过滤掉"恰好是子模块"的发现结果（子模块目录本身是有效 git 仓库，
 * 不剔除会被误注册为独立仓库，父仓库 a 的子模块 b 会与其并列出现）。
 * 返回发现（过滤后）的仓库绝对路径列表；不修改配置与 store。
 */
/**
 * 锁定/提交指针前置检查：父仓库 HEAD 必须在分支尖端。
 * 用本地已知的远程引用（tracking 分支的 refs/remotes 缓存值，可能滞后于远程
 * 实际尖端——对安全护栏足够）判断，不做网络 fetch（fetch 曾阻塞锁定/提交
 * 对话框最多 30 秒）；detached 或落后时返回拒绝原因。
 */
async function checkHeadTip(repoPath: string): Promise<HeadTipCheck> {
  const headName = await execGit(['symbolic-ref', '--short', '-q', 'HEAD'], {
    cwd: repoPath, allowNonZero: true,
  }).then((r) => (r.exitCode === 0 ? r.stdout.trim() : undefined));
  const headSha = (await execGit(['rev-parse', 'HEAD'], { cwd: repoPath })).stdout.trim();
  // 远程尖端：tracking 分支的本地缓存引用；detached 或无 tracking 时 undefined
  let remoteTipSha: string | undefined;
  if (headName) {
    const tracking = await execGit(['rev-parse', '--verify', `${headName}@{upstream}`], {
      cwd: repoPath, allowNonZero: true,
    });
    if (tracking.exitCode === 0) {
      const tip = await execGit(['rev-parse', tracking.stdout.trim()], {
        cwd: repoPath, allowNonZero: true,
      });
      if (tip.exitCode === 0) remoteTipSha = tip.stdout.trim();
    }
  }
  return evaluateHeadTip(headName, headSha, remoteTipSha);
}

export async function autoDiscoverRepos(store: SnapshotStore): Promise<string[]> {
  const folders = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
  const found: string[] = [];
  for (const f of folders) found.push(...await scanDirForRepos(f));
  if (!found.length) return [];
  // 第二遍：收集发现仓库 + 已配置仓库的子模块目录，剔除它们（避免父仓库的子模块被注册为独立仓库）
  const subDirs = await collectSubmodulePaths([...new Set([...store.getRepos(), ...found])]);
  return found.filter((p) => !subDirs.has(normalizeRepoPath(p)));
}

/**
 * 从一批仓库路径中剔除"是其他仓库子模块目录"的路径（归一化比较）。
 * 旧配置迁移 / 激活自动扫描共用；激活自动扫描与 scanWorkspace 的合并走
 * repoRegistry.mergeDiscovered（同一子模块目录剔除规则）。
 * 传入列表本身也会参与子模块收集（列表内父仓库的 .gitmodules 决定哪些是子模块目录）。
 */
export async function filterOutSubmodulePaths(paths: string[]): Promise<string[]> {
  const unique = [...new Set(paths)];
  if (!unique.length) return [];
  const subDirs = await collectSubmodulePaths(unique);
  return unique.filter((p) => !subDirs.has(normalizeRepoPath(p)));
}

/**
 * repoPaths 配置写入目标（工作区作用域，对齐原生 Git 扩展行为）：
 * 仓库列表跟随当前打开的文件夹保存——每个窗口只看到自己的列表，
 * 不再泄漏到全局配置。单文件夹窗口写 Workspace（落盘该文件夹的
 * .vscode/settings.json）；多根工作区写第一根的 WorkspaceFolder。
 * 读取无需指定目标：VSCode 按同样的优先级解析
 * （WorkspaceFolder → Workspace → Global 兜底）。
 */
export function repoPathsTarget(): vscode.ConfigurationTarget {
  if ((vscode.workspace.workspaceFolders?.length ?? 0) > 1) {
    return vscode.ConfigurationTarget.WorkspaceFolder;
  }
  return vscode.ConfigurationTarget.Workspace;
}

/** 把仓库路径合并进配置 + store 并刷新（addRepo/scanWorkspace/自动发现共用） */
export async function addRepoPaths(merged: string[], store: SnapshotStore): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('git-manager');
  await cfg.update('repoPaths', merged, repoPathsTarget());
  store.setRepos(merged);
  await store.refreshAll();
}

export function registerCommands(
  context: vscode.ExtensionContext,
  store: SnapshotStore,
  provider: { refresh(): void },
  statusBar: StatusBar,
  scmManager?: ScmManager,
): void {
  const reg = (id: string, fn: (...args: never[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  reg('gitManager.refresh', async () => {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Git Manager: 采集仓库状态…' },
      () => store.refreshAll(),
    );
  });

  reg('gitManager.addRepo', async () => {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      openLabel: '选择 dev 仓库目录',
    });
    if (!picked?.length) return;
    const added = picked[0].fsPath;
    const cfg = vscode.workspace.getConfiguration('git-manager');
    const current: string[] = cfg.get('repoPaths') ?? [];
    await addRepoPaths([...new Set([...current, added])], store);
  });

  reg('gitManager.scanWorkspace', async () => {
    const found = await autoDiscoverRepos(store);
    if (!found.length) {
      void vscode.window.showInformationMessage('工作区中未发现 git 仓库');
      return;
    }
    const cfg = vscode.workspace.getConfiguration('git-manager');
    const current: string[] = cfg.get('repoPaths') ?? [];
    // 与激活自动扫描共用合并规则：先收集子模块目录，合并去重并剔除
    const subDirs = await collectSubmodulePaths([...new Set([...current, ...found])]);
    await addRepoPaths(mergeDiscovered(current, found, subDirs), store);
    void vscode.window.showInformationMessage(`已追加 ${found.length} 个仓库`);
  });
  // 从管理列表移除（仓库右键；文件不动）：仅从 repoPaths 配置与 store 中移除
  reg('gitManager.removeRepo', async (node: TreeNode) => {
    const repoPath = node.snapshot?.path ?? node.repoPath;
    if (!repoPath) return;
    const repoName = node.snapshot?.name ?? repoPath.split(/[\\/]/).pop() ?? repoPath;
    const confirm = await vscode.window.showWarningMessage(
      `从管理列表移除 ${repoName}？（仓库文件与磁盘内容不受影响）`,
      { modal: true }, '移除',
    );
    if (confirm !== '移除') return;
    const cfg = vscode.workspace.getConfiguration('git-manager');
    const current: string[] = cfg.get('repoPaths') ?? [];
    const filtered = current.filter((p) => p !== repoPath);
    await cfg.update('repoPaths', filtered, repoPathsTarget());
    store.setRepos(filtered);
    await store.refreshAll();
    void vscode.window.showInformationMessage(`已从管理列表移除 ${repoName}`);
  });

  // 仓库克隆（＋ 按钮同位）：输入 URL → 选目标目录 → git clone → 注册到管理列表
  reg('gitManager.cloneRepo', async () => {
    const url = await vscode.window.showInputBox({
      prompt: '远程仓库地址（URL）',
      placeHolder: 'https://host/group/repo.git 或本地路径',
      ignoreFocusOut: true,
    });
    if (!url?.trim()) return;
    const target = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      openLabel: '选择克隆目标位置',
    });
    if (!target?.length) return;
    // 仓库名：URL 尾段去 .git（本地路径同样按尾段取名）
    const tail = url.trim().replace(/\/+$/, '').split(/[\\/]/).pop() ?? 'repo';
    const name = tail.replace(/\.git$/, '') || 'repo';
    const dest = join(target[0].fsPath, name);
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `克隆 ${name}…` },
        () => execGit(['clone', url.trim(), dest], { cwd: target[0].fsPath, timeoutMs: 600_000 }),
      );
    } catch (err) {
      const stderr = err instanceof GitError ? err.stderr : String(err);
      void vscode.window.showErrorMessage(`克隆失败: ${stderr.trim() || String(err)}`);
      return;
    }
    // 自动现场保障：克隆后递归初始化全部子模块并同步到锁定版本（失败不阻断注册，仅提示）
    let initNote = '';
    try {
      const ir = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `初始化子模块: ${name}…` },
        () => initSubmodulesRecursive(dest),
      );
      if (ir.done.length) {
        initNote = `，已自动初始化 ${ir.done.length} 个子模块并同步到锁定版本`;
        const failedNote = ir.failed.map((f) => `${f.path}: ${f.reason}`).join('；');
        if (failedNote) void vscode.window.showWarningMessage(`部分子模块初始化失败: ${failedNote}`);
      }
    } catch {
      // 初始化探测失败（如无子模块的仓库）不阻断克隆结果
    }
    const cfg = vscode.workspace.getConfiguration('git-manager');
    const current: string[] = cfg.get('repoPaths') ?? [];
    await addRepoPaths([...new Set([...current, dest])], store);
    void vscode.window.showInformationMessage(`已克隆并添加 ${name}${initNote}`, '打开').then((pick) => {
      if (pick === '打开') void vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dest));
    });
  });

  // 初始化并同步到锁定（未初始化节点点击 / 右键；auto-init 关闭时的手动入口）：
  // 递归初始化该子模块及其嵌套，并把各层检出拉回父仓库记录的锁定 SHA
  reg('gitManager.initSubmodule', async (node: TreeNode) => {
    if (!node.repoPath || !node.sub) return;
    const sub = node.sub;
    if (sub.initialized) {
      void vscode.window.showInformationMessage(`${sub.path} 已初始化`);
      return;
    }
    const repoName = node.snapshot?.name ?? basename(node.repoPath);
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `初始化并同步子模块: ${sub.path}` },
      () => initSubmodulesRecursive(node.repoPath!),
    );
    const failed = r.failed.map((f) => `${f.path}: ${f.reason}`).join('；');
    showResult(failed
      ? `初始化完成（部分失败）：${failed}`
      : `${repoName} 子模块 ${sub.path} 已初始化并同步到锁定版本`);
    await store.refreshAll();
  });

  reg('gitManager.checkoutRef', async (node: TreeNode) => {
    if (!node.ref) return;
    // 子模块分支/标签行（subFullPath 指向子模块工作目录）：
    // 切换在该子模块目录内执行，不影响父仓库 HEAD
    if (node.subFullPath) {
      await runSwitchFlow(node.subFullPath, node.ref.name, store, statusBar, scmManager);
      return;
    }
    if (!node.repoPath) return;
    await runSwitchFlow(node.repoPath, node.ref.name, store, statusBar, scmManager);
  });

  reg('gitManager.switchToCommit', async (node: TreeNode) => {
    // 指针历史条目：切换父仓库到该提交并同步子模块
    if (!node.repoPath) return;
    const sha = node.history?.commit.sha;
    if (!sha) return;
    await runSwitchFlow(node.repoPath, sha, store, statusBar, scmManager);
  });

  reg('gitManager.updateSubmodulesLatest', async (node: TreeNode) => {
    if (!node.repoPath) return;
    const repoName = node.snapshot?.name ?? node.repoPath.split(/[\\/]/).pop() ?? node.repoPath;
    // 两个菜单入口：updateSubmodulesLatest（非递归，一级子模块）与
    // updateSubmodulesLatestRecursive（含嵌套）——node.recursive 标记区分
    const recursive = (node as TreeNode & { recursive?: boolean }).recursive ?? false;
    const subPath = node.sub?.path ?? '子模块';
    // autoInitSubmodules 开启时先自动初始化未初始化子模块（Feature 4）
    const autoInit = vscode.workspace.getConfiguration('git-manager').get<boolean>('autoInitSubmodules', true);
    let preInit: string[] = [];
    if (autoInit) {
      const r = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `初始化未初始化子模块: ${repoName}` },
        () => initSubmodules(node.repoPath!),
      );
      preInit = r.done;
    }
    const confirm = await vscode.window.showWarningMessage(
      recursive
        ? `更新 ${repoName} 到最新 + 全部子模块（含嵌套）到各自远程分支最新？二者之间不保证历史一致性。`
        : `更新 ${repoName} 的子模块（${subPath}，不含嵌套）到其远程分支最新？`,
      { modal: true }, '更新',
    );
    if (confirm !== '更新') return;
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `更新子模块: ${repoName}` },
      async () => updateSubmodulesLatest(node.repoPath!, {
        recursive,
        autoInit,
        onProgress: (m) => statusBar.setProgress(`更新子模块: ${m}`),
      }),
    );
    const skippedNote = r.skipped.length
      ? `，跳过: ${r.skipped.map((s) => `${s.path}（${s.reason}）`).join('、')}`
      : '';
    showResult(
      (r.success ? '更新完成' : `更新失败: ${r.error}`)
      + (preInit.length ? `（已自动初始化 ${preInit.length} 个子模块）` : '')
      + skippedNote,
    );
    await store.refreshAll();
  });

  // 右键"更新子模块到最新(递归)"：同一处理函数，recursive 标记 = true
  reg('gitManager.updateSubmodulesLatestRecursive', async (node: TreeNode) => {
    await vscode.commands.executeCommand('gitManager.updateSubmodulesLatest', {
      ...node, recursive: true,
    });
  });

  reg('gitManager.lockSubmoduleTo', async (node: TreeNode) => {
    if (!node.repoPath || !node.sub) return;
    const sub = node.sub;
    if (!sub.initialized || !sub.fullPath) return;
    // 锁定前置检查（策略：仅支持分支尖端锁定，防止历史现场被新提交跳过/悬空）
    const tipCheck = await checkHeadTip(node.repoPath);
    if (!tipCheck.ok) {
      void vscode.window.showWarningMessage(`无法锁定：${tipCheck.reason}`, '知道了');
      return;
    }
    // 候选在该子模块工作目录内查询（parentPath=fullPath）
    const cands = await collectVersionCandidates([sub.fullPath], '');
    const picked = await vscode.window.showQuickPick(
      cands.map((c) => ({
        label: c.name,
        description: c.availableInAll ? '' : '⚠ 部分仓库缺少',
        detail: c.kind,
      })),
      { placeHolder: `锁定 ${node.submodulePath ?? sub.path} 到指定版本` },
    );
    if (!picked) return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `检出 ${picked.label}` },
      () => execGit(['checkout', picked.label], { cwd: sub.fullPath }),
    );
    showResult(`${sub.path} 已检出 ${picked.label}，父仓库指针已变更，可提交`);
    await store.refreshAll();
  });

  reg('gitManager.commitPointers', async (node: TreeNode) => {
    if (!node?.repoPath || !node.snapshot) return;
    // 提交指针与锁定同一前提：父仓库必须在分支尖端（防止跳过远程提交/悬空提交）
    const tipCheck = await checkHeadTip(node.repoPath);
    if (!tipCheck.ok) {
      void vscode.window.showWarningMessage(`无法提交指针：${tipCheck.reason}`, '知道了');
      return;
    }
    const paths = node.snapshot.submodules
      .filter((s) => s.initialized && s.headSha !== s.recordedSha)
      .map((s) => s.path);
    if (!paths.length) {
      void vscode.window.showInformationMessage('没有待提交的指针变更');
      return;
    }
    const r = await commitPointerChanges(node.repoPath, paths, `chore: 更新子模块指针 (${paths.join(', ')})`);
    showResult(r.success ? `已提交 ${r.commitSha?.slice(0, 7)}` : `提交失败: ${r.error}`);
    await store.refreshAll();
  });

  reg('gitManager.rollbackRepo', async (node: TreeNode) => {
    if (!node.repoPath) return;
    const point = lastRollbackPoints.get(node.repoPath);
    if (!point) {
      void vscode.window.showInformationMessage('本会话没有该仓库的回滚点');
      return;
    }
    const repoName = node.snapshot?.name ?? node.repoPath.split(/[\\/]/).pop() ?? node.repoPath;
    const confirm = await vscode.window.showWarningMessage(
      `回滚 ${repoName} 到操作前状态（父 ref + 子模块指针级恢复，父仓库工作区改动将丢弃）？`,
      { modal: true }, '回滚',
    );
    if (confirm !== '回滚') return;
    const r = await rollbackToPoint(node.repoPath, point);
    showResult(r.success
      ? (r.failedSubs.length ? `回滚完成，${r.failedSubs.length} 个子模块需人工处理` : '回滚完成')
      : `回滚失败: ${r.error}`);
    await store.refreshAll();
  });

  reg('gitManager.batchOp', async (...args: unknown[]) => {
    // 视图多选：VSCode 传（右键节点, 选中节点数组）；单选只传节点本身。
    // 多选状态由 TreeView canSelectMany 自动附在命令参数上，无需传 treeView 引用。
    const last = args[args.length - 1];
    const raw = Array.isArray(last) ? last : args;
    const nodes = raw.filter(
      (a): a is TreeNode => typeof a === 'object' && a !== null && 'repoPath' in (a as object),
    );
    const repoPaths = nodes.length
      ? [...new Set(nodes.map((n) => n.repoPath).filter((p): p is string => !!p))]
      : store.getRepos();
    await showBatchFlow(repoPaths, store, statusBar);
  });

  // 顶层批量入口（视图标题栏 + 命令面板）：范围为全部管理仓库
  reg('gitManager.batchOpAll', async () => {
    await showBatchFlow(store.getRepos(), store, statusBar);
  });

  reg('gitManager.showPointerHistory', async (node: TreeNode) => {
    if (!node.repoPath || !node.sub) return;
    await vscode.commands.executeCommand('gitManager.overview.focus');
    void vscode.window.showInformationMessage(`展开 ${node.submodulePath ?? node.sub.path} 节点查看指针历史`);
  });

  // ---- SCM 子模块命令 ----

  /** 资源状态点击 diff：参数为 SCM 传入的 (subFullPath, filePath, state) */
  reg('gitManager.openSubmoduleFileDiff', async (subFullPath: string, filePath: string, state: string) => {
    if (state === 'staged') {
      await openSubmoduleDiff(subFullPath, filePath, { staged: true });
    } else if (state === 'untracked') {
      // 左侧空内容：gitmgr uri sha 段用 'empty'（provider 对 empty 返回 ''）
      await openSubmoduleDiff(subFullPath, filePath, { baseSha: 'empty', baseLabel: '(无原始内容)' });
    } else {
      await openSubmoduleDiff(subFullPath, filePath, { baseSha: 'HEAD' });
    }
  });

  /**
   * 从 SCM 资源右键菜单参数定位子模块与相对文件路径。
   * 菜单参数签名 (resourceGroup, resourceState)：resourceState.resourceUri 是文件 Uri。
   * 通过文件 Uri 对 ScmManager 已知 subFullPath 做最长前缀匹配（嵌套子模块时取最深处）。
   */
  function locateSubFile(args: unknown[]): { subFullPath: string; filePath: string } | undefined {
    const uri = args.find((a) => a instanceof vscode.Uri) as vscode.Uri | undefined;
    if (!uri || !scmManager) return undefined;
    const fsPath = uri.fsPath.replace(/\\/g, '/');
    const candidates = scmManager.subFullPaths()
      .map((p) => p.replace(/\\/g, '/').replace(/\/$/, ''))
      .filter((p) => fsPath.startsWith(`${p}/`) || fsPath === p)
      .sort((a, b) => b.length - a.length); // 最长前缀优先
    const subFullPath = candidates[0];
    if (!subFullPath) return undefined;
    return { subFullPath, filePath: fsPath.slice(subFullPath.length + 1) };
  }

  reg('gitManager.stageFile', async (...args: unknown[]) => {
    const loc = locateSubFile(args);
    if (!loc) return;
    await execGit(['add', '--', loc.filePath], { cwd: loc.subFullPath });
    await scmManager?.refreshAll();
    await store.refreshAll();
  });

  reg('gitManager.unstageFile', async (...args: unknown[]) => {
    const loc = locateSubFile(args);
    if (!loc) return;
    await execGit(['reset', '--', loc.filePath], { cwd: loc.subFullPath });
    await scmManager?.refreshAll();
    await store.refreshAll();
  });

  reg('gitManager.discardFile', async (...args: unknown[]) => {
    const loc = locateSubFile(args);
    if (!loc) return;
    const fileName = loc.filePath.split('/').pop() ?? loc.filePath;
    const isUntracked = await execGit(['status', '--porcelain', '--', loc.filePath], { cwd: loc.subFullPath });
    const untracked = /^\?\?/.test(isUntracked.stdout.trim());
    const confirm = await vscode.window.showWarningMessage(
      `放弃对 ${fileName} 的更改？${untracked ? '（未跟踪文件将被删除）' : '该文件将还原到最后一次提交的内容，不可恢复。'}`,
      { modal: true }, '放弃',
    );
    if (confirm !== '放弃') return;
    if (untracked) {
      await execGit(['clean', '-f', '--', loc.filePath], { cwd: loc.subFullPath });
    } else {
      // staged 改动需先 unstage 再 checkout 才能完整还原
      await execGit(['checkout', '--', loc.filePath], { cwd: loc.subFullPath });
    }
    await scmManager?.refreshAll();
    await store.refreshAll();
  });

  reg('gitManager.commitSubmodule', async (...args: unknown[]) => {
    const scmProvider = args.find(
      (a) => typeof a === 'object' && a !== null && 'rootUri' in a,
    ) as { rootUri?: vscode.Uri } | undefined;
    const subFullPath = scmProvider?.rootUri?.fsPath;
    if (!subFullPath || !scmManager) return;
    const scm = scmManager.get(subFullPath) ?? scmManager.get(subFullPath.replace(/\\/g, '/'));
    const message = scm?.sc.inputBox.value;
    if (!scm || !message?.trim()) {
      void vscode.window.showWarningMessage('请先填写提交信息');
      return;
    }
    try {
      await execGit(['add', '-A'], { cwd: subFullPath });
      await execGit(['commit', '-m', message.trim()], { cwd: subFullPath });
      scm.sc.inputBox.value = '';
      await scmManager.refreshAll();
      void vscode.window.showInformationMessage('子模块已提交（父仓库指针可能已变更，可在总览提交指针）');
    } catch (err) {
      void vscode.window.showErrorMessage(`子模块提交失败: ${String(err)}`);
    }
  });

  reg('gitManager.showGitlinkDetail', async (node: TreeNode) => {
    if (!node.repoPath || !node.sub) return;
    await showGitlinkDetail(node.repoPath, node.submodulePath ?? node.sub.path, node.sub.fullPath);
  });
}

/** 父仓库当前 HEAD 展示（分支: main (shortSha)；标签: 标签名；分离: (shortSha)） */
function curHeadDisplay(snap: { head: { kind: string; name?: string; shortSha: string } } | undefined): string {
  const h = snap?.head;
  if (!h || h.kind === 'empty') return '空仓库';
  if (h.kind === 'branch') return `${h.name} (${h.shortSha})`;
  if (h.kind === 'tag') return h.name!;
  return `(${h.shortSha})`;
}

/**
 * 确认框中单个子模块目标的描述行（§9.1 提示链路，父子格式）：
 *   子  softplan      当前：v1.8.2+2  锁定：v1.8.0 — "目标提交主题" (2026-11-20)
 * fromSha/toSha 均在子模块工作目录内做五级解析；
 * 目标提交的主题与日期取自子模块内 `git log -1 <toSha>`（取不到则省略）。
 */
/** 目标提交的主题与日期（供确认框说明"切换到哪个提交"） */
async function describeTargetCommit(
  subFullPath: string,
  toSha: string,
): Promise<{ subject: string; date: string } | undefined> {
  const r = await execGit(
    ['log', '-1', '--format=%s%x00%aI', toSha],
    { cwd: subFullPath, allowNonZero: true },
  );
  if (r.exitCode !== 0) return undefined;
  const [subject, date] = r.stdout.trim().split('\x00');
  if (!subject) return undefined;
  return { subject, date: (date ?? '').slice(0, 10) };
}

async function describeSwitchTarget(
  t: SwitchSubTarget,
  pathPad: number,
  depth: number,
): Promise<string> {
  const indent = '  '.repeat(depth); // 嵌套子模块缩进
  const prefix = '子'.padEnd(2) + '  ';
  const pathCol = (indent + t.path).padEnd(indent.length + pathPad + 2);
  if (!t.initialized || !t.fromSha) {
    return `${prefix}${pathCol}⊘未初始化（将跳过）`;
  }
  if (t.fromSha === t.toSha) {
    const v = await resolveVersion(t.fullPath, t.fromSha);
    return `${prefix}${pathCol}✓ ${v.display}（已是锁定版本）`;
  }
  const [fromV, toV] = await Promise.all([
    resolveVersion(t.fullPath, t.fromSha),
    resolveVersion(t.fullPath, t.toSha).catch(() => undefined as VersionInfo | undefined),
  ]);
  // toSha 是目标父提交里的 gitlink，可能不在子模块已 fetch 的历史里
  const curDisplay = `当前：${fromV.display}`;
  const toDisplay = toV?.display ? `锁定：${toV.display}` : `锁定：提交 ${t.toSha.slice(0, 7)}`;
  const targetInfo = await describeTargetCommit(t.fullPath, t.toSha);
  const targetNote = targetInfo ? ` — “${targetInfo.subject}” (${targetInfo.date})` : '';
  return `${prefix}${pathCol}${curDisplay}  ${toDisplay}${targetNote}`;
}

/**
 * 递归收集切换目标的嵌套子模块行（targetsAt 只列一级；
 * 在父模块的目标提交树内逐层 ls-tree 展开 gitlink，深度仅一层——
 * 确认框展示以二级嵌套为上限，更深层级由递归同步自动处理）。
 */
async function collectNestedTargets(
  parentWorkDir: string,
  parentFull: string,
  parentToSha: string,
): Promise<{ t: SwitchSubTarget; depth: number }[]> {
  const nestedLs = await execGit(['ls-tree', 'HEAD', '--'], { cwd: parentWorkDir, allowNonZero: true });
  const out: { t: SwitchSubTarget; depth: number }[] = [];
  for (const line of nestedLs.stdout.split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4 || cols[1] !== '160000') continue; // 只取 gitlink
    const childPath = cols[3];
    const childWorkDir = `${parentWorkDir}/${childPath}`;
    const headR = await execGit(['rev-parse', 'HEAD'], { cwd: childWorkDir, allowNonZero: true });
    out.push({
      t: {
        path: `${parentFull}/${childPath}`,
        fullPath: childWorkDir,
        initialized: headR.exitCode === 0,
        fromSha: headR.exitCode === 0 ? headR.stdout.trim() : undefined,
        // 深层目标 SHA 在父模块的目标提交树内查（查不到时行省略）
        toSha: await resolveNestedGitlink(parentWorkDir, parentToSha || 'HEAD', childPath),
      },
      depth: 1,
    });
  }
  return out;
}

/** 在 parent 的目标提交树内查 child 子模块的 gitlink SHA（查不到返回空串） */
async function resolveNestedGitlink(parentWorkDir: string, parentSha: string, childPath: string): Promise<string> {
  const r = await execGit(['ls-tree', parentSha, '--', childPath], { cwd: parentWorkDir, allowNonZero: true });
  const cols = r.stdout.trim().split(/\s+/);
  return cols.length >= 3 && r.exitCode === 0 ? cols[2] : '';
}

/** 切换流程：预检确认 → 执行 → 汇总（§9.1 提示链路） */
export async function runSwitchFlow(
  repoPath: string,
  targetRef: string,
  store: SnapshotStore,
  statusBar: StatusBar,
  scmManager?: ScmManager,
): Promise<void> {
  // 即时反馈：预检（rev-parse + 脏检查 + 逐子模块 status/ls-tree，冷盘可达秒级）
  // 包在通知进度里——点击后通知立即出现，分析在进度内完成，无"点击后无反应"窗口
  const plan = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `正在分析切换计划 → ${targetRef}…` },
    () => planSwitch(repoPath, targetRef),
  );
  if (plan.risks.some((r) => r.kind === 'missing-ref')) {
    void vscode.window.showErrorMessage(plan.risks[0].message);
    return;
  }
  const autoInit = vscode.workspace.getConfiguration('git-manager').get<boolean>('autoInitSubmodules', true);
  const uninitPaths = plan.targets.filter((t) => !t.initialized).map((t) => t.path);
  // 确认框描述构建（逐子模块版本解析 + 嵌套展开，可能较慢）：同样包进进度通知
  const detail = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: '正在生成确认信息…' },
    () => buildSwitchDetail(repoPath, targetRef, plan, store),
  );
  const hasForceable = plan.risks.some((r) => r.forceable);
  const buttons = ['切换', ...(hasForceable ? ['强制覆盖切换'] : [])];
  const picked = await vscode.window.showWarningMessage('确认切换？', { modal: true, detail }, ...buttons);
  if (!picked) return;
  const force = picked === '强制覆盖切换';
  if (force) {
    const second = await vscode.window.showWarningMessage(
      '强制覆盖将丢弃子模块内未提交改动，确定？', { modal: true }, '确定',
    );
    if (second !== '确定') return;
  }
  // autoInit 前置初始化放在确认后执行（此前在确认前——用户等待两个
  // 进度阶段才见到确认框；现在确认 → 执行进度内先初始化再检出）
  let preInit: string[] = [];
  if (autoInit && uninitPaths.length) {
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '初始化未初始化子模块…' },
      () => initSubmodulesRecursive(repoPath),
    );
    preInit = r.done;
    if (r.failed.length) {
      void vscode.window.showWarningMessage(
        `部分子模块初始化失败: ${r.failed.map((f) => `${f.path}: ${f.reason}`).join('；')}`,
      );
    }
    if (preInit.length) {
      plan.targets.forEach((t) => {
        if (!t.initialized && preInit.includes(t.path)) {
          t.initialized = true;
          t.fullPath = `${repoPath.replace(/\\/g, '/')}/${t.path}`;
        }
      });
      // 重新生成计划（初始化后未初始化行需要重算 fromSha/toSha）；
      // executeSwitch 只用 targets（执行检出+同步），risk 重算无副作用
      const replanned = await planSwitch(repoPath, targetRef);
      if (!replanned.risks.some((rk) => rk.kind === 'missing-ref')) {
        plan.targets = replanned.targets;
      }
    }
  }
  let cancelled = false;
  const r = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `切换 ${targetRef}`, cancellable: true },
    async (_p, token) => {
      const timer = setInterval(() => {
        if (token.isCancellationRequested) { cancelled = true; clearInterval(timer); }
      }, 100);
      try {
        return await executeSwitch(plan, { force, autoInit, onProgress: (m) => statusBar.setProgress(`切换 ${targetRef}: ${m}`) });
      } catch {
        // 强制覆盖被脏子模块阻断等：按失败结果处理
        return {
          repoPath, success: false, syncedPaths: [], skipped: [],
          error: '执行中断（子模块存在未提交改动）', rollbackPoint: { repoPath, headSha: '', submodules: [] },
        };
      }
    },
  );
  if (r.rollbackPoint.headSha) lastRollbackPoints.set(repoPath, r.rollbackPoint);
  if (cancelled) {
    void vscode.window.showWarningMessage('切换已请求取消（当前操作完成后停止）');
  } else if (r.success) {
    const skipped = r.skipped.length ? `，跳过 ${r.skipped.length}` : '';
    const initNote = preInit.length ? `（已自动初始化 ${preInit.length} 个子模块）` : '';
    void vscode.window.showInformationMessage(`切换完成${skipped}${initNote}`, '回滚').then((pick) => {
      if (pick === '回滚') void vscode.commands.executeCommand('gitManager.rollbackRepo', makeRepoNodeForCommand(store, repoPath));
    });
  } else {
    void vscode.window.showErrorMessage(`切换失败: ${r.error}`, '回滚').then((pick) => {
      if (pick === '回滚') void vscode.commands.executeCommand('gitManager.rollbackRepo', makeRepoNodeForCommand(store, repoPath));
    });
  }
  await store.refreshAll();
  // 切换后立即同步 SCM 子模块视图（反映切换后状态）
  await scmManager?.syncAll().catch(() => undefined);
}

/** 构造 rollbackRepo 命令所需的仓库节点（命令面板触发时无节点入参） */
function makeRepoNodeForCommand(store: SnapshotStore, repoPath: string): TreeNode {
  return {
    kind: 'repo', label: repoPath.split(/[\\/]/).pop() ?? repoPath,
    collapsible: 0, repoPath, snapshot: store.get(repoPath), contextValue: 'repo',
  };
}

/**
 * 确认框文本（父子格式）：父行 + 每个子模块一行（嵌套缩进）+ 风险。
 * 从 runSwitchFlow 拆出：整个构建过程可能含大量版本解析，由调用方包进度通知。
 */
async function buildSwitchDetail(
  repoPath: string,
  targetRef: string,
  plan: SwitchPlan,
  store: SnapshotStore,
): Promise<string> {
  const pathPad = Math.max(...plan.targets.map((t) => t.path.length), 0);
  const subLines: string[] = [];
  for (const t of plan.targets) {
    subLines.push(await describeSwitchTarget(t, pathPad, 0));
    // 嵌套子模块行（初始化且工作目录存在时展开）
    if (t.initialized) {
      const nested = await collectNestedTargets(t.fullPath, t.path, t.toSha);
      for (const { t: nt, depth } of nested) {
        if (!nt.toSha) continue;
        subLines.push(await describeSwitchTarget(nt, pathPad, depth));
      }
    }
  }
  const riskLines = plan.risks.map((r) => `⚠ ${r.message}`);
  const repoName = store.get(repoPath)?.name ?? basename(repoPath);
  const parentLine = `父  ${repoName.padEnd(Math.max(repoName.length, pathPad) + 2)}${curHeadDisplay(store.get(repoPath))} → ${targetRef}`;
  return [
    `将切换 ${repoName} → ${targetRef}`,
    '',
    parentLine,
    ...subLines,
    '',
    riskLines.length ? '风险：\n' + riskLines.join('\n') : '风险：无',
  ].join('\n');
}

/**
 * 批量操作流程：选子模块（多选）→ 选操作 → 选版本 → 确认 → 执行 → 汇总（§8.3 六步）。
 * repoPaths 来自视图多选状态（TreeView 多选时命令参数携带选中仓库节点），
 * 无多选时为全部管理仓库。子模块为多选：同一操作与目标版本施加到全部选中子模块，
 * 每个子模块独立生成计划并顺序执行。
 */
async function showBatchFlow(
  repoPaths: string[],
  store: SnapshotStore,
  statusBar: StatusBar,
): Promise<void> {
  if (!repoPaths.length) {
    void vscode.window.showInformationMessage('尚未添加任何仓库');
    return;
  }
  // 1. 选子模块（多选）：名称↔路径映射取自第一个有效仓库的 .gitmodules
  //（嵌套递归扫描可能较慢，包进度通知——点击后立即有反馈）
  const subItems = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: '正在读取子模块列表…' },
    () => listSubmoduleChoices(repoPaths[0]),
  );
  if (!subItems.length) {
    void vscode.window.showInformationMessage('仓库没有子模块');
    return;
  }
  const pickedSubs = await vscode.window.showQuickPick(subItems, {
    canPickMany: true,
    placeHolder: '选择要批量操作的子模块（将在所有选中仓库中按名称匹配）',
  });
  if (!pickedSubs?.length) return;
  const subPaths = pickedSubs.map((s) => s.path);
  // 2. 选操作
  const ops = [
    'latest', 'latest-lock', 'latest-recursive', 'latest-lock-recursive',
    'version', 'version-lock', 'version-recursive', 'version-lock-recursive',
  ] as const;
  const opPicked = await vscode.window.showQuickPick(
    ops.map((o) => ({ label: opKindLabel(o), op: o })),
    { placeHolder: '选择批量操作（更新包含 dev 本身）' },
  );
  if (!opPicked) return;
  const op = opPicked.op;
  // 3. 版本选择（version 类）：同一版本施加到全部选中子模块；
  //    递归逐层选择锚定在第一个选中子模块（确认框按子模块分段展示，
  //    其余子模块只取第一层目标——见 planBatchMulti 注释）
  let spec: Parameters<typeof planBatchMulti>[3] = {};
  if (isVersionOp(op)) {
    const cands = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '正在收集版本候选…' },
      () => collectVersionCandidates(repoPaths, ''),
    );
    const picked = await pickVersion(cands);
    if (!picked) return;
    if (isRecursiveOp(op)) {
      // 递归：首层已选，逐层 QuickPick 选择嵌套子模块与各自目标（§8.1 递归语义）
      const anchorPath = subPaths[0];
      const layerTargets: LayerTarget[] = [{
        path: anchorPath, target: picked.name, targetKind: picked.kind,
      }];
      // 逐层选择循环：以第一个仓库的子模块树为参考
      //（各仓库嵌套结构一致是使用前提；缺失的仓库执行时按计划跳过/标注风险）
      let currentPrefix = anchorPath;
      let subs = (await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: '正在读取嵌套子模块…' },
        () => scanSubmodules(repoPaths[0]),
      )).find((s) => s.path === anchorPath);
      let level = 1;
      while (subs && subs.nested.length > 0) {
        let chosen: (typeof subs.nested)[number];
        if (subs.nested.length === 1) {
          chosen = subs.nested[0];
        } else {
          // 同层多个嵌套子模块：让用户选择要操作的那一个
          const choice = await vscode.window.showQuickPick(
            subs.nested.map((n) => ({ label: n.path, n })),
            { placeHolder: `第 ${level + 1} 层有 ${subs.nested.length} 个子模块，选择要操作的` },
          );
          if (!choice) return;
          chosen = choice.n;
        }
        const nestedPath = `${currentPrefix}/${chosen.path}`;
        if (!chosen.initialized || !chosen.fullPath) {
          void vscode.window.showInformationMessage(`子模块 ${nestedPath} 未初始化，无法继续逐层选择`);
          return;
        }
        type NestedChoice = { label: string; refKind?: 'branch'; name?: string };
        const nestedPicked = await vscode.window.showQuickPick<NestedChoice>(
          [
            { label: '各自远程分支最新', refKind: 'branch', name: await guessTrackingBranch(chosen.fullPath) },
            { label: '手动输入版本…' },
          ],
          { placeHolder: `选择 ${nestedPath} 的目标` },
        );
        if (!nestedPicked) return;
        if (nestedPicked.refKind !== 'branch' || !nestedPicked.name) {
          const manual = await vscode.window.showInputBox({ placeHolder: `${nestedPath} 的标签/分支/SHA` });
          if (!manual) return;
          layerTargets.push({ path: nestedPath, target: manual, targetKind: 'sha' });
        } else {
          layerTargets.push({ path: nestedPath, target: nestedPicked.name, targetKind: 'branch' });
        }
        currentPrefix = nestedPath;
        subs = chosen;
        level++;
      }
      spec = { layerTargets };
    } else {
      spec = { target: picked.name, targetKind: picked.kind };
    }
  }
  // 4. 计划（每子模块一份）+ 聚合确认：初始化与计划分析共用一个进度通知
  //（此前每仓库一个通知 + 计划分析裸奔——N 个通知闪现且选版本后长时间无反馈）
  // autoInitSubmodules 开启时先对每个仓库自动初始化未初始化子模块（Feature 4）
  const autoInit = vscode.workspace.getConfiguration('git-manager').get<boolean>('autoInitSubmodules', true);
  const plans = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: '正在准备批量计划…' },
    async (progress) => {
      if (autoInit) {
        for (let i = 0; i < repoPaths.length; i++) {
          const rp = repoPaths[i];
          progress.report({
            message: `初始化子模块 (${i + 1}/${repoPaths.length}): ${rp.split(/[\\/]/).pop()}`,
          });
          await initSubmodulesRecursive(rp);
        }
      }
      progress.report({ message: '正在分析批量计划…' });
      return planBatchMulti(repoPaths, subPaths, op, spec);
    },
  );
  const detailLines = [`仓库: ${repoPaths.length} 个, 子模块: ${subPaths.length} 个`];
  for (const plan of plans) {
    detailLines.push(...plan.repos.map((r) =>
      r.status === 'ok' ? `✓ ${r.repoName}: ${r.submodulePath} ${opKindLabel(op)}` : `⊘ ${r.repoName}: ${r.submodulePath} ${r.skipReason}`,
    ));
    // 风险项（脏子模块/缺 ref）：执行时将失败或被阻断，确认框必须提前可见
    for (const risk of plan.repos.flatMap((r) => r.risks)) {
      detailLines.push(`⚠ ${risk.message}`);
    }
  }
  const totalExec = plans.reduce((acc, p) => acc + p.execCount, 0);
  const totalSkip = plans.reduce((acc, p) => acc + p.skipCount, 0);
  const subLabel = subPaths.join(', ');
  const picked2 = await vscode.window.showWarningMessage(
    `批量: ${opKindLabel(op)} ${subLabel}（${totalExec} 执行 / ${totalSkip} 跳过）`,
    { modal: true, detail: detailLines.join('\n') }, '执行',
  );
  if (picked2 !== '执行') return;
  // 5. 执行（取消语义：当前仓库完成后停止，后续标记 cancelled）
  const results = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `批量 ${opKindLabel(op)}`, cancellable: true },
    (_p, token) => executeBatchPlans(plans, {
      onProgress: (cur, total, name) => statusBar.setProgress(`批量 (${cur}/${total}) ${name}`),
      shouldCancel: () => token.isCancellationRequested,
      autoInit,
    }),
  );
  // 6. 汇总（跨全部子模块计划聚合计数）
  const merged = mergeBatchResults(results);
  const summary = `成功 ${merged.successCount} / 失败 ${merged.failedCount} / 跳过 ${merged.skippedCount}${merged.cancelled ? ' / 已取消' : ''}`;
  const failed = merged.results.filter((r) => r.status === 'failed');
  const failDetail = failed.map((f) => `✗ ${f.repoName}: ${f.error}`).join('\n');
  if (merged.failedCount) {
    void vscode.window.showWarningMessage(`批量完成: ${summary}`, { modal: true, detail: failDetail }, '回滚失败的仓库')
      .then(async (pick) => {
        if (pick !== '回滚失败的仓库') return;
        for (const f of failed) {
          if (f.rollbackPoint) await rollbackToPoint(f.repoPath, f.rollbackPoint);
        }
        await store.refreshAll();
      });
  } else {
    void vscode.window.showInformationMessage(`批量完成: ${summary}`);
  }
  // 7. 询问提交指针：每仓库一次提交覆盖全部选中子模块路径
  const commitPick = await vscode.window.showInformationMessage(
    '各父仓库指针可能已变更，是否批量提交？', '提交', '跳过',
  );
  if (commitPick === '提交') {
    const successRepos = [...new Set(
      merged.results.filter((x) => x.status === 'success').map((x) => x.repoPath),
    )];
    for (const rp of successRepos) {
      await commitPointerChanges(rp, subPaths, `chore: 批量 ${opKindLabel(op)} ${subLabel}`);
    }
  }
  await store.refreshAll();
}

/** 子模块选择项：label = 名称（嵌套为 父/子 形式），description = 相对路径 */
interface SubmoduleChoiceItem {
  label: string;
  description: string;
  path: string;
}

/**
 * 读 .gitmodules 构建名称↔路径映射（submodule.<name>.path），
 * 嵌套子模块列表为 父名/子名 标签 + 相对仓库根完整路径。
 */
async function listSubmoduleChoices(repoPath: string): Promise<SubmoduleChoiceItem[]> {
  const cfg = await execGit(['config', '-f', '.gitmodules', '--list'], {
    cwd: repoPath, allowNonZero: true,
  });
  const nameToPath = new Map<string, string>();
  for (const line of cfg.stdout.split('\n')) {
    // submodule.<name>.path=<path>（name 可能含点，从两端锚定解析）
    const m = line.match(/^submodule\.(.+)\.path=(.+)$/);
    if (m) {
      nameToPath.set(m[1], m[2].trim());
    }
  }
  const items: SubmoduleChoiceItem[] = [];
  // 一级子模块直接列出；嵌套子模块递归扫描并标注 父路径 前缀
  const walk = async (parent: string, parentPrefix: string, parentName: string): Promise<void> => {
    const subs = await scanSubmodules(parent);
    for (const s of subs) {
      const fullPath = parentPrefix ? `${parentPrefix}/${s.path}` : s.path;
      if (!parentPrefix) {
        // 一级：用 .gitmodules 名称（与用户在 .gitmodules 中看到的一致）
        const name = [...nameToPath.entries()].find(([, p]) => p === s.path)?.[0] ?? s.path;
        items.push({ label: name, description: s.path, path: s.path });
      } else {
        items.push({
          label: `${parentName}/${s.path}`,
          description: fullPath,
          path: fullPath,
        });
      }
      if (s.initialized && s.fullPath) {
        await walk(s.fullPath, fullPath, s.path);
      }
    }
  };
  await walk(repoPath, '', '');
  return items;
}

/** 版本候选 QuickPick（单层与递归首层共用）：交集优先，并集标注缺失仓库 */
type VersionPickItem = { label: string; description: string; detail: string; refKind: 'tag' | 'branch' | 'sha' };
async function pickVersion(
  cands: { name: string; kind: 'tag' | 'branch' | 'sha'; availableInAll: boolean; missingIn: string[] }[],
): Promise<{ name: string; kind: 'tag' | 'branch' | 'sha' } | undefined> {
  const picked = await vscode.window.showQuickPick<VersionPickItem>(
    cands.map((c) => ({
      label: c.name,
      description: c.availableInAll ? '' : `⚠ 缺少: ${c.missingIn.join(',')}`,
      detail: c.kind,
      refKind: c.kind,
    })),
    { placeHolder: '选择目标版本' },
  );
  return picked ? { name: picked.label, kind: picked.refKind } : undefined;
}

/** 读子模块 origin/HEAD 猜测跟踪分支（无法确定时回退 main） */
async function guessTrackingBranch(subFullPath: string): Promise<string> {
  const r = await execGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
    cwd: subFullPath, allowNonZero: true,
  });
  return r.exitCode === 0 ? r.stdout.trim().replace('origin/', '') : 'main';
}

function showResult(msg: string): void {
  void vscode.window.showInformationMessage(msg);
}
