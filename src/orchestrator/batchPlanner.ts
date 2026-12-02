// src/orchestrator/batchPlanner.ts
import { execGit } from '../git/exec.js';
import { scanSubmodules } from '../git/submoduleScanner.js';
import { listTags, listBranches } from '../git/repoScanner.js';
import type { SubmoduleState, RiskItem } from '../git/types.js';
import type {
  BatchOpKind, BatchPlan, RepoBatchPlan, VersionCandidate, LayerTarget,
} from './types.js';
import { isVersionOp, isRecursiveOp } from './types.js';

export interface BatchTargetSpec {
  /** version 类单层操作：目标 ref */
  target?: string;
  targetKind?: 'tag' | 'branch' | 'sha';
  /** version-recursive 类：逐层目标（第一层必须包含） */
  layerTargets?: LayerTarget[];
}

/** 跨仓库按路径匹配子模块（设计文档 §8.3 第 2 步） */
export async function matchSubmoduleAcrossRepos(
  repoPaths: string[],
  submodulePath: string
): Promise<{ repoPath: string; sub?: SubmoduleState; initialized: boolean }[]> {
  return Promise.all(repoPaths.map(async (repoPath) => {
    const subs = await scanSubmodules(repoPath);
    const sub = subs.find((s) => s.path === submodulePath);
    return { repoPath, sub, initialized: !!sub?.initialized };
  }));
}

/** 仓库路径 p 下 ref 名为 name 的提交是否存在 */
async function hasRef(repoPath: string, name: string): Promise<boolean> {
  const r = await execGit(['rev-parse', '--verify', `${name}^{commit}`], {
    cwd: repoPath, allowNonZero: true,
  });
  return r.exitCode === 0;
}

/**
 * 跨仓库版本候选聚合（设计文档 §8.3 第 4 步）：标签+分支合并列表，
 * 交集标 availableInAll，并集标 missingIn。parentPath 用于递归层的
 * ref 查询（传 '' 表示仓库根）。
 */
export async function collectVersionCandidates(
  repoPaths: string[],
  parentPath: string
): Promise<VersionCandidate[]> {
  const maps = await Promise.all(repoPaths.map(async (repoPath) => {
    const cwd = parentPath ? parentPath : repoPath;
    // 注意：parentPath 是子模块工作目录，ref 查询在其中执行
    const [tags, branches] = await Promise.all([
      listTags(cwd), listBranches(cwd),
    ]);
    return { tags, branches };
  }));

  const candidates = new Map<string, VersionCandidate>();
  const addCandidate = (name: string, kind: 'tag' | 'branch') => {
    const c = candidates.get(name) ?? { name, kind, availableInAll: true, missingIn: [] };
    // availableInAll 默认 true，逐仓库累积 missingIn
    candidates.set(name, c);
  };

  // 累积每个仓库拥有的名字
  const ownedBy = new Map<string, Set<string>>();
  repoPaths.forEach((repoPath, i) => {
    const names = new Set<string>();
    for (const t of maps[i].tags) { addCandidate(t.name, 'tag'); names.add(t.name); }
    for (const b of maps[i].branches) { addCandidate(b.name, 'branch'); names.add(b.name); }
    ownedBy.set(repoPath, names);
  });
  for (const c of candidates.values()) {
    c.missingIn = repoPaths.filter((p) => !ownedBy.get(p)!.has(c.name));
    c.availableInAll = c.missingIn.length === 0;
  }
  return [...candidates.values()];
}

