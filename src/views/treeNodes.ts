// src/views/treeNodes.ts
import type { RepoSnapshot, SubmoduleState, RefInfo, PointerChange } from '../git/types.js';

export type TreeNodeKind =
  | 'repo'
  | 'branch-group' | 'remote-group' | 'branch'
  | 'tag-group' | 'tag'
  | 'sub-group' | 'submodule' | 'submodule-nested'
  | 'changes-group'
  | 'sub-branch-group' | 'sub-remote-group' | 'sub-tag-group'
  | 'sub-change-group' | 'sub-change'
  | 'gitlink-change'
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
  /** 数字徽标（VSCode TreeItem.badge，黄球数字）：未提交变更数 */
  badgeCount?: number;
  badgeTooltip?: string;
  /** 子模块节点展开后的变更组子节点载荷（Task 4 总览内联变更） */
  subFullPath?: string;
  /** gitlink-change 节点：父仓库记录 SHA / 工作区检出 SHA（展示名解析后由 fromDisplay/toDisplay 承载） */
  fromSha?: string;
  toSha?: string;
  fromDisplay?: string;
  toDisplay?: string;
  /** 变更文件节点的状态（stageFile/unstageFile/discardFile 直取，绕过描述反查） */
  changeState?: 'staged' | 'unstaged' | 'untracked';
  /** 变更文件相对子模块根的路径（rename 时为新路径） */
  filePath?: string;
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
  // 未提交变更聚合（近似）：父仓库脏计 1 + 每个漂移/脏子模块计 1
  const badgeCount = (snap.dirty ? 1 : 0) + snap.driftedCount + countDirtySubs(snap.submodules);
  return {
    kind: 'repo',
    label: snap.name,
    description: refDesc,
    tooltip: badgeCount > 0
      ? `${snap.name}：${badgeCount} 项未提交变更（父仓库改动 + 漂移/脏子模块）`
      : snap.name,
    icon: 'repo',
    collapsible: 1,
    repoPath, contextValue: 'repo', snapshot: snap, valid: true,
    badgeCount: badgeCount > 0 ? badgeCount : undefined,
    badgeTooltip: '未提交变更',
  };
}

