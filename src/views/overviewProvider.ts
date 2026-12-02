// src/views/overviewProvider.ts
import * as vscode from 'vscode';
import type { SnapshotStore } from '../extension/store.js';
import type { TreeNode } from './treeNodes.js';
import {
  makeRepoNode, makeBranchNode, makeSubmoduleNode, makePointerHistoryRoot, makeHistoryEntry,
} from './treeNodes.js';
import { getPointerHistory } from '../git/index.js';

export class OverviewProvider implements vscode.TreeDataProvider<TreeNode> {
  private _onDidChangeTreeData = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private store: SnapshotStore) {
    store.onChange(() => this.refresh());
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    const item = new vscode.TreeItem(
      node.label,
      node.collapsible as vscode.TreeItemCollapsibleState,
    );
    if (node.description) item.description = node.description;
    if (node.tooltip) item.tooltip = node.tooltip;
    if (node.icon) item.iconPath = new vscode.ThemeIcon(node.icon);
    if (node.contextValue) item.contextValue = node.contextValue;
    // 指针历史条目：点击触发"切换到此提交并同步子模块"（§6.2 补位）
    if (node.kind === 'pointer-history-entry' && node.history) {
      item.command = {
        title: '切换到此提交并同步子模块',
        command: 'gitManager.switchToCommit',
        arguments: [node],
      };
    }
    return item;
  }

  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    if (!element) {
      // 根层：仓库列表
      return this.store.getRepos().map((p) => makeRepoNode(p, this.store.get(p)));
    }
    switch (element.kind) {
      case 'repo': {
        const snap = element.snapshot;
        if (!snap?.valid) return [];
        const repoPath = element.repoPath!;
        const branches = snap.branches;
        const localCount = branches.filter((r) => r.type === 'local-branch').length;
        const remoteCount = branches.filter((r) => r.type === 'remote-branch').length;
        const tagCount = snap.tags.length;
        const subCount = snap.submodules.length;
        return [
          { kind: 'branch-group', label: `本地分支 (${localCount})`, collapsible: 2, repoPath, contextValue: 'branch-local', icon: 'git-branch' },
          { kind: 'remote-group', label: `远程分支 (${remoteCount})`, collapsible: 2, repoPath, contextValue: 'branch-remote', icon: 'cloud' },
          { kind: 'tag-group', label: `标签 (${tagCount})`, collapsible: 1, repoPath, contextValue: 'tag-group', icon: 'tag' },
          { kind: 'sub-group', label: `子模块 (${subCount})`, collapsible: 2, repoPath, contextValue: 'sub-group', icon: 'archive' },
        ];
      }
      case 'branch-group':
        return this.store.get(element.repoPath!)?.branches
          .filter((r) => r.type === 'local-branch')
          .map((r) => makeBranchNode(element.repoPath!, r, this.isCurrent(element, r))) ?? [];
      case 'remote-group':
        return this.store.get(element.repoPath!)?.branches
          .filter((r) => r.type === 'remote-branch')
          .map((r) => makeBranchNode(element.repoPath!, r, false)) ?? [];
      case 'tag-group':
        return this.store.get(element.repoPath!)?.tags
          .map((r) => makeBranchNode(element.repoPath!, r, false)) ?? [];
      case 'sub-group':
        return this.store.get(element.repoPath!)?.submodules
          .map((s) => makeSubmoduleNode(s, 0, s.path, element.repoPath)) ?? [];
      case 'submodule':
      case 'submodule-nested': {
        const sub = element.sub!;
        const repoPath = element.repoPath!;
        const parentFull = element.submodulePath!;
        const nested = sub.nested.map((s) => {
          const fullSub = `${parentFull}/${s.path}`;
          return makeSubmoduleNode(s, (element.depth ?? 0) + 1, fullSub, repoPath);
        });
        // 指针历史入口（一级与嵌套都有；未初始化无历史可查）
        const historyRoot = sub.initialized
          ? [makePointerHistoryRoot(repoPath, parentFull)]
          : [];
        return [...nested, ...historyRoot];
      }
      case 'pointer-history-root': {
        const entries = await getPointerHistory(element.repoPath!, element.submodulePath!, 20);
        return entries.map((e) => makeHistoryEntry(element.repoPath!, element.submodulePath!, e));
      }
      default:
        return [];
    }
  }

  /** 本地分支是否为当前 HEAD（远程分支不会匹配分支名，天然排除） */
  private isCurrent(element: TreeNode, ref: { type: string; name: string }): boolean {
    const snap = element.snapshot;
    return snap?.head.kind === 'branch' && snap.head.name === ref.name;
  }
}
