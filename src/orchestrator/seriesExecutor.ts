// src/orchestrator/seriesExecutor.ts
import { execGit } from '../git/exec.js';
import { scanSubmodules } from '../git/submoduleScanner.js';
import { initSubmodules } from '../git/submoduleInit.js';
import { planBatch } from './batchPlanner.js';
import { planSwitch, executeSwitch, updateDevLatest, updateSubmodulesLatest, SubmoduleDirtyError } from '../git/index.js';
import type { OperationResult, RollbackPoint, SubmoduleState } from '../git/types.js';
import type { BatchPlan, RepoBatchPlan, RepoBatchResult, BatchResult, SeriesExecutorOptions } from './types.js';
import { isVersionOp, isRecursiveOp, hasLock } from './types.js';

/** 子模块操作结果（内部，检出类路径的产物） */
interface SubOpResult extends Omit<OperationResult, 'repoPath'> {}

/**
 * 系列执行（设计文档 §8.3 第 6 步）：逐仓库独立执行、失败隔离、
 * 取消=当前仓库完成后后续标记 cancelled、进度回调。
 */
export async function executeBatchPlan(
  plan: BatchPlan,
  opts: SeriesExecutorOptions
): Promise<BatchResult> {
  const results: RepoBatchResult[] = [];
  const total = plan.repos.length;
  let cancelled = false;

  for (let i = 0; i < plan.repos.length; i++) {
    const rp = plan.repos[i];
    // 取消检查在每个仓库开始前进行（含第一个）：返回 true 时本仓库及
    // 后续仓库标记 cancelled、不开始（§8.3 取消语义="当前仓库执行完即停"）
    if (cancelled || opts.shouldCancel?.()) {
      cancelled = true;
      results.push({ repoPath: rp.repoPath, repoName: rp.repoName, status: 'cancelled' });
      continue;
    }
    opts.onProgress?.(i + 1, total, rp.repoPath, '开始');
    results.push(await executeRepoPlan(rp, opts));
  }

  return {
    op: plan.op, submodulePath: plan.submodulePath, results,
    successCount: results.filter((r) => r.status === 'success').length,
    failedCount: results.filter((r) => r.status === 'failed').length,
    skippedCount: results.filter((r) => r.status === 'skipped').length,
    cancelledCount: results.filter((r) => r.status === 'cancelled').length,
    cancelled,
  };
}

/**
 * 多子模块批量执行：plans 顺序执行（每个 plan 内部仍按仓库逐个执行）。
 * 取消传播：某个 plan 被取消后，后续 plan 的全部仓库直接标记 cancelled。
 */
export async function executeBatchPlans(
  plans: BatchPlan[],
  opts: SeriesExecutorOptions
): Promise<BatchResult[]> {
  const results: BatchResult[] = [];
  let cancelled = false;
  for (const plan of plans) {
    if (cancelled) {
      results.push({
        op: plan.op, submodulePath: plan.submodulePath,
        results: plan.repos.map((rp) => ({ repoPath: rp.repoPath, repoName: rp.repoName, status: 'cancelled' as const })),
        successCount: 0, failedCount: 0,
        skippedCount: 0, cancelledCount: plan.repos.length, cancelled: true,
      });
      continue;
    }
    const r = await executeBatchPlan(plan, opts);
    if (r.cancelled) cancelled = true;
    results.push(r);
  }
  return results;
}

/** 多计划结果合并（汇总计数跨计划累加，results 拼接；op 取首个非 cancelled 计划的） */
export function mergeBatchResults(results: BatchResult[]): BatchResult {
  if (results.length === 0) {
    throw new Error('mergeBatchResults: empty results');
  }
  const merged: BatchResult = {
    op: results[0].op,
    submodulePath: results.map((r) => r.submodulePath).join(', '),
    results: results.flatMap((r) => r.results),
    successCount: 0, failedCount: 0, skippedCount: 0, cancelledCount: 0,
    cancelled: results.some((r) => r.cancelled),
  };
  for (const r of results) {
    merged.successCount += r.successCount;
    merged.failedCount += r.failedCount;
    merged.skippedCount += r.skippedCount;
    merged.cancelledCount += r.cancelledCount;
  }
  return merged;
}

