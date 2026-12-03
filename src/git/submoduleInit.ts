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

/** 一级子模块绝对目录（fullPath = repoPath + path），collectSubmodulePaths 复用逻辑时保持一致 */
export function submoduleFullPath(repoPath: string, subPath: string): string {
  return join(repoPath, subPath);
}
