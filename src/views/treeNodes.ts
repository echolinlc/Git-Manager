// src/views/treeNodes.ts
import type { RepoSnapshot, SubmoduleState, RefInfo, PointerChange } from '../git/types.js';

export type TreeNodeKind =
  | 'repo'
  | 'branch-group' | 'remote-group' | 'branch'
  | 'tag-group' | 'tag'
  | 'sub-group' | 'submodule' | 'submodule-nested'
  | 'pointer-history-root' | 'pointer-history-entry' | 'loading';

export interface TreeNode {
  kind: TreeNodeKind;
  label: string;
  description?: string;
  tooltip?: string;
  contextValue?: string;
  icon?: string; // codicon id
  collapsible: 0 | 1 | 2; // 0 none, 1 collapsed, 2 expanded
  // 数据载荷
  repoPath?: string;
  /** 仓库节点：快照是否有效（snapshot 存在但可能 invalid） */
  valid?: boolean;
  ref?: RefInfo;
  sub?: SubmoduleState;
  depth?: number;
  /** 相对仓库根的完整子模块路径（嵌套时含父级前缀，如 'softplan/lib'）；指针历史查询用 */
  submodulePath?: string;
  /** 历史条目节点：该节点对应的指针变更（切换到此提交用） */
  history?: PointerChange;
  snapshot?: RepoSnapshot;
}

export function makeRepoNode(repoPath: string, snap: RepoSnapshot | undefined): TreeNode {
  if (!snap || !snap.valid) {
    return {
      kind: 'repo', label: repoPath.split(/[\\/]/).pop() ?? repoPath,
      description: '⚠ 路径失效', icon: 'error', collapsible: 0,
      repoPath, contextValue: 'repo-invalid', snapshot: snap, valid: false,
    };
  }
  const refDesc = snap.head.kind === 'branch' ? snap.head.name
    : snap.head.kind === 'tag' ? snap.head.name
    : snap.head.kind === 'detached' ? `detached ${snap.head.shortSha}`
    : '空仓库';
  const parts = [refDesc];
  if (snap.dirty) parts.push('●脏');
  if (snap.driftedCount > 0) parts.push(`漂移 ${snap.driftedCount}`);
  return {
    kind: 'repo',
    label: snap.name,
    description: parts.join('  '),
    tooltip: snap.dirty ? `${snap.name} 工作区有未提交改动` : snap.name,
    icon: 'repo',
    collapsible: 1,
    repoPath, contextValue: 'repo', snapshot: snap, valid: true,
  };
}

export function makeBranchNode(repoPath: string, ref: RefInfo, isCurrent: boolean): TreeNode {
  return {
    kind: ref.type === 'tag' ? 'tag' : 'branch',
    label: ref.name,
    description: isCurrent ? '← 当前' : undefined,
    icon: ref.type === 'tag' ? 'tag' : isCurrent ? 'circle-filled' : 'git-branch',
    collapsible: 0,
    repoPath, ref,
    contextValue: 'branch',
  };
}

export function makeTagNode(repoPath: string, ref: RefInfo): TreeNode {
  return makeBranchNode(repoPath, ref, false);
}

/** 分组节点（本地/远程分支组、标签组、子模块组） */
export function makeGroupNode(
  kind: Extract<TreeNodeKind, 'branch-group' | 'remote-group' | 'tag-group' | 'sub-group'>,
  label: string,
  repoPath: string,
  icon: string,
  contextValue: string,
): TreeNode {
  return { kind, label, collapsible: 1, repoPath, icon, contextValue };
}

/**
 * 子模块节点。
 * @param sub 子模块状态
 * @param depth 嵌套层级（0 = 一级子模块）
 * @param fullPath 相对仓库根的完整路径（嵌套时含父级前缀，如 'softplan/lib'）；
 *   指针历史查询需要完整路径，未传时回退为 sub.path
 * @param repoPath 所属仓库绝对路径
 */
