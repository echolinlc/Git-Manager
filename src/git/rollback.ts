// src/git/rollback.ts
import { execGit } from './exec.js';
import type { RollbackPoint } from './types.js';

export interface RollbackResult {
  repoPath: string;
  success: boolean;
  /** 恢复失败的子模块条目（§9.5：失败时提示人工介入） */
  failedSubs: { path: string; reason: string }[];
  error?: string;
}

/**
 * 指针级回滚（设计文档 §9.5 定稿）：
 * 恢复父仓库 ref + 各子模块检出 SHA；不含子模块内部未提交改动的恢复。
 * 分支场景下父仓库 checkout 回原分支并 reset --hard 回原 SHA（指针语义，
 * 调用方——编排层——负责在回滚前提示将丢弃父仓库工作区改动）。
 * 子模块脏时跳过该条目并记入 failedSubs，不阻断父仓库恢复。
 */
export async function rollbackToPoint(
  repoPath: string,
  point: RollbackPoint
): Promise<RollbackResult> {
  const failedSubs: { path: string; reason: string }[] = [];
  try {
    if (point.headName) {
      await execGit(['checkout', point.headName], { cwd: repoPath });
      const cur = (await execGit(['rev-parse', 'HEAD'], { cwd: repoPath })).stdout.trim();
      if (cur !== point.headSha) {
        await execGit(['reset', '--hard', point.headSha], { cwd: repoPath });
      }
    } else {
      await execGit(['checkout', point.headSha], { cwd: repoPath });
    }
  } catch (err) {
    return { repoPath, success: false, failedSubs, error: String(err) };
  }
  for (const sub of point.submodules) {
    try {
      const st = await execGit(['status', '--porcelain'], {
        cwd: sub.fullPath, allowNonZero: true,
      });
      if (st.exitCode !== 0) {
        failedSubs.push({ path: sub.path, reason: '目录不可用' });
        continue;
      }
      if (st.stdout.trim()) {
        failedSubs.push({ path: sub.path, reason: '子模块有未提交改动，已跳过（人工处理）' });
        continue;
      }
      await execGit(['checkout', sub.sha], { cwd: sub.fullPath });
    } catch (err) {
      failedSubs.push({ path: sub.path, reason: String(err) });
    }
  }
  return { repoPath, success: true, failedSubs };
}
