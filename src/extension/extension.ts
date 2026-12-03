// src/extension/extension.ts
import * as vscode from 'vscode';
import { basename } from 'path';
import { SnapshotStore } from './store.js';
import { OverviewProvider } from '../views/overviewProvider.js';
import { StatusBar } from './statusBar.js';
import { registerCommands, autoDiscoverRepos, addRepoPaths, filterOutSubmodulePaths } from './commands.js';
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

  // 旧配置迁移（Fix：历史上 repoPaths 可能已保存了子模块目录）：
  // 一次性清理配置中的子模块目录（它们由父仓库管理，不应作为独立仓库出现）。
  // 与 autoScanWorkspace 无关，激活时总是执行；迁移完成前自动扫描等待其结果，
  // 避免扫描合并读到未清理配置把子模块目录写回去。
  const migrated = migrateRepoPathsConfig(cfg, store, output);

  // 自动扫描当前打开文件夹的 git 仓库（Feature 1，内置 Git 扩展行为对齐）：
  // autoScanWorkspace 开启时激活后自动发现工作区仓库并合并进管理列表。
  // 发现逻辑与 scanWorkspace 共用 autoDiscoverRepos（含子模块目录剔除）。
  // 合并配置与发现结果后，再按同一子模块目录剔除规则过滤一遍。
  if (cfg.get<boolean>('autoScanWorkspace', true)) {
    void (async () => {
      await migrated;
      const found = await autoDiscoverRepos(store);
      if (found.length) {
        const merged = [...new Set([
          ...(cfg.get<string[]>('repoPaths') ?? []), ...found,
        ])];
        const cleaned = await filterOutSubmodulePaths(merged);
        await addRepoPaths(cleaned, store);
        output.appendLine(`[自动扫描] 已发现并注册 ${found.length} 个仓库`);
        if (cleaned.length < merged.length) {
          output.appendLine(
            `[自动扫描] 剔除 ${merged.length - cleaned.length} 个子模块目录（它们由父仓库管理）`,
          );
        }
      }
    })();
  }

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
 * 一次性迁移：清理 repoPaths 配置中的子模块目录（历史版本会把父仓库的子模块
 * 目录也保存进管理列表，导致其与父仓库并列显示为独立仓库）。
 * 配置变化时写回 Global 并输出一行清理摘要；无论是否变化都把清理后的
 * 列表同步进 store（store 构造时用的是未清理配置）。
 */
async function migrateRepoPathsConfig(
  cfg: vscode.WorkspaceConfiguration,
  store: SnapshotStore,
  output: vscode.OutputChannel,
): Promise<void> {
  const paths: string[] = cfg.get('repoPaths') ?? [];
  const cleaned = await filterOutSubmodulePaths(paths);
  if (cleaned.length !== paths.length) {
    await cfg.update('repoPaths', cleaned, vscode.ConfigurationTarget.Global);
    output.appendLine(
      `[自动清理] 已从管理列表移除 ${paths.length - cleaned.length} 个子模块目录（它们由父仓库管理）`,
    );
  }
  if (cleaned.join('\u0000') !== [...new Set(paths)].join('\u0000')) {
    store.setRepos(cleaned);
  }
}
