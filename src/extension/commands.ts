// src/extension/commands.ts
import * as vscode from 'vscode';
import { basename } from 'path';
import {
  planSwitch, executeSwitch, updateSubmodulesLatest, commitPointerChanges,
  rollbackToPoint, execGit, resolveVersion, scanSubmodules,
} from '../git/index.js';
import { openSubmoduleDiff } from '../scm/diffContent.js';
import { showGitlinkDetail } from '../scm/gitlinkDetail.js';
import type { ScmManager } from '../scm/scmManager.js';
import {
  planBatch, collectVersionCandidates, executeBatchPlan, scanDirForRepos,
  opKindLabel, isVersionOp, isRecursiveOp,
} from '../orchestrator/index.js';
import type { LayerTarget } from '../orchestrator/index.js';
import type { RollbackPoint, SwitchSubTarget, VersionInfo } from '../git/types.js';
import type { SnapshotStore } from './store.js';
import type { StatusBar } from './statusBar.js';
import type { TreeNode } from '../views/treeNodes.js';

/** 会话级回滚点缓存（repoPath → 最近一次操作的回滚点） */
export const lastRollbackPoints = new Map<string, RollbackPoint>();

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
    const merged = [...new Set([...current, added])];
    await cfg.update('repoPaths', merged, vscode.ConfigurationTarget.Global);
    store.setRepos(merged);
    await store.refreshAll();
  });

  reg('gitManager.scanWorkspace', async () => {
    const folders = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
    const found: string[] = [];
    for (const f of folders) found.push(...await scanDirForRepos(f));
    if (!found.length) {
      void vscode.window.showInformationMessage('工作区中未发现 git 仓库');
      return;
    }
    const cfg = vscode.workspace.getConfiguration('git-manager');
    const current: string[] = cfg.get('repoPaths') ?? [];
    const merged = [...new Set([...current, ...found])];
    await cfg.update('repoPaths', merged, vscode.ConfigurationTarget.Global);
    store.setRepos(merged);
    await store.refreshAll();
    void vscode.window.showInformationMessage(`已追加 ${found.length} 个仓库`);
  });

  reg('gitManager.checkoutRef', async (node: TreeNode) => {
    if (!node.repoPath || !node.ref) return;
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
    const confirm = await vscode.window.showWarningMessage(
      `更新 ${repoName} 的子模块到各自远程分支最新？二者之间不保证历史一致性。`,
      { modal: true }, '更新',
    );
    if (confirm !== '更新') return;
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `更新子模块: ${repoName}` },
      async () => updateSubmodulesLatest(node.repoPath!, {
        recursive: true,
        onProgress: (m) => statusBar.setProgress(`更新子模块: ${m}`),
      }),
    );
    showResult(r.success ? '更新完成' : `更新失败: ${r.error}`);
    await store.refreshAll();
  });

  reg('gitManager.lockSubmoduleTo', async (node: TreeNode) => {
    if (!node.repoPath || !node.sub) return;
    const sub = node.sub;
    if (!sub.initialized || !sub.fullPath) return;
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
    if (!node.repoPath || !node.snapshot) return;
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

  /** 资源状态点击 diff：state 为 'staged'|'unstaged'|'untracked'（submoduleSCM 传入） */
  reg('gitManager.openSubmoduleFileDiff', async (subFullPath: string, filePath: string, state: string) => {
    if (typeof subFullPath !== 'string' || typeof filePath !== 'string') return;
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
  });

  reg('gitManager.unstageFile', async (...args: unknown[]) => {
    const loc = locateSubFile(args);
    if (!loc) return;
    await execGit(['reset', '--', loc.filePath], { cwd: loc.subFullPath });
    await scmManager?.refreshAll();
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

/**
 * 确认框中单个子模块目标的描述行（§9.1 提示链路）：
 *   softplan    从 v1.8.2+2 (d4e5f6a)
 *               到 v1.8.0 (b8c9d0e) — "目标提交主题" (2026-11-20)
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
): Promise<string> {
  const pathCol = t.path.padEnd(pathPad + 2);
  if (!t.initialized || !t.fromSha) {
    return `  ${pathCol}⊘未初始化（将跳过）`;
  }
  const indent = '  ';
  if (t.fromSha === t.toSha) {
    const v = await resolveVersion(t.fullPath, t.fromSha);
    return `${indent}${pathCol}✓ ${v.display}（已是锁定版本）`;
  }
  const [fromV, toV] = await Promise.all([
    resolveVersion(t.fullPath, t.fromSha),
    resolveVersion(t.fullPath, t.toSha).catch(() => undefined as VersionInfo | undefined),
  ]);
  // toSha 是目标父提交里的 gitlink，可能不在子模块已 fetch 的历史里
  const toDisplay = toV?.display ?? `提交 ${t.toSha.slice(0, 7)}`;
  const targetInfo = await describeTargetCommit(t.fullPath, t.toSha);
  const targetNote = targetInfo ? ` — “${targetInfo.subject}” (${targetInfo.date})` : '';
  return [
    `${indent}${pathCol}从 ${fromV.display}`,
    `${indent}${indent}${pathCol.replace(/\S/g, ' ')}到 ${toDisplay}${targetNote}`,
  ].join('\n');
}

/** 切换流程：预检确认 → 执行 → 汇总（§9.1 提示链路） */
export async function runSwitchFlow(
  repoPath: string,
  targetRef: string,
  store: SnapshotStore,
  statusBar: StatusBar,
  scmManager?: ScmManager,
): Promise<void> {
  const plan = await planSwitch(repoPath, targetRef);
  if (plan.risks.some((r) => r.kind === 'missing-ref')) {
    void vscode.window.showErrorMessage(plan.risks[0].message);
    return;
  }
  // 确认框：子模块变化（具体版本 + 目标提交说明）+ 风险
  const pathPad = Math.max(...plan.targets.map((t) => t.path.length), 0);
  const lines = await Promise.all(plan.targets.map((t) => describeSwitchTarget(t, pathPad)));
  const riskLines = plan.risks.map((r) => `⚠ ${r.message}`);
  const repoName = store.get(repoPath)?.name ?? basename(repoPath);
  const detail = [
    `将切换 ${repoName} → ${targetRef}`,
    '',
    ...lines,
    '',
    riskLines.length ? '风险：\n' + riskLines.join('\n') : '风险：无',
  ].join('\n');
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
  let cancelled = false;
  const r = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `切换 ${targetRef}`, cancellable: true },
    async (_p, token) => {
      const timer = setInterval(() => {
        if (token.isCancellationRequested) { cancelled = true; clearInterval(timer); }
      }, 100);
      try {
        return await executeSwitch(plan, { force, onProgress: (m) => statusBar.setProgress(`切换 ${targetRef}: ${m}`) });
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
    void vscode.window.showInformationMessage(`切换完成${skipped}`, '回滚').then((pick) => {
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
 * 批量操作流程：选子模块 → 选操作 → 选版本 → 确认 → 执行 → 汇总（§8.3 六步）。
 * repoPaths 来自视图多选状态（TreeView 多选时命令参数携带选中仓库节点），
 * 无多选时为全部管理仓库。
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
  // 1. 选子模块路径（取第一个有效仓库的子模块列表）
  const firstRepo = store.get(repoPaths[0]);
  const candidates = (firstRepo?.submodules ?? []).map((s) => s.path);
  if (!candidates.length) {
    void vscode.window.showInformationMessage('仓库没有子模块');
    return;
  }
  const subPath = await vscode.window.showQuickPick(candidates, { placeHolder: '选择要操作的子模块' });
  if (!subPath) return;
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
  // 3. 版本选择（version 类）
  let spec: Parameters<typeof planBatch>[3] = {};
  if (isVersionOp(op)) {
    const cands = await collectVersionCandidates(repoPaths, '');
    const picked = await pickVersion(cands);
    if (!picked) return;
    if (isRecursiveOp(op)) {
      // 递归：首层已选，逐层 QuickPick 选择嵌套子模块与各自目标（§8.1 递归语义）
      const layerTargets: LayerTarget[] = [{
        path: subPath, target: picked.name, targetKind: picked.kind,
      }];
      // 逐层选择循环：以第一个仓库的子模块树为参考
      //（各仓库嵌套结构一致是使用前提；缺失的仓库执行时按计划跳过/标注风险）
      let currentPrefix = subPath;
      let subs = (await scanSubmodules(repoPaths[0])).find((s) => s.path === subPath);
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
  // 4. 计划 + 聚合确认
  const plan = await planBatch(repoPaths, subPath, op, spec);
  const detailLines = [`仓库: ${repoPaths.length} 个`, ...plan.repos.map((r) =>
    r.status === 'ok' ? `✓ ${r.repoName}: ${opKindLabel(op)}` : `⊘ ${r.repoName}: ${r.skipReason}`,
  )];
  const picked2 = await vscode.window.showWarningMessage(
    `批量: ${opKindLabel(op)} ${subPath}（${plan.execCount} 执行 / ${plan.skipCount} 跳过）`,
    { modal: true, detail: detailLines.join('\n') }, '执行',
  );
  if (picked2 !== '执行') return;
  // 5. 执行（取消语义：当前仓库完成后停止，后续标记 cancelled）
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `批量 ${opKindLabel(op)}`, cancellable: true },
    (_p, token) => executeBatchPlan(plan, {
      onProgress: (cur, total, name) => statusBar.setProgress(`批量 (${cur}/${total}) ${name}`),
      shouldCancel: () => token.isCancellationRequested,
    }),
  );
  // 6. 汇总
  const summary = `成功 ${result.successCount} / 失败 ${result.failedCount} / 跳过 ${result.skippedCount}${result.cancelled ? ' / 已取消' : ''}`;
  const failed = result.results.filter((r) => r.status === 'failed');
  const failDetail = failed.map((f) => `✗ ${f.repoName}: ${f.error}`).join('\n');
  if (result.failedCount) {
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
  // 7. 询问提交指针
  const commitPick = await vscode.window.showInformationMessage(
    '各父仓库指针可能已变更，是否批量提交？', '提交', '跳过',
  );
  if (commitPick === '提交') {
    for (const r of result.results.filter((x) => x.status === 'success')) {
      await commitPointerChanges(r.repoPath, [subPath], `chore: 批量 ${opKindLabel(op)} ${subPath}`);
    }
  }
  await store.refreshAll();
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