/** 执行单仓库计划：dev 更新 → 子模块更新（8 操作矩阵 §8.2 执行顺序） */
async function executeRepoPlan(
  rp: RepoBatchPlan,
  opts: SeriesExecutorOptions
): Promise<RepoBatchResult> {
  if (rp.status !== 'ok') {
    // autoInit：计划时因未初始化被跳过的仓库先自动初始化再参与（自动现场保障）
    if (rp.status === 'skip-uninitialized' && opts.autoInit) {
      const r = await initSubmodules(rp.repoPath);
      if (!r.failed.length) {
        const replanned = await planBatch([rp.repoPath], rp.submodulePath, rp.op, {
          target: rp.submoduleTarget?.ref,
          targetKind: rp.submoduleTarget?.targetKind,
          layerTargets: rp.layerTargets,
        });
        const retry = replanned.repos.find((x) => x.repoPath === rp.repoPath);
        if (retry?.status === 'ok') {
          return executeRepoPlan({ ...retry, repoName: rp.repoName }, opts);
        }
      }
    }
    return { repoPath: rp.repoPath, repoName: rp.repoName, status: 'skipped', error: rp.skipReason };
  }
  // 阶段级进度（checkout/fetch 等细粒度步骤）不经过外部 onProgress——
  // 外部回调按仓库粒度触发（每仓库开始时一次）；细粒度通道后续接入视图层
  const onProgress = (_stage: string) => {};

  try {
    // dev 本身更新（§8.2 ①）：version 类检出选定 ref（递归版取 layerTargets[0]），
    // latest 类 pull 分支尖端
    let devResult: OperationResult;
    const devTarget = isVersionOp(rp.op)
      ? (isRecursiveOp(rp.op) ? rp.layerTargets?.[0].target : rp.devTargetRef)
      : undefined;
    if (devTarget) {
      onProgress(`dev checkout ${devTarget}`);
      const devPlan = await planSwitch(rp.repoPath, devTarget);
      const sw = await executeSwitch(devPlan, { force: false, onProgress });
      devResult = sw;
      if (!sw.success) {
        return { repoPath: rp.repoPath, repoName: rp.repoName, status: 'failed', devResult: sw, error: sw.error };
      }
    } else {
      onProgress('dev pull');
      devResult = await updateDevLatest(rp.repoPath);
      if (!devResult.success) {
        return { repoPath: rp.repoPath, repoName: rp.repoName, status: 'failed', devResult, error: devResult.error };
      }
    }

    // 子模块操作（§8.2 ②③）；autoInit 透传给更新路径（自动现场保障）
    onProgress(`submodule ${rp.op}`);
    let subResult: OperationResult | SubOpResult;
    if (isRecursiveOp(rp.op)) {
      if (isVersionOp(rp.op)) {
        subResult = await checkoutRecursiveLayers(rp, onProgress, opts.autoInit);
        // #8（version-lock-recursive）：矩阵 #8 = 每层检出选定版本
        // + 更深层按最深处提交记录锁定——选中层链之下递归锁定到
        // 最深处检出提交记录的 gitlink（#7 只检出、不锁定）
        if (hasLock(rp.op) && subResult.success) {
          subResult = await lockBelowDeepestLayer(rp, subResult, opts.autoInit);
        }
      } else if (hasLock(rp.op)) {
        // #6（latest-lock-recursive）：矩阵 #6 = 一级各自远程尖端
        // + 更深层按各层更新后的提交记录锁定——与 #2 同一执行路径
        //（lockNested 递归对齐到更新后父 HEAD 记录的 gitlink）。
        // 不可走 recursive:true（那是 #5，全部层级各自尖端、无锁定）
        subResult = await updateSubmodulesLatest(rp.repoPath, {
          recursive: false, lockNested: true, autoInit: opts.autoInit,
        });
      } else {
        subResult = await updateSubmodulesLatest(rp.repoPath, { recursive: true, autoInit: opts.autoInit });
      }
    } else if (hasLock(rp.op)) {
      if (isVersionOp(rp.op)) {
        // version-lock：先检出子模块到目标，再锁定嵌套
        subResult = await checkoutSubAndLock(rp, onProgress, opts.autoInit);
      } else {
        subResult = await updateSubmodulesLatest(rp.repoPath, { recursive: false, lockNested: true, autoInit: opts.autoInit });
      }
    } else if (isVersionOp(rp.op)) {
      // version 非递归非锁定：仅检出第一层子模块到目标
      subResult = await checkoutSubOnly(rp, onProgress, opts.autoInit);
    } else {
      // latest 非递归非锁定
      subResult = await updateSubmodulesLatest(rp.repoPath, { recursive: false, autoInit: opts.autoInit });
    }

    if (!subResult.success) {
      return { repoPath: rp.repoPath, repoName: rp.repoName, status: 'failed', devResult, subResult: { ...subResult, repoPath: rp.repoPath }, error: subResult.error };
    }
    return {
      repoPath: rp.repoPath, repoName: rp.repoName, status: 'success',
      devResult, subResult: { ...subResult, repoPath: rp.repoPath },
      // 回滚点以先捕获的 dev 为准（捕获早于任何变更，见 mergeRollbackPoints）
      rollbackPoint: mergeRollbackPoints(devResult, subResult),
    };
  } catch (err) {
    return {
      repoPath: rp.repoPath, repoName: rp.repoName, status: 'failed',
      error: err instanceof SubmoduleDirtyError
        ? `${err.message}`.replace(/"/g, '')
        : String(err),
    };
  }
}

/** version 非递归非锁定：检出第一层子模块到目标（回滚点在任何检出前捕获） */
async function checkoutSubOnly(
  rp: RepoBatchPlan,
  onProgress: (s: string) => void,
  autoInit?: boolean
): Promise<SubOpResult> {
  const rollbackPoint = await capturePoint(rp.repoPath);
  const sub = await findSub(rp.repoPath, rp.submodulePath, autoInit);
  const target = await resolveTarget(sub.fullPath, rp.submoduleTarget!);
  onProgress(`checkout ${rp.submodulePath} → ${rp.submoduleTarget!.ref}`);
  await execGit(['checkout', target], { cwd: sub.fullPath });
  return {
    success: true, syncedPaths: [rp.submodulePath], skipped: [], rollbackPoint,
  };
}

/** version-lock：检出第一层 + 嵌套锁定（回滚点在任何检出前捕获） */
async function checkoutSubAndLock(
  rp: RepoBatchPlan,
  onProgress: (s: string) => void,
  autoInit?: boolean
): Promise<SubOpResult> {
  const rollbackPoint = await capturePoint(rp.repoPath);
  const sub = await findSub(rp.repoPath, rp.submodulePath, autoInit);
  const target = await resolveTarget(sub.fullPath, rp.submoduleTarget!);
  onProgress(`checkout ${rp.submodulePath} → ${rp.submoduleTarget!.ref}`);
  await execGit(['checkout', target], { cwd: sub.fullPath });
  // 嵌套锁定：递归扫描并把每层检出对齐到父仓库 HEAD 记录的 gitlink
  const synced: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  await lockNested(sub.fullPath, rp.submodulePath, synced, skipped, autoInit);
  return {
    success: true, syncedPaths: [rp.submodulePath, ...synced], skipped, rollbackPoint,
  };
}

async function lockNested(
  parent: string, prefix: string,
  acc: string[], skip: { path: string; reason: string }[],
  autoInit?: boolean
): Promise<void> {
  const subs = await scanSubmodules(parent);
  for (const s of subs) {
    if (!s.initialized || !s.headSha) {
      // autoInit：初始化嵌套层后重扫再锁定（自动现场保障）
      if (autoInit) {
        const r = await initSubmodules(parent, [s.path]);
        const failed = r.failed.find((f) => f.path === s.path);
        if (failed) { skip.push({ path: prefix + s.path, reason: `自动初始化失败: ${failed.reason}` }); continue; }
        const re = await scanSubmodules(parent);
        const now = re.find((x) => x.path === s.path);
        if (!now?.initialized || !now.headSha) {
          skip.push({ path: prefix + s.path, reason: '自动初始化后仍未就绪' });
          continue;
        }
        if (now.headSha !== now.recordedSha) {
          await execGit(['checkout', now.recordedSha], { cwd: now.fullPath });
          acc.push(prefix + now.path);
        }
        await lockNested(now.fullPath, `${prefix}${now.path}/`, acc, skip, true);
        continue;
      }
      skip.push({ path: prefix + s.path, reason: '未初始化' }); continue;
    }
    if (s.headSha !== s.recordedSha) {
      await execGit(['checkout', s.recordedSha], { cwd: s.fullPath });
      acc.push(prefix + s.path);
    }
    await lockNested(s.fullPath, `${prefix}${s.path}/`, acc, skip, autoInit);
  }
}

/** version-recursive：逐层检出（dev 已在①检出 layerTargets[0]；回滚点在任何检出前捕获） */
async function checkoutRecursiveLayers(
  rp: RepoBatchPlan,
  onProgress: (s: string) => void,
  autoInit?: boolean
): Promise<SubOpResult> {
  const rollbackPoint = await capturePoint(rp.repoPath);
  const synced: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  // 从第一层开始逐层检出：每层目标 SHA 在执行时解析（branch 类各仓库解析到各自尖端）
  for (const lt of rp.layerTargets ?? []) {
    const sub = await findSubByPath(rp.repoPath, lt.path, autoInit);
    if (!sub || !sub.initialized) { skipped.push({ path: lt.path, reason: '未初始化或不存在' }); continue; }
    const target = await resolveTarget(sub.fullPath, { ref: lt.target, targetKind: lt.targetKind });
    onProgress(`checkout ${lt.path} → ${lt.target}`);
    await execGit(['checkout', target], { cwd: sub.fullPath });
    synced.push(lt.path);
  }
  return { success: true, syncedPaths: synced, skipped, rollbackPoint };
}

/**
 * #8 的锁定补步：选中层链之下（最深处已检出层的子树）递归锁定到
 * 该层检出提交记录的 gitlink（矩阵 #8 "更深层按最深处提交记录锁定"）。
 * 最深处 = layerTargets 最后一条路径；无嵌套链时为无操作。
 */
async function lockBelowDeepestLayer(
  rp: RepoBatchPlan,
  prev: SubOpResult,
  autoInit?: boolean
): Promise<SubOpResult> {
  const synced = [...prev.syncedPaths];
  const skipped = [...prev.skipped];
  const deepest = rp.layerTargets?.[rp.layerTargets.length - 1];
  if (!deepest) return { ...prev, syncedPaths: synced, skipped };
  const deepestSub = await findSubByPath(rp.repoPath, deepest.path, autoInit);
  if (!deepestSub?.initialized || !deepestSub.fullPath) {
    return { ...prev, syncedPaths: synced, skipped };
  }
  // 最深处检出提交的下层按其记录的 gitlink 检出（与 lockNested 一致的语义）
  await lockNested(deepestSub.fullPath, `${deepest.path}/`, synced, skipped, autoInit);
  return { ...prev, syncedPaths: synced, skipped };
}

async function findSub(repoPath: string, path: string, autoInit?: boolean): Promise<SubmoduleState> {
  let subs = await scanSubmodules(repoPath);
  let sub = subs.find((s) => s.path === path);
  // autoInit：目标子模块未初始化时先初始化再取（自动现场保障）
  if (sub && (!sub.initialized || !sub.headSha) && autoInit) {
    await initSubmodules(repoPath, [path]);
    subs = await scanSubmodules(repoPath);
    sub = subs.find((s) => s.path === path);
  }
  if (!sub) throw new Error(`submodule ${path} not found in ${repoPath}`);
  return sub;
}

async function findSubByPath(repoPath: string, path: string, autoInit?: boolean): Promise<SubmoduleState | undefined> {
  // path 可能是多级（softplan/lib）：逐级向下扫
  const parts = path.split('/');
  let current = repoPath;
  let found: SubmoduleState | undefined;
  for (const part of parts) {
    let subs = await scanSubmodules(current);
    found = subs.find((s) => s.path === part);
    // autoInit：中间层或目标层未初始化时先初始化再继续（自动现场保障）
    if (found && (!found.initialized || !found.headSha) && autoInit) {
      await initSubmodules(current, [part]);
      subs = await scanSubmodules(current);
      found = subs.find((s) => s.path === part);
    }
    if (!found || !found.initialized) return undefined;
    current = found.fullPath;
  }
  return found;
}

/** 解析目标：tag/sha 固定解析；branch 解析到该仓库分支尖端 */
async function resolveTarget(
  subFullPath: string,
  spec: { ref: string; targetKind: 'tag' | 'branch' | 'sha' }
): Promise<string> {
  if (spec.targetKind === 'branch') {
    const r = await execGit(['rev-parse', `refs/heads/${spec.ref}`], {
      cwd: subFullPath, allowNonZero: true,
    });
    if (r.exitCode === 0) return r.stdout.trim();
    // 无本地分支时用远程
    return (await execGit(['rev-parse', `refs/remotes/origin/${spec.ref}`], { cwd: subFullPath })).stdout.trim();
  }
  // tag/sha：直接用 ref 名（git checkout 接受标签名或 SHA）
  return spec.ref;
}

/** 单仓库执行前回滚点捕获：父 ref + 全部已初始化子模块（含嵌套）当前 SHA */
async function capturePoint(repoPath: string): Promise<RollbackPoint> {
  const headName = await execGit(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: repoPath, allowNonZero: true });
  const headSha = (await execGit(['rev-parse', 'HEAD'], { cwd: repoPath })).stdout.trim();
  const submodules: { path: string; fullPath: string; sha: string }[] = [];
  await walk(repoPath, '');
  return { repoPath, headName: headName.exitCode === 0 ? headName.stdout.trim() : undefined, headSha, submodules };
  async function walk(parent: string, prefix: string): Promise<void> {
    const subs = await scanSubmodules(parent);
    for (const s of subs) {
      if (!s.initialized || !s.headSha) continue;
      submodules.push({ path: prefix + s.path, fullPath: s.fullPath, sha: s.headSha });
      await walk(s.fullPath, `${prefix}${s.path}/`);
    }
  }
}

/**
 * dev 更新与子模块操作在同一仓库执行，回滚点以先捕获的 dev 为准
 *（dev 的回滚点捕获于任何变更之前；子模块路径的捕获若晚于 dev 检出，
 * 会把检出后的状态当作基线，故统一保留 dev 的回滚点）。
 */
function mergeRollbackPoints(
  dev: OperationResult,
  sub: OperationResult | SubOpResult
): RollbackPoint {
  return dev.rollbackPoint;
}
