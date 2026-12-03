// src/git/submoduleInit.ts
import { join } from 'path';
import { execGit } from './exec.js';
import { scanSubmodules } from './submoduleScanner.js';

export interface InitSubmodulesResult {
  /** 本次（或此前已初始化视为无需处理时）成功初始化的相对路径 */
  done: string[];
  failed: { path: string; reason: string }[];
}

/**
 * 初始化未初始化的子模块（Feature 4）：对 repoPath 下（可选指定 paths，
 * 缺省为全部一级未初始化子模块）执行
 * `git -c protocol.file.allow=always submodule update --init [-- <paths>]`。
 * protocol.file.allow=always：本地路径子模块（file:// 协议克隆）在新版 git
 * 默认被拒绝，团队内网常用本地路径挂子模块，显式放开。
 * 已初始化的路径直接记入 done 不重复执行；目标不存在于 .gitmodules 时按失败记录。
 */
export async function initSubmodules(
  repoPath: string,
  paths?: string[],
): Promise<InitSubmodulesResult> {
  const done: string[] = [];
  const failed: { path: string; reason: string }[] = [];
  const subs = await scanSubmodules(repoPath);
  const known = new Set(subs.map((s) => s.path));
  const targets = paths?.length ? paths : subs.filter((s) => !s.initialized).map((s) => s.path);
  const toInit: string[] = [];
  for (const p of targets) {
    if (!known.has(p)) {
      failed.push({ path: p, reason: '不在 .gitmodules 中' });
      continue;
    }
    const st = subs.find((s) => s.path === p);
    if (st?.initialized) {
      done.push(p); // 已初始化视为就绪
      continue;
    }
    toInit.push(p);
  }
  if (toInit.length) {
    try {
      await execGit(
        ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--', ...toInit],
        { cwd: repoPath, timeoutMs: 600_000 },
      );
      done.push(...toInit);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      for (const p of toInit) failed.push({ path: p, reason });
    }
  }
  return { done, failed };
}

/** 初始化后确认目标子模块是否已就绪（HEAD 可解析）——供流程决定继续或跳过 */
export async function submoduleReady(subFullPath: string): Promise<boolean> {
  const r = await execGit(['rev-parse', 'HEAD'], { cwd: subFullPath, allowNonZero: true });
  return r.exitCode === 0;
}

/**
 * 递归初始化全部未初始化子模块并同步到父仓库锁定版本（自动现场保障）：
 * `git -c protocol.file.allow=always submodule update --init --recursive`
 * 一次覆盖所有层级（本地路径子模块需显式放开 protocol.file.allow）；
 * 随后递归校验各层检出与父仓库记录的 gitlink（recordedSha）一致，
 * 漂移的执行 checkout(recordedSha) 拉回锁定（失败记入 failed）。
 * done 仅收录本次新初始化的相对路径；已初始化但被拉回漂移的不计入。
 */
export async function initSubmodulesRecursive(repoPath: string): Promise<InitSubmodulesResult> {
  const done: string[] = [];
  const failed: { path: string; reason: string }[] = [];
  const before = await scanSubmodules(repoPath);
  const uninit = before.filter((s) => !s.initialized).map((s) => s.path);
  if (uninit.length) {
    let lastError = '';
    try {
      await execGit(
        ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--recursive'],
        { cwd: repoPath, timeoutMs: 600_000 },
      );
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    // 整体命令失败也可能部分成功：重扫确认实际初始化结果
    const after = await scanSubmodules(repoPath);
    const newly = after.filter((s) => s.initialized && uninit.includes(s.path)).map((s) => s.path);
    done.push(...newly);
    for (const p of uninit) {
      if (!newly.includes(p)) {
        failed.push({ path: p, reason: lastError || '初始化后仍未就绪' });
      }
    }
  }
  await syncToLock(repoPath, '', done, failed);
  return { done, failed };
}

/** 递归校验各层检出与父仓库记录一致，漂移的 checkout(recordedSha) 拉回 */
async function syncToLock(
  parent: string,
  prefix: string,
  done: string[],
  failed: { path: string; reason: string }[],
): Promise<void> {
  const subs = await scanSubmodules(parent);
  for (const s of subs) {
    if (!s.initialized || !s.headSha) continue; // 初始化失败的层级不作为漂移上报
    if (s.headSha !== s.recordedSha) {
      try {
        await execGit(['checkout', s.recordedSha], { cwd: s.fullPath });
        done.push(prefix + s.path);
      } catch (err) {
        failed.push({
          path: prefix + s.path,
          reason: err instanceof Error ? err.message : String(err),
        });
        continue; // 该层未拉回，下探无意义
      }
    }
    await syncToLock(s.fullPath, `${prefix}${s.path}/`, done, failed);
  }
}

/** 一级子模块绝对目录（fullPath = repoPath + path），collectSubmodulePaths 复用逻辑时保持一致 */
export function submoduleFullPath(repoPath: string, subPath: string): string {
  return join(repoPath, subPath);
}