/** 递归统计脏子模块数（不含漂移；漂移由 driftedCount 承载） */
function countDirtySubs(subs: SubmoduleState[]): number {
  return subs.reduce((n, s) => n + (s.dirty ? 1 : 0) + countDirtySubs(s.nested), 0);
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

/**
 * 子模块分支/标签行（总览对称树 sub-*-group 子节点）：
 * label = ref 名（不带版本解析后缀——版本展示属父仓库行/子模块节点行）；
 * description = 当前分支时「← 当前」；contextValue = 'sub-branch'，
 * 右键「切换到该分支/标签」在子模块工作目录内检出（checkoutRef 按 subFullPath 分派）。
 */
export function makeSubBranchNode(ref: RefInfo, isCurrent: boolean): TreeNode {
  return {
    kind: ref.type === 'tag' ? 'tag' : 'branch',
    label: ref.name,
    description: isCurrent ? '← 当前' : undefined,
    icon: ref.type === 'tag' ? 'tag' : isCurrent ? 'circle-filled' : 'git-branch',
    collapsible: 0,
    ref,
    contextValue: 'sub-branch',
  };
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
  if (!sub.initialized) {
    const tooltip = `${sub.path}：子模块未初始化（父仓库记录 ${sub.recordedSha.slice(0, 7)}）。点击或右键「初始化子模块」可初始化`;
    label = `${sub.path}  ⊘未初始化`;
    return {
      kind, label, tooltip,
      icon: 'circle-slash',
      collapsible: 0, // 未初始化无可展开内容；点击节点即触发初始化命令
      repoPath,
      sub, depth,
      submodulePath: fullPath ?? sub.path,
      contextValue: ctx,
    };
  }
  const v = sub.version?.display ?? sub.headSha?.slice(0, 7) ?? '';
  const isLocked = sub.headSha === sub.recordedSha;
  const stateBadge = sub.conflict ? ' ✗冲突' : '';
  let tooltip: string;
  if (isLocked) {
    label = `${sub.path}  ${v} 🔒${stateBadge}`;
    const abl = sub.aheadBehindLatest;
    if (abl) {
      const dir = abl.ahead > 0 && abl.behind > 0
        ? `领先最新分支 ${abl.ahead} 个提交、落后 ${abl.behind} 个提交`
        : abl.ahead > 0 ? `领先最新分支 ${abl.ahead} 个提交`
        : `落后最新分支 ${abl.behind} 个提交`;
      tooltip = `${sub.path}：与父仓库锁定版本一致；${dir}`;
    } else {
      tooltip = `${sub.path}：与父仓库锁定版本一致`;
    }
  } else {
    // 不一致：`当前：xxx 锁定：xxxx`（无 🔒、无箭头；领先/落后信息放 tooltip）
    const lockedV = sub.lockedVersion?.display ?? sub.recordedSha.slice(0, 7);
    label = `${sub.path}  当前：${v}${stateBadge}  锁定：${lockedV}`;
    const ab = sub.aheadBehind;
    const lockDir = ab
      ? ab.ahead > 0 && ab.behind > 0
        ? `领先锁定 ${ab.ahead} 个提交、落后锁定 ${ab.behind} 个提交`
        : ab.ahead > 0 ? `领先锁定 ${ab.ahead} 个提交`
        : `落后锁定 ${ab.behind} 个提交`
      : '与锁定提交历史不可比较';
    const abl = sub.aheadBehindLatest;
    const latestDir = abl && (abl.ahead > 0 || abl.behind > 0)
      ? abl.ahead > 0 && abl.behind > 0
        ? `；领先最新分支 ${abl.ahead} 个提交、落后 ${abl.behind} 个提交`
        : abl.ahead > 0 ? `；领先最新分支 ${abl.ahead} 个提交`
        : `；落后最新分支 ${abl.behind} 个提交`
      : '';
    tooltip = `当前检出与父仓库锁定不一致。右键「锁定子模块到指定版本」或「切换到该分支/标签」可恢复一致`
      + `（当前检出 ${v}，父仓库锁定 ${lockedV}；${lockDir}${latestDir}）`;
  }
  return {
    kind, label, tooltip,
    icon: sub.conflict ? 'error' : sub.headSha !== sub.recordedSha ? 'warning' : 'check',
    collapsible: 1, // 子模块可展开：嵌套子模块 + 变更组 + 指针历史
    repoPath,
    sub, depth,
    submodulePath: fullPath ?? sub.path,
    contextValue: ctx,
    badgeCount: sub.dirty && !sub.conflict ? 1 : undefined,
    badgeTooltip: sub.dirty ? '子模块内有未提交变更' : undefined,
  };
}

export function makePointerHistoryRoot(repoPath: string, submodulePath: string): TreeNode {
  return {
    kind: 'pointer-history-root', label: '指针历史', icon: 'history',
    collapsible: 1, repoPath, submodulePath, contextValue: 'submodule-history',
  };
}

/** 子模块「变更」组节点（Task 4：总览树内联文件级变更） */
export function makeSubChangeGroup(repoPath: string, subFullPath: string, count: number): TreeNode {
  return {
    kind: 'sub-change-group', label: `变更 (${count})`, icon: 'diff',
    collapsible: 2, repoPath, subFullPath, submodulePath: subFullPath,
    contextValue: 'sub-change-group',
  };
}

/** 子模块内单个变更文件节点（点击 diff，右键暂存/取消暂存/放弃） */
export function makeSubChangeNode(
  repoPath: string, subFullPath: string,
  change: { path: string; state: 'staged' | 'unstaged' | 'untracked'; renameFrom?: string },
): TreeNode {
  const stateDesc = change.state === 'staged' ? '已暂存'
    : change.state === 'untracked' ? '未跟踪' : '已修改';
  return {
    kind: 'sub-change',
    label: change.renameFrom ? `${change.renameFrom} → ${change.path}` : change.path,
    description: stateDesc,
    tooltip: `${change.path}（${stateDesc}）：点击打开 diff，右键可暂存 / 取消暂存 / 放弃更改`,
    icon: change.state === 'staged' ? 'git-staging' : change.state === 'untracked' ? 'new-file' : 'edit',
    collapsible: 0,
    repoPath, subFullPath, submodulePath: subFullPath,
    filePath: change.path,
    changeState: change.state,
    contextValue: 'sub-change',
  };
}

/** 父仓库/子模块「变更」组节点（对称树：父与子共用同一分组形态） */
export function makeChangesGroupNode(repoPath: string, count: number, subFullPath?: string): TreeNode {
  return {
    kind: 'changes-group',
    label: `变更 (${count})`,
    icon: 'diff-multiple',
    collapsible: 1,
    repoPath, subFullPath,
    submodulePath: subFullPath,
    contextValue: subFullPath ? 'sub-changes-group' : 'changes-group',
  };
}

/**
 * gitlink 变更行节点（父仓库变更组内）：
 * description = `指针变更 ${fromDisplay} → ${toDisplay}`（解析名，解析失败回退短 SHA）。
 * 点击打开指针详情，右键提交该指针。
 */
export function makeGitlinkChangeNode(
  repoPath: string,
  subFullPath: string,
  info: { path: string; fromSha: string; toSha: string; fromDisplay: string; toDisplay: string },
): TreeNode {
  return {
    kind: 'gitlink-change',
    label: info.path,
    description: `指针变更 ${info.fromDisplay} → ${info.toDisplay}`,
    tooltip: `${info.path}：父仓库记录 ${info.fromDisplay}，工作区检出 ${info.toDisplay}。右键「提交子模块指针」提交该变更`,
    icon: 'arrow-both',
    collapsible: 0,
    repoPath,
    subFullPath,
    submodulePath: info.path,
    fromSha: info.fromSha,
    toSha: info.toSha,
    fromDisplay: info.fromDisplay,
    toDisplay: info.toDisplay,
    contextValue: 'gitlink-change',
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
  tag: 'branch', // 标签与分支共用 checkout 命令；子模块分支行自带 contextValue='sub-branch'
  submodule: 'submodule',
  'submodule-nested': 'submodule-nested',
  'changes-group': 'changes-group',
  'sub-branch-group': 'branch-local',
  'sub-remote-group': 'branch-remote',
  'sub-tag-group': 'tag-group',
  'sub-change-group': 'sub-change-group',
  'sub-change': 'sub-change',
  'gitlink-change': 'gitlink-change',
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
