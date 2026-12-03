// src/git/pointerHistory.ts
import { join } from 'path';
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
 * 嵌套子模块路径解析：submodulePath 可能含父级前缀（如 'b/lib'），
 * 但 lib 的 gitlink 记录在仓库 b 的提交里（父仓库树中 b 是 gitlink，
 * `git log -- b/lib` 在父仓库内恒为空）。逐段探测 gitlink 边界，
 * 把工作目录下潜到最内层包含该路径的 git 仓库，返回实际查询目录与剩余相对路径。
 * 一级子模块（无前缀）不探测，直接在原仓库查询（原行为不变）。
 */
async function resolveQueryRepo(
  repoPath: string,
  submodulePath: string,
): Promise<{ cwd: string; path: string }> {
  const segments = submodulePath.split('/').filter(Boolean);
  let cwd = repoPath;
  let pos = 0;
  // 剩余多于一段时逐段下潜：segments[pos] 在当前仓库内是 gitlink 才进入
  while (pos < segments.length - 1) {
    const probe = await execGit(['ls-tree', 'HEAD', '--', segments[pos]], {
      cwd, allowNonZero: true,
    });
    const mode = probe.exitCode === 0
      ? probe.stdout.trim().split(/\s+/)[0]
      : '';
    if (mode !== '160000') break; // 非 gitlink（普通目录/文件）→ 在当前目录按全路径查询
    cwd = join(cwd, segments[pos]);
    pos++;
  }
  return { cwd, path: segments.slice(pos).join('/') };
}

/**
 * 子模块指针历史（设计文档 §6.3）：按时间倒序，
 * 每条为一次指针变化：引入提交 + 旧 SHA → 新 SHA。
 * 嵌套子模块（路径含父级前缀）自动下潜到记录该 gitlink 的内层仓库查询。
 */
export async function getPointerHistory(
  repoPath: string,
  submodulePath: string,
  limit: number
): Promise<PointerChange[]> {
  const { cwd, path } = await resolveQueryRepo(repoPath, submodulePath);
  const log = await execGit([
    'log', '--first-parent', '--format=%H%x00%h%x00%s%x00%an%x00%aI%x00%P',
    '-n', String(limit), '--', path,
  ], { cwd, allowNonZero: true });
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
    const toSha = await gitlinkAt(cwd, c.sha, path);
    if (!toSha) continue; // 该提交删除了此路径或不涉及
    // fromSha 取 first-parent 记录的 gitlink：对 merge 提交正确（日志相邻条目
    // 可能来自另一条分支线）；无父提交（根提交）才是真正的"首次引入"
    const fromSha = c.parents.length > 0
      ? await gitlinkAt(cwd, c.parents[0], path)
      : '';
    if (fromSha === toSha) continue; // 触及但指针未变
    changes.push({ commit: c, path: submodulePath, fromSha, toSha });
  }
  return changes;
}
