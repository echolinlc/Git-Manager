// src/git/updater.ts
import { execGit } from './exec.js';
import { scanSubmodules } from './submoduleScanner.js';
import { initSubmodules } from './submoduleInit.js';
import type { OperationResult, RollbackPoint, RollbackSub, SubmoduleState } from './types.js';

async function headSha(repoPath: string): Promise<string> {
  return (await execGit(['rev-parse', 'HEAD'], { cwd: repoPath })).stdout.trim();
}

async function headName(repoPath: string): Promise<string | undefined> {
  const r = await execGit(['symbolic-ref', '--short', '-q', 'HEAD'], {
    cwd: repoPath, allowNonZero: true,
  });
  return r.exitCode === 0 ? r.stdout.trim() : undefined;
}

async function captureSubs(parent: string, prefix: string, acc: RollbackSub[]): Promise<void> {
  const subs = await scanSubmodules(parent);
  for (const s of subs) {
    if (!s.initialized || !s.headSha) continue;
    acc.push({ path: prefix + s.path, fullPath: s.fullPath, sha: s.headSha });
    await captureSubs(s.fullPath, `${prefix}${s.path}/`, acc);
  }
}

async function emptyPoint(repoPath: string): Promise<RollbackPoint> {
  const point: RollbackPoint = {
    repoPath, headSha: await headSha(repoPath), headName: await headName(repoPath),
    submodules: [],
  };
  await captureSubs(repoPath, '', point.submodules);
  return point;
}

/** dev 更新到分支尖端：fetch + --ff-only pull（设计文档 §8 "更新包含 dev 本身"） */
export async function updateDevLatest(repoPath: string): Promise<OperationResult> {
  const rollbackPoint = await emptyPoint(repoPath);
  try {
    await execGit(['fetch', '--all'], { cwd: repoPath });
    await execGit(['pull', '--ff-only'], { cwd: repoPath });
    return { repoPath, success: true, syncedPaths: [], skipped: [], rollbackPoint };
  } catch (err) {
    return { repoPath, success: false, syncedPaths: [], skipped: [], error: String(err), rollbackPoint };
  }
}

interface UpdateSubOptions {
  recursive: boolean;
  /** 更新后把嵌套锁定到新检出的提交记录（"及锁定"，§8 矩阵 #2） */
  lockNested?: boolean;
  /** 未初始化子模块自动初始化后再更新（autoInitSubmodules 配置；默认 false 保持跳过） */
  autoInit?: boolean;
  onProgress?: (message: string) => void;
}

/**
 * 子模块更新到远程跟踪分支尖端（§8.2 ②/③）。
 * 跟踪分支：.gitmodules 的 submodule.<path>.branch；未配置则 origin/HEAD。
 * 网络失败保留原状态（§9.2/§11）：两阶段执行——第一阶段对所有子模块仅
 * fetch 并预解析目标 SHA，任何失败即中止且零检出；第二阶段才逐个检出。
 */
export async function updateSubmodulesLatest(
  repoPath: string, opts: UpdateSubOptions
): Promise<OperationResult> {
  const rollbackPoint = await emptyPoint(repoPath);
  const synced: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  try {
    // 阶段一：全部 fetch + 解析目标，不做任何检出
    const targets = await fetchLevel(repoPath, '', opts, skipped);
    // 阶段二：所有 fetch 成功后统一检出（预解析 SHA 不会失效，因阶段一未检出）
    for (const t of targets) {
      opts.onProgress?.(`checkout ${t.path}`);
      await execGit(['checkout', t.target], { cwd: t.fullPath });
      synced.push(t.path);
      if (!opts.recursive && opts.lockNested) {
        // "及锁定"：嵌套检出按各层实际检出结果逐层执行（矩阵 #2）
        await lockNestedLevel(t.fullPath, `${t.path}/`, synced, skipped);
      }
    }
    return { repoPath, success: true, syncedPaths: synced, skipped, rollbackPoint };
  } catch (err) {
    return { repoPath, success: false, syncedPaths: [], skipped, error: String(err), rollbackPoint };
  }
}

/** 阶段一的一条解析结果 */
interface FetchTarget {
  path: string;
  fullPath: string;
  target: string;
}

