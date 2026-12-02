// src/extension/statusBar.ts
import * as vscode from 'vscode';
import type { SnapshotStore } from './store.js';

/** 状态栏：仓库数 / 漂移数 / 操作进度（点击刷新） */
export class StatusBar {
  private item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);

  constructor(private store: SnapshotStore) {
    this.item.command = 'gitManager.refresh';
    store.onChange(() => this.update());
  }

  show(): void {
    this.item.show();
    this.update();
  }

  /** 操作进行中由 commands 层调用 */
  setProgress(text: string): void {
    this.item.text = `$(sync~spin) ${text}`;
  }

  update(): void {
    const repos = this.store.getRepos();
    let drifted = 0;
    for (const p of repos) {
      drifted += this.store.get(p)?.driftedCount ?? 0;
    }
    this.item.text = `$(repo) ${repos.length}仓库 $(warning) ${drifted}漂移`;
    this.item.tooltip = '多仓库子模块管理（点击刷新）';
  }

  dispose(): void {
    this.item.dispose();
  }
}
