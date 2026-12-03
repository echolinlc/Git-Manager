// src/git/types.ts

/** 提交摘要信息 */
export interface CommitInfo {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  date: string; // ISO 8601
}

/** 单个 ref 信息 */
export interface RefInfo {
  name: string; // 分支名或标签名；远程分支为 "origin/xxx" 形式
  type: 'local-branch' | 'remote-branch' | 'tag';
  commit: string; // 解引用到 commit 的完整 SHA（注释标签已归一化）
}

/** HEAD 状态 */
export interface HeadState {
  kind: 'branch' | 'detached' | 'tag' | 'empty';
  /** branch 时为分支名；tag 时为标签名；detached 为 undefined */
  name?: string;
  sha: string;
  shortSha: string;
}

/** 版本解析结果（设计文档 §7.1 五级优先级） */
export interface VersionInfo {
  sha: string;
  shortSha: string;
  /** 单行展示文本，如 "v1.8.2 (d4e5f6a)"、"main (a1b2c3d)"、"v1.8.2 +5 (a1b2c3d)"、"main 之后 (a1b2c3d)"、"a1b2c3d" */
  display: string;
  kind: 'tag' | 'branch-tip' | 'tag-ancestor' | 'branch-descendant' | 'raw';
  /** kind=tag 时：该 SHA 上全部标签名 */
  tags?: string[];
  /** kind=branch-tip 时：命中的分支名（本地优先） */
  branchTip?: string;
  /** kind=tag-ancestor 时 */
  nearestTag?: string;
  distance?: number;
  /** kind=branch-descendant 时：包含该提交的分支名 */
  containingBranch?: string;
}

/** 子模块状态（递归） */
export interface SubmoduleState {
  /** 相对父仓库的路径 */
  path: string;
  /** 绝对路径 */
  fullPath: string;
  initialized: boolean;
  /** 已初始化时：当前检出 SHA（完整） */
  headSha?: string;
  /** 已初始化且 HEAD 在分支上时：当前分支名（detached 时 undefined；fillVersions 填充） */
  headBranch?: string;
  /** 父仓库 HEAD 中记录的 gitlink SHA（未初始化时也有值） */
  recordedSha: string;
  /** 子模块内部有未提交改动 */
  dirty: boolean;
  /** true 表示 submodule status 行首标记为 U（冲突） */
  conflict: boolean;
  nested: SubmoduleState[];
  /** 已初始化时由 scanRepo 填充 */
  version?: VersionInfo;
  /** 漂移时对锁定 SHA 的版本解析（fillVersions 填充；展示"锁定: vX.Y.Z"用） */
  lockedVersion?: VersionInfo;
  /** 相对父仓库锁定 SHA 的超前/滞后提交数（initialized 且有漂移时填充；无法比较时为 undefined） */
  aheadBehind?: { ahead: number; behind: number };
  /** 相对最新分支（origin/HEAD 指向分支尖端）的超前/滞后提交数（无法确定或不可比较时为 undefined） */
  aheadBehindLatest?: { ahead: number; behind: number };
  /** 子模块自身的分支列表（懒加载缓存：getSubRefs 首次展开填充） */
  branches?: RefInfo[];
  /** 子模块自身的标签列表（懒加载缓存：getSubRefs 首次展开填充） */
  tags?: RefInfo[];
}

/** 单仓库完整快照 */
export interface RepoSnapshot {
  /** 绝对路径 */
  path: string;
  name: string;
  /** 路径无效/不是 git 仓库时为 false */
  valid: boolean;
  error?: string;
  head: HeadState;
  branches: RefInfo[];
  tags: RefInfo[];
  /** 父仓库工作区有未提交改动（含 gitlink 变化） */
  dirty: boolean;
  submodules: SubmoduleState[];
  /** 漂移子模块数（initialized 且 headSha !== recordedSha） */
  driftedCount: number;
}

/** 预检风险项 */
export interface RiskItem {
  repoPath: string;
  /** 涉及的子模块相对路径（工作区级风险为 undefined） */
  submodulePath?: string;
  kind: 'dirty-submodule' | 'dirty-worktree' | 'missing-ref' | 'uninitialized' | 'invalid-repo';
  /** 人类可读描述 */
  message: string;
  /** 是否可通过"强制覆盖"处理 */
  forceable: boolean;
}

/** 回滚点中的一个子模块条目 */
export interface RollbackSub {
  /** 相对顶层仓库的路径 */
  path: string;
  fullPath: string;
  /** 操作前检出 SHA */
  sha: string;
}

/** 指针级回滚点（设计文档 §9.5） */
export interface RollbackPoint {
  repoPath: string;
  /** 操作前 HEAD 若在分支上，为分支名 */
  headName?: string;
  /** 操作前 HEAD 的 commit SHA */
  headSha: string;
  /** 操作前所有已初始化子模块（含嵌套）的检出 SHA */
  submodules: RollbackSub[];
}

/** 切换计划中的一个子模块目标 */
export interface SwitchSubTarget {
  path: string;
  fullPath: string;
  initialized: boolean;
  /** 当前检出 SHA（未初始化为 undefined） */
  fromSha?: string;
  /** 目标提交记录的 gitlink SHA */
  toSha: string;
}

/** 切换计划（设计文档 §9.1 前置校验产物） */
export interface SwitchPlan {
  repoPath: string;
  targetRef: string;
  /** 目标 ref 解析到的 commit SHA */
  targetCommit: string;
  targets: SwitchSubTarget[];
  risks: RiskItem[];
}

/** 切换/更新执行结果 */
export interface OperationResult {
  repoPath: string;
  success: boolean;
  /** 完成的子模块路径列表 */
  syncedPaths: string[];
  skipped: { path: string; reason: string }[];
  error?: string;
  /** 执行前捕获的回滚点 */
  rollbackPoint: RollbackPoint;
}

/** 指针历史条目（设计文档 §6.3） */
export interface PointerChange {
  /** 引入该指针变更的父仓库提交 */
  commit: CommitInfo;
  path: string;
  fromSha: string;
  toSha: string;
  /** 首次遍历（无父提交或父提交无此路径）时 fromSha 为 '' */
}
