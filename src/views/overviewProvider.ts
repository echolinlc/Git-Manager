// src/views/overviewProvider.ts
import * as vscode from 'vscode';
import type { SnapshotStore } from '../extension/store.js';
import type { TreeNode } from './treeNodes.js';
import type { SubmoduleState } from '../git/types.js';
import {
  makeRepoNode, makeBranchNode, makeSubBranchNode, makeSubmoduleNode, makePointerHistoryRoot, makeHistoryEntry,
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
    // 数字徽标（黄球+数字）：未提交变更数（Task 1）。
    // TreeItem.badge 实际是 VSCode 1.57+ 的运行时 API，但 @types/vscode 任何版本
    // （截至 1.146）都未收录该属性——与 vscode.d.ts 官方源一致。保留结构化赋值
    // 类型断言，运行时在 VSCode >=1.57（用户 1.147）渲染黄球数字。
    if (node.badgeCount && node.badgeCount > 0) {
      (item as vscode.TreeItem & { badge?: { value: number; tooltip?: string | vscode.MarkdownString } }).badge = {
        value: node.badgeCount, tooltip: node.badgeTooltip ?? '未提交变更',
      };
    }
    // 指针历史条目：点击触发"切换到此提交并同步子模块"（§6.2 补位）
    if (node.kind === 'pointer-history-entry' && node.history) {
      item.command = {
        title: '切换到此提交并同步子模块',
        command: 'gitManager.switchToCommit',
        arguments: [node],
      };
    }
    // 未初始化子模块：点击即初始化（Feature 4；autoInitSubmodules=false 时的手动入口）
    if ((node.kind === 'submodule' || node.kind === 'submodule-nested') && node.sub && !node.sub.initialized) {
      item.command = {
        title: '初始化子模块',
        command: 'gitManager.initSubmodule',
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
        if (!sub.initialized || !sub.fullPath) {
          return nested;
        }
        // 对称分组：本地分支/远程分支/标签/嵌套子模块/指针历史
        // 分支/标签计数在展开子模块节点时预取（getSubRefs 拉取并回写快照，
        // 子模块行与下方分组节点同帧渲染，首次展开计数即正确，不再显示 (0)）
        const refs = await this.subRefsFor(element);
        const subLocal = refs.branches.filter((r) => r.type === 'local-branch').length;
        const subRemote = refs.branches.filter((r) => r.type === 'remote-branch').length;
        const subTags = refs.tags.length;
        const groups: TreeNode[] = [
          { kind: 'sub-branch-group', label: `本地分支 (${subLocal})`, collapsible: 2, repoPath, subFullPath: sub.fullPath, contextValue: 'branch-local', icon: 'git-branch' },
          { kind: 'sub-remote-group', label: `远程分支 (${subRemote})`, collapsible: 2, repoPath, subFullPath: sub.fullPath, contextValue: 'branch-remote', icon: 'cloud' },
          { kind: 'sub-tag-group', label: `标签 (${subTags})`, collapsible: 1, repoPath, subFullPath: sub.fullPath, contextValue: 'tag-group', icon: 'tag' },
        ];
        // 指针历史入口（一级与嵌套都有）
        const historyRoot = [makePointerHistoryRoot(repoPath, parentFull)];
        return [...groups, ...nested, ...historyRoot];
      }
      case 'sub-branch-group':
        return this.subRefsFor(element).then((refs) => refs.branches
          .filter((r) => r.type === 'local-branch')
          .map((r) => makeSubBranchNode(r, r.type === 'local-branch' && r.name === this.findSub(element)?.headBranch)));
      case 'sub-remote-group':
        return this.subRefsFor(element).then((refs) => refs.branches
          .filter((r) => r.type === 'remote-branch')
          .map((r) => makeSubBranchNode(r, false)));
      case 'sub-tag-group':
        return this.subRefsFor(element).then((refs) => refs.tags
          .map((r) => makeSubBranchNode(r, false)));
      case 'pointer-history-root': {
        const entries = await getPointerHistory(element.repoPath!, element.submodulePath!, 20);
        return entries.map((e) => makeHistoryEntry(element.repoPath!, element.submodulePath!, e));
      }
      default:
        return [];
    }
  }

  /** 子模块组内按 fullPath 匹配到的 SubmoduleState（对称分支/标签组取数用；递归搜索嵌套任意深度） */
  private findSub(element: TreeNode): SubmoduleState | undefined {
    const snap = this.store.get(element.repoPath!);
    const target = element.subFullPath;
    if (!target) return undefined;
    const norm = (p?: string) => p?.replace(/\\/g, '/');
    const walk = (subs: SubmoduleState[]): SubmoduleState | undefined => {
      for (const s of subs) {
        if (norm(s.fullPath) === norm(target)) return s;
        const hit = walk(s.nested);
        if (hit) return hit;
      }
      return undefined;
    };
    return walk(snap?.submodules ?? []);
  }

  /** 子模块分支/标签懒加载取数（store.getSubRefs 缓存；结果回写 SubmoduleState 供分组计数使用） */
  private async subRefsFor(element: TreeNode): Promise<{ branches: RefInfoList; tags: RefInfoList }> {
    const sub = this.findSub(element);
    if (!sub?.fullPath) return { branches: [], tags: [] };
    const refs = await this.store.getSubRefs(sub.fullPath);
    // 回写到快照内的 SubmoduleState：分组计数（本地/远程/标签 N）在下次展开时正确
    if (!sub.branches?.length) sub.branches = refs.branches;
    if (!sub.tags?.length) sub.tags = refs.tags;
    return refs;
  }

  /** 本地分支是否为当前 HEAD（远程分支不会匹配分支名，天然排除） */
  private isCurrent(element: TreeNode, ref: { type: string; name: string }): boolean {
    const snap = element.snapshot;
    return snap?.head.kind === 'branch' && snap.head.name === ref.name;
  }
}

/** RefInfo 类型从 git 层 types 复用（此处仅类型引用） */
type RefInfoList = import('../git/types.js').RefInfo[];
