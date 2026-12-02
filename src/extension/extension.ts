// src/extension/extension.ts
import * as vscode from 'vscode';
import { SnapshotStore } from './store.js';
import { OverviewProvider } from '../views/overviewProvider.js';
import { StatusBar } from './statusBar.js';
import { registerCommands } from './commands.js';
import { registerWatchers } from './watchers.js';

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

  registerCommands(context, store, provider, statusBar);
  const watchers = registerWatchers(context, store, cfg.get('debounceMs') ?? 800);

  // 仓库列表变更（addRepo/scanWorkspace 修改配置）后重建 watcher
  const cfgListener = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('git-manager.repoPaths')) {
      const paths: string[] = vscode.workspace.getConfiguration('git-manager').get('repoPaths') ?? [];
      store.setRepos(paths);
      watchers.rebuild();
      void store.refreshAll();
    }
  });

  context.subscriptions.push(treeView, statusBar, cfgListener, { dispose: () => void store.refreshAll() });

  // 激活全量采集（§4.3）
  void store.refreshAll();
}

export function deactivate(): void {}
