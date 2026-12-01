// src/git/updater.ts
import { execGit } from './exec.js';
import { scanSubmodules } from './submoduleScanner.js';
import type { OperationResult, RollbackPoint, RollbackSub } from './types.js';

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
  onProgress?: (message: string) => void;
}

/**
 * 子模块更新到远程跟踪分支尖端（§8.2 ②/③）。
 * 跟踪分支：.gitmodules 的 submodule.<path>.branch；未配置则 origin/HEAD。
 * 网络失败保留原状态（§11）：任何 fetch 失败即中止且不改动检出。
 */
export async function updateSubmodulesLatest(
  repoPath: string, opts: UpdateSubOptions
): Promise<OperationResult> {
  const rollbackPoint = await emptyPoint(repoPath);
  const synced: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  try {
    await updateLevel(repoPath, '', opts, synced, skipped);
    return { repoPath, success: true, syncedPaths: synced, skipped, rollbackPoint };
  } catch (err) {
    return { repoPath, success: false, syncedPaths: synced, skipped, error: String(err), rollbackPoint };
  }
}

async function updateLevel(
  parent: string, prefix: string, opts: UpdateSubOptions,
  synced: string[], skipped: { path: string; reason: string }[]
): Promise<void> {
  const subs = await scanSubmodules(parent);
  for (const sub of subs) {
    if (!sub.initialized || !sub.headSha) {
      skipped.push({ path: prefix + sub.path, reason: '未初始化' });
      continue;
    }
    opts.onProgress?.(`update ${prefix}${sub.path}`);
    await execGit(['fetch', 'origin'], { cwd: sub.fullPath });
    // 跟踪分支：.gitmodules 中 submodule.<path>.branch（用子模块路径匹配 key）
    const cfg = await execGit(
      ['config', '--file', '.gitmodules', '--get-regexp', `^submodule\\.${sub.path.replace(/\./g, '\\.')}\\.branch$`],
      { cwd: parent, allowNonZero: true }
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
        continue;
      }
      target = sym.stdout.trim();
    }
    await execGit(['checkout', target], { cwd: sub.fullPath });
    synced.push(prefix + sub.path);
    if (opts.recursive) {
      await updateLevel(sub.fullPath, `${prefix}${sub.path}/`, opts, synced, skipped);
    } else if (opts.lockNested) {
      await lockNestedLevel(sub.fullPath, `${prefix}${sub.path}/`, synced, skipped);
    }
  }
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
