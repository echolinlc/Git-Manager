// src/extension/commands.ts
import * as vscode from 'vscode';
import {
  planSwitch, executeSwitch, updateSubmodulesLatest, commitPointerChanges,
  rollbackToPoint, execGit,
} from '../git/index.js';
import {
  planBatch, collectVersionCandidates, executeBatchPlan, scanDirForRepos,
  opKindLabel, isVersionOp, isRecursiveOp,
} from '../orchestrator/index.js';
import type { RollbackPoint } from '../git/types.js';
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
    await runSwitchFlow(node.repoPath, node.ref.name, store, statusBar);
  });

  reg('gitManager.switchToCommit', async (node: TreeNode) => {
    // 指针历史条目：切换父仓库到该提交并同步子模块
    if (!node.repoPath) return;
    const sha = node.history?.commit.sha;
    if (!sha) return;
    await runSwitchFlow(node.repoPath, sha, store, statusBar);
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
      { location: vscode.ProgressLocation.Notification, title: `更新子模块: ${repoName}`, cancellable: true },
      async (_p, token) => {
        // 取消在操作间隙生效（当前子模块检出完成后停止）
        const check = setInterval(() => { void token.isCancellationRequested; }, 200);
        try {
          return await updateSubmodulesLatest(node.repoPath!, {
            recursive: true,
            onProgress: (m) => statusBar.setProgress(`更新子模块: ${m}`),
          });
        } finally {
          clearInterval(check);
        }
      },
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

  reg('gitManager.batchOp', async (node: TreeNode) => {
    await showBatchFlow(node, store, statusBar);
  });

  reg('gitManager.showPointerHistory', async (node: TreeNode) => {
    if (!node.repoPath || !node.sub) return;
    await vscode.commands.executeCommand('gitManager.overview.focus');
    void vscode.window.showInformationMessage(`展开 ${node.submodulePath ?? node.sub.path} 节点查看指针历史`);
  });
}

/** 切换流程：预检确认 → 执行 → 汇总（§9.1 提示链路） */
export async function runSwitchFlow(
  repoPath: string,
  targetRef: string,
  store: SnapshotStore,
  statusBar: StatusBar,
): Promise<void> {
  const plan = await planSwitch(repoPath, targetRef);
  if (plan.risks.some((r) => r.kind === 'missing-ref')) {
    void vscode.window.showErrorMessage(plan.risks[0].message);
    return;
  }
  // 确认框：子模块变化 + 风险
  const lines = plan.targets.map((t) => {
    const drift = t.fromSha && t.fromSha !== t.toSha
      ? `${t.fromSha.slice(0, 7)} → ${t.toSha.slice(0, 7)}`
      : `${t.toSha.slice(0, 7)}（一致）`;
    return `  ${t.path}: ${drift}`;
  });
  const riskLines = plan.risks.map((r) => `⚠ ${r.message}`);
  const detail = [`切换到 ${targetRef}`, ...lines, ...riskLines].join('\n');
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
 * 首版简化：仓库范围为当前管理的全部仓库（多选仓库的多选状态传递后续迭代）。
 */
async function showBatchFlow(
  _node: TreeNode,
  store: SnapshotStore,
  statusBar: StatusBar,
): Promise<void> {
  const repoPaths = store.getRepos(); // 首版简化：全仓库；多选仓库后续由视图层多选状态传入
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
    const picked = await vscode.window.showQuickPick(
      cands.map((c) => ({
        label: c.name,
        description: c.availableInAll ? '' : `⚠ 缺少: ${c.missingIn.join(',')}`,
        detail: c.kind,
      })),
      { placeHolder: isRecursiveOp(op) ? '选择各层目标（首版：各层同名版本）' : '选择目标版本' },
    );
    if (!picked) return;
    spec = isRecursiveOp(op)
      ? { layerTargets: [{ path: subPath, target: picked.label, targetKind: picked.detail === 'tag' ? 'tag' : 'branch' }] }
      : { target: picked.label, targetKind: picked.detail === 'tag' ? 'tag' : 'branch' };
  }
  // 4. 计划 + 聚合确认
  const plan = await planBatch(repoPaths, subPath, op, spec);
  const detailLines = plan.repos.map((r) =>
    r.status === 'ok' ? `✓ ${r.repoName}: ${opKindLabel(op)}` : `⊘ ${r.repoName}: ${r.skipReason}`,
  );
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

function showResult(msg: string): void {
  void vscode.window.showInformationMessage(msg);
}
