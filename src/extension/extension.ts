// src/extension/extension.ts
import * as vscode from 'vscode';
import { basename } from 'path';
import { existsSync } from 'fs';
import { SnapshotStore } from './store.js';
import { OverviewProvider } from '../views/overviewProvider.js';
import { StatusBar } from './statusBar.js';
import {
  registerCommands, autoDiscoverRepos, addRepoPaths, repoPathsTarget,
  filterOutSubmodulePaths,
} from './commands.js';
import {
  collectSubmodulePaths, mergeDiscovered, pruneOutsideInvalid, pickPathsUnderFolders,
} from '../orchestrator/index.js';
import { registerWatchers } from './watchers.js';
import { GutterManager } from './gutter.js';
import { GraphView } from '../views/graphView.js';
import { ScmManager } from '../scm/scmManager.js';
import { registerDiffContentProvider } from '../scm/diffContent.js';
import { setGitLogger, initSubmodulesRecursive } from '../git/index.js';

export function activate(context: vscode.ExtensionContext): void {
  const cfg = vscode.workspace.getConfiguration('git-manager');
  const repoPaths: string[] = cfg.get('repoPaths') ?? [];
  const store = new SnapshotStore(repoPaths);

  const provider = new OverviewProvider(store);
  const treeView = vscode.window.createTreeView('gitManager.overview', {
    treeDataProvider: provider,
    showCollapseAll: true,
    canSelectMany: true,
  });

  const statusBar = new StatusBar(store);
  statusBar.show();

  // 视图标题黄球徽标（TreeView.badge，VSCode ≥1.54 真实 API）：
  // TreeItem.badge 不存在于 VS Code API（运行时与 @types/vscode 截至 1.146 均无，
  // 见 overviewProvider 内注释），行级聚合数放 tooltip，视图级总数放标题徽标。
  const updateTreeBadge = (): void => {
    const total = store.totalUncommitted();
    treeView.badge = total > 0
      ? { value: total, tooltip: `${total} 项未提交变更（全部管理仓库）` }
      : undefined;
  };
  store.onChange(updateTreeBadge);

  // SCM 子模块视图 + gitmgr diff 内容提供器（§5.2）
  const output = vscode.window.createOutputChannel('Git Manager');
  // 采集耗时日志通道挂接（refreshAll 完成后写一行 `[采集] …`）
  store.logChannel = output;
  // 输出通道记录每次 git 命令（§13 日志；验收 16）
  setGitLogger((line) => output.appendLine(line));
  // scmMode 回退开关（Task 6）：builtin=不创建本插件 SourceControl（变更视图交还原生）
  const scmMode = cfg.get<string>('scmMode', 'extension');
  const scmManager = scmMode === 'extension' ? new ScmManager(store, output) : undefined;
  if (scmManager) {
    context.subscriptions.push({ dispose: () => scmManager.disposeAll() });
  }
  registerCommands(context, store, provider, statusBar, scmManager);
  registerDiffContentProvider(context);
  if (scmManager) {
    store.onChange(() => {
      void scmManager.syncAll();
      // 内置 Git 扩展重复注册检测（§5.4，快照就绪后提示一次）
      const subPaths: string[] = [];
      for (const p of store.getRepos()) {
        const snap = store.get(p);
        for (const sub of snap?.submodules ?? []) {
          if (sub.initialized) subPaths.push(sub.fullPath);
          for (const nested of sub.nested) {
            if (nested.initialized) subPaths.push(nested.fullPath);
          }
        }
      }
      if (subPaths.length) scmManager.detectBuiltinDuplication(subPaths);
    });
    void scmManager.syncAll();
  }

  const watchers = registerWatchers(context, store, cfg.get('debounceMs') ?? 800);

  // 编辑器 gutter 行级变更标记（未暂存红/已暂存绿，防抖刷新）
  const gutter = new GutterManager(output);
  context.subscriptions.push(gutter);

  // 提交历史图 Webview（Task 5：总览标题栏入口 + 命令面板）
  const graphView = new GraphView(
    () => store.getRepos().map((p) => ({ path: p, name: store.get(p)?.name ?? basename(p) })),
    context.extensionPath,
    store,
    statusBar,
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('gitManager.showGraph', () => void graphView.show()),
  );

  // 仓库列表变更（addRepo/scanWorkspace 修改配置）后重建 watcher；
  // 工作区作用域配置：仅本窗口/本根目录的值变化才会触发 affectsConfiguration
  // 对应的读取（cfg.get 已按 WorkspaceFolder → Workspace → Global 解析）。
  // scmMode 切换提示重启（SourceControl 注册不可热重建）
  const cfgListener = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('git-manager.repoPaths')) {
      const paths: string[] = vscode.workspace.getConfiguration('git-manager').get('repoPaths') ?? [];
      store.setRepos(paths);
      watchers.rebuild();
      void store.refreshAll();
    }
    if (e.affectsConfiguration('git-manager.scmMode')) {
      void vscode.window.showInformationMessage('SCM 模式已变更，重新加载窗口后生效');
    }
  });

  context.subscriptions.push(treeView, statusBar, cfgListener, { dispose: () => void store.refreshAll() }, output);

  // 旧配置迁移（一次性）：
  // ① 历史 repoPaths 存在 Global（跨窗口泄漏：A 窗口加的仓库出现在 B 窗口）；
  //    迁移只把位于当前工作区目录下的路径带入工作区设置（跨目录路径不迁移），
  //    Global 原值保留不动（其他窗口各自完成同样迁移），此后不再读取 Global。
  // ② 历史版本会把父仓库的子模块目录也保存进管理列表 → 一并剔除。
  // 与 autoScanWorkspace 无关，激活时总是执行；迁移完成前自动扫描等待其结果，
  // 避免扫描合并读到未迁移配置把跨目录/子模块路径写回去。
  const migrated = migrateRepoPathsConfig(cfg, store, output);

  // 自动扫描当前打开文件夹的 git 仓库（Feature 1，内置 Git 扩展行为对齐）：
  // autoScanWorkspace 开启时激活后自动发现工作区仓库并合并进管理列表
  // （工作区作用域：空文件夹 → 空列表 + 输出未发现行）。
  // 发现逻辑与 scanWorkspace 共用 autoDiscoverRepos（含子模块目录剔除）。
  if (cfg.get<boolean>('autoScanWorkspace', true)) {
    void (async () => {
      await migrated;
      const found = await autoDiscoverRepos(store);
      if (!found.length) {
        output.appendLine('[自动扫描] 未发现 git 仓库');
        return;
      }
      const cfgNow = vscode.workspace.getConfiguration('git-manager');
      const current: string[] = cfgNow.get('repoPaths') ?? [];
      const subDirs = await collectSubmodulePaths([...new Set([...current, ...found])]);
      const merged = mergeDiscovered(current, found, subDirs);
      await addRepoPaths(merged, store);
      output.appendLine(`[自动扫描] 已发现并注册 ${found.length} 个仓库`);
    })();
  }

  // 工作区外失效路径清理（一次性，激活时）：手动「添加仓库」可以加入工作区外
  // 的仓库（显式意图，保留）；但既不在任何工作区目录下、磁盘又失效的路径
  // 只能是历史遗留（旧 Global 泄漏等），从当前列表移除并输出清理摘要。
  void (async () => {
    await migrated;
    const folders = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
    const current: string[] = cfg.get('repoPaths') ?? [];
    const { kept, removed } = pruneOutsideInvalid(
      current, folders, (p) => existsSync(p),
    );
    if (removed.length) {
      await addRepoPaths(kept, store);
      output.appendLine(`[清理] ${removed.length} 个失效路径已从列表移除`);
    }
  })();

  // 激活全量采集（§4.3）
  void store.refreshAll();

  // 激活后自动初始化子模块（自动现场保障）：
  // autoInitSubmodules 开启时，对每个管理仓库中存在未初始化子模块的执行
  // 递归 init + 同步到锁定版本，完成后刷新总览并写输出通道一行汇总。
  if (cfg.get<boolean>('autoInitSubmodules', true)) {
    void store.refreshAll().then(async () => {
      const repos = store.getRepos();
      let touched = 0;
      for (const rp of repos) {
        const snap = store.get(rp);
        if (!snap?.valid) continue;
        const hasUninit = (subs: typeof snap.submodules): boolean =>
          subs.some((s) => !s.initialized) || subs.some((s) => hasUninit(s.nested));
        if (!hasUninit(snap.submodules)) continue;
        const r = await initSubmodulesRecursive(rp);
        if (r.done.length) touched += r.done.length;
        const failedNote = r.failed.map((f) => `${f.path}: ${f.reason}`).join('；');
        if (failedNote) output?.appendLine(`[自动初始化] ${rp} 部分失败: ${failedNote}`);
      }
      if (touched) {
        await store.refreshAll();
        output?.appendLine(`[自动初始化] 已自动初始化 ${touched} 个子模块并同步到锁定版本`);
      }
    }).catch(() => undefined);
  }
}