async function fetchLevel(
  parent: string, prefix: string, opts: UpdateSubOptions,
  skipped: { path: string; reason: string }[]
): Promise<FetchTarget[]> {
  const targets: FetchTarget[] = [];
  const subs = await scanSubmodules(parent);
  for (const sub of subs) {
    if (!sub.initialized || !sub.headSha) {
      // autoInit：初始化该子模块后重扫并纳入更新（自动现场保障）
      if (opts.autoInit) {
        const r = await initSubmodules(parent, [sub.path]);
        const failed = r.failed.find((f) => f.path === sub.path);
        if (failed) {
          skipped.push({ path: prefix + sub.path, reason: `自动初始化失败: ${failed.reason}` });
          continue;
        }
        const re = await scanSubmodules(parent);
        const now = re.find((s) => s.path === sub.path);
        if (!now?.initialized || !now.headSha) {
          skipped.push({ path: prefix + sub.path, reason: '自动初始化后仍未就绪' });
          continue;
        }
        targets.push(...await fetchOne(now, prefix, opts, skipped, parent));
        continue;
      }
      skipped.push({ path: prefix + sub.path, reason: '未初始化' });
      continue;
    }
    targets.push(...await fetchOne(sub, prefix, opts, skipped, parent));
  }
  return targets;
}

/** 单个已就绪子模块的 fetch + 目标解析（含递归下探） */
async function fetchOne(
  sub: SubmoduleState, prefix: string, opts: UpdateSubOptions,
  skipped: { path: string; reason: string }[],
  parent?: string
): Promise<FetchTarget[]> {
  const targets: FetchTarget[] = [];
  opts.onProgress?.(`fetch ${prefix}${sub.path}`);
  await execGit(['fetch', 'origin'], { cwd: sub.fullPath });
  // 跟踪分支：.gitmodules 中 submodule.<path>.branch（用子模块路径匹配 key）
  const cfg = await execGit(
    ['config', '--file', '.gitmodules', '--get-regexp', `^submodule\\.${sub.path.replace(/\./g, '\\.')}\\.branch$`],
    { cwd: parent ?? sub.fullPath, allowNonZero: true }
  );
  let target: string;
  if (cfg.exitCode === 0 && cfg.stdout.trim()) {
    const branch = cfg.stdout.trim().split(/\s+/).pop() ?? '';
    target = `origin/${branch}`;
  } else {
    const sym = await execGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
      cwd: sub.fullPath, allowNonZero: true,
    });
    if (sym.exitCode !== 0) {
      skipped.push({ path: prefix + sub.path, reason: '无跟踪分支且 origin/HEAD 未设置' });
      return targets;
    }
    target = sym.stdout.trim();
  }
  // 预解析目标为具体 SHA，检出动作推迟到阶段二
  target = (await execGit(['rev-parse', target], { cwd: sub.fullPath })).stdout.trim();
  targets.push({ path: prefix + sub.path, fullPath: sub.fullPath, target });
  if (opts.recursive) {
    targets.push(...await fetchLevel(sub.fullPath, `${prefix}${sub.path}/`, opts, skipped));
  }
  return targets;
}

/** "及锁定"：嵌套检出到当前 parent HEAD 记录的 gitlink（每层实际检出结果读取，§8.2 ③） */
async function lockNestedLevel(
  parent: string, prefix: string,
  synced: string[], skipped: { path: string; reason: string }[]
): Promise<void> {
  const subs = await scanSubmodules(parent);
  for (const sub of subs) {
    if (!sub.initialized || !sub.headSha) {
      skipped.push({ path: prefix + sub.path, reason: '未初始化' });
      continue;
    }
    if (sub.headSha !== sub.recordedSha) {
      await execGit(['checkout', sub.recordedSha], { cwd: sub.fullPath });
      synced.push(prefix + sub.path);
    }
    await lockNestedLevel(sub.fullPath, `${prefix}${sub.path}/`, synced, skipped);
  }
}

/** "更新到最新及锁定"（矩阵 #2：一层更新 + 嵌套锁定；递归版 recursive: true 由编排层组合） */
export function updateSubmodulesLatestAndLock(repoPath: string): Promise<OperationResult> {
  return updateSubmodulesLatest(repoPath, { recursive: false, lockNested: true });
}
