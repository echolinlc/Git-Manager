// src/extension/statusBar.ts
import * as vscode from 'vscode';
import type { SnapshotStore } from './store.js';

/** 状态栏：仓库数 / 未提交变更总数 / 操作进度（点击刷新） */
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
    const total = this.store.totalUncommitted();
    this.item.text = `$(repo) ${repos.length}仓库 $(alert) ${total}`;
    this.item.tooltip = '未提交变更总数（点击刷新）';
  }

  dispose(): void {
    this.item.dispose();
  }
}