export function deactivate(): void {}

/**
 * 一次性迁移（工作区作用域 + 子模块目录清理）：
 * ① 历史 repoPaths 存在 Global：跨窗口泄漏的根源。仅当工作区设置未保存
 *    过 repoPaths 时执行——从 Global 列表中挑出位于当前工作区目录下的
 *    路径写入工作区设置（WorkspaceFolder ?? Workspace），跨目录路径不迁移；
 *    Global 原值保留（其他窗口各自完成同样迁移），此后不再读取。
 * ② 历史版本会把父仓库的子模块目录也保存进管理列表：对迁移后（或本就
 *    存在的）工作区列表执行子模块目录剔除。
 * 无论是否变化都把最终列表同步进 store（store 构造时用的是未迁移配置）。
 */
async function migrateRepoPathsConfig(
  cfg: vscode.WorkspaceConfiguration,
  store: SnapshotStore,
  output: vscode.OutputChannel,
): Promise<void> {
  const target = repoPathsTarget();
  const existing: string[] | undefined = cfg.inspect<string[]>('repoPaths')?.[
    target === vscode.ConfigurationTarget.WorkspaceFolder
      ? 'workspaceFolderValue'
      : 'workspaceValue'
  ];
  if (existing === undefined) {
    // 工作区列表未初始化：从 Global 迁移属于当前工作区的路径（可能是空列表）
    const globalPaths = cfg.inspect<string[]>('repoPaths')?.globalValue ?? [];
    const folders = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
    const migrated = pickPathsUnderFolders(globalPaths, folders);
    const cleaned = await filterOutSubmodulePaths(migrated);
    await cfg.update('repoPaths', cleaned, target);
    if (migrated.length !== cleaned.length) {
      output.appendLine(
        `[自动清理] 迁移时已移除 ${migrated.length - cleaned.length} 个子模块目录（它们由父仓库管理）`,
      );
    }
    store.setRepos(cleaned);
    return;
  }
  // 工作区列表已存在：仅做子模块目录剔除
  const cleaned = await filterOutSubmodulePaths(existing);
  if (cleaned.length !== existing.length) {
    await cfg.update('repoPaths', cleaned, target);
    output.appendLine(
      `[自动清理] 已从管理列表移除 ${existing.length - cleaned.length} 个子模块目录（它们由父仓库管理）`,
    );
  }
  if (cleaned.join('\u0000') !== [...new Set(existing)].join('\u0000')) {
    store.setRepos(cleaned);
  }
}