/** 生成单仓库计划（子模块状态 + 风险收集） */
async function planRepoBatch(
  repoPath: string,
  op: BatchOpKind,
  submodulePath: string,
  spec: BatchTargetSpec
): Promise<RepoBatchPlan> {
  const base: RepoBatchPlan = {
    repoPath,
    repoName: repoPath.split(/[\\/]/).pop() ?? repoPath,
    op, submodulePath, status: 'ok', risks: [],
  };

  const subs = await scanSubmodules(repoPath);
  const sub = subs.find((s) => s.path === submodulePath);
  if (!sub) {
    return { ...base, status: 'skip-missing', skipReason: `仓库无子模块 ${submodulePath}` };
  }
  if (!sub.initialized) {
    return { ...base, status: 'skip-uninitialized', skipReason: '子模块未初始化' };
  }

  const risks: RiskItem[] = [];
  if (sub.dirty) {
    risks.push({
      repoPath, submodulePath, kind: 'dirty-submodule',
      message: `子模块 ${submodulePath} 有未提交改动（阻断；可强制覆盖）`, forceable: true,
    });
  }

  let devTargetRef: string | undefined;
  let submoduleTarget: RepoBatchPlan['submoduleTarget'];
  let layerTargets: LayerTarget[] | undefined;

  if (isVersionOp(op)) {
    if (isRecursiveOp(op)) {
      layerTargets = spec.layerTargets;
      if (!layerTargets?.length) {
        return { ...base, status: 'skip-missing', skipReason: '递归操作缺少逐层目标' };
      }
      // 逐层 ref 存在性校验（在该仓库对应子模块目录中校验）。
      // dev 目标取 layerTargets[0]（递归 version 的 dev 侧语义也是检出选定 ref），
      // submoduleTarget 由执行器从 layerTargets[0] 推导，不在此设置。
      devTargetRef = layerTargets[0].target;
      for (const lt of layerTargets) {
        const layerDir = lt.path === submodulePath ? sub.fullPath
          : (await scanSubmodules(sub.fullPath)).find((s) => `${submodulePath}/${s.path}` === lt.path)?.fullPath;
        if (!layerDir) {
          risks.push({
            repoPath, submodulePath: lt.path, kind: 'missing-ref',
            message: `递归层 ${lt.path} 在本仓库不可定位`, forceable: false,
          });
          continue;
        }
        if (!(await hasRef(layerDir, lt.target))) {
          risks.push({
            repoPath, submodulePath: lt.path, kind: 'missing-ref',
            message: `层 ${lt.path} 目标 "${lt.target}" 在本仓库不存在`, forceable: false,
          });
        }
      }
    } else {
      devTargetRef = spec.target;
      submoduleTarget = { ref: spec.target!, targetKind: spec.targetKind! };
      // dev 侧与子模块侧的 ref 都要存在（dev 的 ref 在仓库根校验，子模块 ref 在子模块内校验）
      if (!(await hasRef(repoPath, spec.target!))) {
        risks.push({
          repoPath, kind: 'missing-ref',
          message: `dev 仓库目标 ref "${spec.target}" 不存在`, forceable: false,
        });
      }
      if (!(await hasRef(sub.fullPath, spec.target!))) {
        risks.push({
          repoPath, submodulePath, kind: 'missing-ref',
          message: `子模块目标 "${spec.target}" 在本仓库不存在`, forceable: false,
        });
      }
    }
  }

  return { ...base, risks, devTargetRef, submoduleTarget, layerTargets };
}

/** 生成批量操作计划（设计文档 §8.3 第 5 步聚合确认的数据源） */
export async function planBatch(
  repoPaths: string[],
  submodulePath: string,
  op: BatchOpKind,
  spec: BatchTargetSpec = {}
): Promise<BatchPlan> {
  const repos = await Promise.all(repoPaths.map((p) => planRepoBatch(p, op, submodulePath, spec)));
  const execCount = repos.filter((r) => r.status === 'ok').length;
  const skipCount = repos.filter((r) => r.status !== 'ok').length;
  return { op, submodulePath, repos, execCount, skipCount };
}

/**
 * 多子模块批量：每个子模块独立生成计划，返回数组（执行按顺序）。
 * 同一目标版本施加到全部选中子模块；version-recursive 的逐层目标以
 * 第一个子模块为锚（嵌套层路径只对第一个子模块有意义），其余子模块
 * 只取第一层目标（自身路径 + 选定 ref）。
 */
export async function planBatchMulti(
  repoPaths: string[],
  submodulePaths: string[],
  op: BatchOpKind,
  spec: BatchTargetSpec = {}
): Promise<BatchPlan[]> {
  return Promise.all(submodulePaths.map((path, i) => {
    let subSpec = spec;
    if (isRecursiveOp(op) && spec.layerTargets?.length) {
      const first = spec.layerTargets[0];
      subSpec = {
        layerTargets: [
          { path, target: first.target, targetKind: first.targetKind },
          ...(i === 0 ? spec.layerTargets.slice(1) : []),
        ],
      };
    }
    return planBatch(repoPaths, path, op, subSpec);
  }));
}
