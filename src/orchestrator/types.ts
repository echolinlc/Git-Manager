// src/orchestrator/types.ts
import type { OperationResult, RiskItem, RollbackPoint, SwitchSubTarget } from '../git/types.js';

/** 8 个批量操作类型（设计文档 §8.1 矩阵） */
export type BatchOpKind =
  | 'latest'            // #1 更新到最新
  | 'latest-lock'       // #2 更新到最新及锁定
  | 'version'           // #3 更新到xxx版本
  | 'version-lock'      // #4 更新到xxx版本及锁定
  | 'latest-recursive'  // #5 更新到最新(递归)
  | 'latest-lock-recursive' // #6 更新到最新及锁定(递归)
  | 'version-recursive'     // #7 更新到xxx版本(递归)
  | 'version-lock-recursive'; // #8 更新到xxx版本及锁定(递归)

export function opKindLabel(kind: BatchOpKind): string {
  const map: Record<BatchOpKind, string> = {
    'latest': '更新到最新',
    'latest-lock': '更新到最新及锁定',
    'version': '更新到xxx版本',
    'version-lock': '更新到xxx版本及锁定',
    'latest-recursive': '更新到最新(递归)',
    'latest-lock-recursive': '更新到最新及锁定(递归)',
    'version-recursive': '更新到xxx版本(递归)',
    'version-lock-recursive': '更新到xxx版本及锁定(递归)',
  };
  return map[kind];
}

/** 是否为 version 类操作（需要目标版本选择） */
export function isVersionOp(kind: BatchOpKind): boolean {
  return kind === 'version' || kind === 'version-lock'
    || kind === 'version-recursive' || kind === 'version-lock-recursive';
}

/** 是否为递归操作 */
export function isRecursiveOp(kind: BatchOpKind): boolean {
  return kind.endsWith('-recursive');
}

/** 是否带锁定（嵌套同步到更新后提交记录的版本） */
export function hasLock(kind: BatchOpKind): boolean {
  return kind.includes('-lock');
}

/** 递归 version 操作的逐层版本选择 */
export interface LayerTarget {
  /** 子模块相对路径（相对仓库根），如 'softplan'、'softplan/lib' */
  path: string;
  /** 该层选定的目标：ref 名（标签/分支）或提交 SHA */
  target: string;
  /** 'tag' 固定到标签指向的提交；'branch' 各仓库解析到各自分支尖端；'sha' 精确锁定 */
  targetKind: 'tag' | 'branch' | 'sha';
}

/** 版本候选（选择器数据，跨仓库聚合） */
export interface VersionCandidate {
  name: string;
  kind: 'tag' | 'branch' | 'sha';
  /** 所有选中仓库都拥有该 ref */
  availableInAll: boolean;
  /** 缺少该 ref 的仓库名列表（availableInAll=false 时非空） */
  missingIn: string[];
}

/** 单仓库的批量操作计划 */
export interface RepoBatchPlan {
  repoPath: string;
  repoName: string;
  op: BatchOpKind;
  /** 操作的子模块路径（相对仓库根） */
  submodulePath: string;
  /** 参与状态：ok（执行）/ skip-missing（该仓库无此子模块路径）/ skip-uninitialized */
  status: 'ok' | 'skip-missing' | 'skip-uninitialized';
  skipReason?: string;
  /** dev 本身的目标：latest 时为 undefined（pull 分支尖端）；version 类时为目标 ref */
  devTargetRef?: string;
  /** 子模块目标（version 类时已解析；latest 类执行时动态解析） */
  submoduleTarget?: { ref: string; targetKind: 'tag' | 'branch' | 'sha' };
  /** 递归 version 操作的逐层目标（含第一层，path 全路径） */
  layerTargets?: LayerTarget[];
  /** 预检风险（复用 Git 层 RiskItem） */
  risks: RiskItem[];
}

/** 批量操作计划（多仓库聚合，供确认框渲染） */
export interface BatchPlan {
  op: BatchOpKind;
  submodulePath: string;
  repos: RepoBatchPlan[];
  /** 参与执行的仓库数 */
  execCount: number;
  /** 跳过的仓库数 */
  skipCount: number;
}

/** 单仓库批量执行结果 */
export interface RepoBatchResult {
  repoPath: string;
  repoName: string;
  status: 'success' | 'failed' | 'skipped' | 'cancelled';
  /** dev 更新/检出结果（latest/version 类操作都有） */
  devResult?: OperationResult;
  /** 子模块操作结果 */
  subResult?: OperationResult;
  error?: string;
  /** 执行前捕获的回滚点（仅实际执行了操作的仓库） */
  rollbackPoint?: RollbackPoint;
}

/** 系列执行汇总 */
export interface BatchResult {
  op: BatchOpKind;
  submodulePath: string;
  results: RepoBatchResult[];
  /** 各状态计数 */
  successCount: number;
  failedCount: number;
  skippedCount: number;
  cancelledCount: number;
  /** true 表示执行被用户取消（后续仓库未开始） */
  cancelled: boolean;
}

/** 系列执行器选项 */
export interface SeriesExecutorOptions {
  /** 进度回调：当前仓库索引（1-based）、总数、仓库名、当前阶段描述 */
  onProgress?: (current: number, total: number, repoName: string, stage: string) => void;
  /** 返回 true 时取消：当前仓库执行完即停，后续仓库标记 cancelled */
  shouldCancel?: () => boolean;
  /** 未初始化子模块自动初始化后再参与操作（autoInitSubmodules 配置；默认 false 保持跳过） */
  autoInit?: boolean;
}