export function makeSubmoduleNode(
  sub: SubmoduleState, depth: number, fullPath?: string, repoPath?: string,
): TreeNode {
  const kind: TreeNodeKind = depth === 0 ? 'submodule' : 'submodule-nested';
  const ctx = kind === 'submodule' ? 'submodule' : 'submodule-nested';
  let label: string;
  let tooltip: string;
  if (!sub.initialized) {
    label = `${sub.path}  ⊘未初始化`;
    tooltip = `${sub.path}：子模块未初始化（父仓库记录 ${sub.recordedSha.slice(0, 7)}）`;
  } else {
    const v = sub.version?.display ?? sub.headSha?.slice(0, 7) ?? '';
    const isLocked = sub.headSha === sub.recordedSha;
    // 相对最新分支（origin/HEAD 尖端）的箭头：↓N = 落后最新 N 个提交
    // 紧凑记法（tooltip 里写全含义）
    const abl = sub.aheadBehindLatest;
    const arrows = abl
      ? [
        abl.ahead > 0 ? `↑${abl.ahead}` : '',
        abl.behind > 0 ? `↓${abl.behind}` : '',
      ].filter(Boolean).join('')
      : '';
    const stateBadge = sub.conflict ? ' ✗冲突' : sub.dirty ? ' ●脏' : '';
    if (isLocked) {
      label = `${sub.path}  ${v} 🔒${arrows ? ` ${arrows}` : ''}${stateBadge}`;
      tooltip = `${sub.path}：与父仓库锁定版本一致`
        + (abl
          ? abl.ahead > 0 && abl.behind > 0
            ? `；领先最新分支 ${abl.ahead} 个提交、落后 ${abl.behind} 个提交`
            : abl.ahead > 0 ? `；领先最新分支 ${abl.ahead} 个提交`
            : `；落后最新分支 ${abl.behind} 个提交`
          : '');
    } else {
      const lockedV = sub.lockedVersion?.display ?? sub.recordedSha.slice(0, 7);
      label = `${sub.path}  ${v}${arrows ? ` ${arrows}` : ''}${stateBadge}`;
      const ab = sub.aheadBehind;
      const lockDir = ab
        ? ab.ahead > 0 && ab.behind > 0
          ? `领先锁定 ${ab.ahead} 个提交、落后锁定 ${ab.behind} 个提交`
          : ab.ahead > 0 ? `领先锁定 ${ab.ahead} 个提交`
          : `落后锁定 ${ab.behind} 个提交`
        : '与锁定提交历史不可比较';
      tooltip = `${sub.path}：当前检出 ${v}，父仓库锁定 ${lockedV}（右键「锁定子模块到指定版本」可选回锁定版本）${ab ? `；${lockDir}` : ''}`
        + (abl
          ? abl.ahead > 0 && abl.behind > 0
            ? `；领先最新分支 ${abl.ahead} 个提交、落后 ${abl.behind} 个提交`
            : abl.ahead > 0 ? `；领先最新分支 ${abl.ahead} 个提交`
            : `；落后最新分支 ${abl.behind} 个提交`
          : '');
    }
  }
  return {
    kind, label, tooltip,
    icon: !sub.initialized ? 'circle-slash' : sub.conflict ? 'error' : sub.headSha !== sub.recordedSha ? 'warning' : 'check',
    collapsible: 1, // 子模块可展开：嵌套子模块 + 指针历史
    repoPath,
    sub, depth,
    submodulePath: fullPath ?? sub.path,
    contextValue: ctx,
  };
}

export function makePointerHistoryRoot(repoPath: string, submodulePath: string): TreeNode {
  return {
    kind: 'pointer-history-root', label: '指针历史', icon: 'history',
    collapsible: 1, repoPath, submodulePath, contextValue: 'submodule-history',
  };
}

export function makeHistoryEntry(repoPath: string, submodulePath: string, entry: PointerChange): TreeNode {
  const arrow = entry.fromSha ? `${entry.fromSha.slice(0, 7)} → ${entry.toSha.slice(0, 7)}` : `引入 ${entry.toSha.slice(0, 7)}`;
  return {
    kind: 'pointer-history-entry',
    label: entry.commit.subject,
    description: `${arrow} · ${entry.commit.date.slice(0, 10)}`,
    tooltip: `${entry.commit.subject}\n${entry.commit.author} ${entry.commit.date}\n${arrow}`,
    icon: 'git-commit',
    collapsible: 0,
    repoPath, submodulePath, history: entry, contextValue: 'submodule-history-entry',
  };
}

/** kind → contextValue 回退映射（节点未显式携带 contextValue 时使用） */
const KIND_CONTEXT: Partial<Record<TreeNodeKind, string>> = {
  repo: 'repo',
  branch: 'branch',
  tag: 'branch', // 标签与分支共用 checkout 命令
  submodule: 'submodule',
  'submodule-nested': 'submodule-nested',
  'pointer-history-root': 'submodule-history',
  'pointer-history-entry': 'submodule-history',
};

/** viewItem 上下文（menus when 子句匹配用）；优先取节点携带的 contextValue */
export function nodeContext(node: TreeNode): string {
  return node.contextValue ?? KIND_CONTEXT[node.kind] ?? '';
}

/** 展示标签（测试锚点）：label + description（TreeItem 实际展示的全部文本） */
export function nodeLabel(node: TreeNode): string {
  return node.description ? `${node.label} ${node.description}` : node.label;
}

export function nodeTooltip(node: TreeNode): string {
  return node.tooltip ?? node.label;
}
