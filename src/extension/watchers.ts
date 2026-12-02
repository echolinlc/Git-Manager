// src/extension/watchers.ts
import * as vscode from 'vscode';
import type { SnapshotStore } from './store.js';
import { createDebouncer } from './store.js';

/**
 * 监听各仓库 .git 内 HEAD/index/refs 变化，防抖刷新（§4.3）。
 * 每个仓库一个 watcher（仓库在工作区外，相对模式不可行）。
 * 仓库列表变更（addRepo/scanWorkspace）后调用返回的 rebuild() 重新注册。
 */
export function registerWatchers(
  context: vscode.ExtensionContext,
  store: SnapshotStore,
  refreshMs: number,
): { rebuild(): void } {
  let disposables: vscode.Disposable[] = [];

  function rebuild(): void {
    for (const d of disposables) d.dispose();
    disposables = [];
    for (const repo of store.getRepos()) {
      const w = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(repo), '.git/{HEAD,index,refs/**}'),
      );
      const debounced = createDebouncer(refreshMs, () => {
        void store.refreshAll();
      });
      w.onDidChange(debounced);
      w.onDidCreate(debounced);
      w.onDidDelete(debounced);
      disposables.push(w);
    }
  }

  rebuild();
  context.subscriptions.push({ dispose: () => disposables.forEach((d) => d.dispose()) });
  return { rebuild };
}
