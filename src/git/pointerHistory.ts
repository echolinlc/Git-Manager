// src/git/pointerHistory.ts
import { execGit } from './exec.js';
import type { CommitInfo, PointerChange } from './types.js';

/** gitlink 在某提交中记录的 SHA；该提交无此路径时返回 '' */
async function gitlinkAt(repoPath: string, commit: string, path: string): Promise<string> {
  const out = await execGit(['ls-tree', commit, '--', path], {
    cwd: repoPath, allowNonZero: true,
  });
  if (out.exitCode !== 0 || !out.stdout.trim()) return '';
  const mode = out.stdout.trim().split(/\s+/)[0];
  if (mode !== '160000') return ''; // 不是 gitlink（普通文件/目录）
  return out.stdout.trim().split(/\s+/)[2];
}

/**
 * 子模块指针历史（设计文档 §6.3）：按时间倒序，
 * 每条为一次指针变化：引入提交 + 旧 SHA → 新 SHA。
 */
export async function getPointerHistory(
  repoPath: string,
  submodulePath: string,
  limit: number
): Promise<PointerChange[]> {
  const log = await execGit([
    'log', '--first-parent', '--format=%H%x00%h%x00%s%x00%an%x00%aI%x00%P',
    '-n', String(limit), '--', submodulePath,
  ], { cwd: repoPath, allowNonZero: true });
  if (log.exitCode !== 0) return [];

  const commits: (CommitInfo & { parents: string[] })[] = [];
  for (const line of log.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [sha, shortSha, subject, author, date, parents] = line.split('\x00');
    commits.push({
      sha, shortSha, subject, author, date,
      parents: parents ? parents.trim().split(' ').filter(Boolean) : [],
    });
  }

  const changes: PointerChange[] = [];
  for (const c of commits) {
    const toSha = await gitlinkAt(repoPath, c.sha, submodulePath);
    if (!toSha) continue; // 该提交删除了此路径或不涉及
    // fromSha 取 first-parent 记录的 gitlink：对 merge 提交正确（日志相邻条目
    // 可能来自另一条分支线）；无父提交（根提交）才是真正的"首次引入"
    const fromSha = c.parents.length > 0
      ? await gitlinkAt(repoPath, c.parents[0], submodulePath)
      : '';
    if (fromSha === toSha) continue; // 触及但指针未变
    changes.push({ commit: c, path: submodulePath, fromSha, toSha });
  }
  return changes;
}
