// src/git/uncommitted.ts
import { execGit } from './exec.js';
import { scanSubmodules } from './submoduleScanner.js';

export interface ChangeEntry {
  kind: 'file' | 'gitlink';
  path: string;
  /** file: staged/unstaged/untracked；gitlink 恒为 'unstaged'（指针未提交） */
  state: 'staged' | 'unstaged' | 'untracked';
  renameFrom?: string;
  /** gitlink 行专用：HEAD 记录的 SHA / 工作区实际检出 SHA */
  fromSha?: string;
  toSha?: string;
}

/**
 * 仓库（父或子模块均可）的未提交变更：文件行 + gitlink 行。
 * 文件行来自 porcelain-z（一个路径可同时产出 staged 与 unstaged 两条，
 * 与 SCM 面板分组语义一致）；子模块目录的文件行由 gitlink 行表达（不重复）。
 */
export async function getUncommittedChanges(repoPath: string): Promise<ChangeEntry[]> {
  const result: ChangeEntry[] = [];

  // 文件行（排除子模块目录——gitlink 单独呈现）
  const out = await execGit(['status', '--porcelain=v1', '-z'], { cwd: repoPath });
  const parts = out.stdout.split('\0').filter((p) => p.length > 0);
  // 先收集全部变更的 top 目录集合，避免逐行 ls-tree（同目录多文件重复查询）
  const tops = new Set<string>();
  const raws: { x: string; y: string; path: string; renameFrom?: string }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    let path = entry.slice(3);
    let renameFrom: string | undefined;
    if ((x === 'R' || x === 'C') && i + 1 < parts.length) {
      renameFrom = parts[i + 1];
      i++;
    }
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
    if (path.includes('/.git/') || path.endsWith('/.git')) continue;
    tops.add(path.split('/')[0]);
    raws.push({ x, y, path, renameFrom });
  }
  // 每个 top 目录一次 ls-tree（缓存到 Map），判断是否为 gitlink 目录
  const gitlinkDirs = new Map<string, boolean>();
  for (const top of tops) {
    gitlinkDirs.set(top, await isGitlinkDir(repoPath, top));
  }
  for (const r of raws) {
    if (gitlinkDirs.get(r.path.split('/')[0])) continue;
    if (r.x === '?' && r.y === '?') {
      result.push({ kind: 'file', path: r.path, state: 'untracked', renameFrom: r.renameFrom });
      continue;
    }
    if (r.x !== ' ' && r.x !== '?') {
      result.push({ kind: 'file', path: r.path, state: 'staged', renameFrom: r.renameFrom });
    }
    if (r.y !== ' ' && r.y !== '?') {
      result.push({ kind: 'file', path: r.path, state: 'unstaged', renameFrom: r.renameFrom });
    }
  }

  // gitlink 行：遍历子模块，检出 != 记录 时输出
  const subs = await scanSubmodules(repoPath);
  for (const s of subs) {
    if (!s.initialized) continue;
    if (s.headSha && s.headSha !== s.recordedSha) {
      result.push({
        kind: 'gitlink', path: s.path, state: 'unstaged',
        fromSha: s.recordedSha, toSha: s.headSha,
      });
    }
  }
  return result;
}

/** top 路径是否为 HEAD 中记录的 gitlink（子模块）目录 */
async function isGitlinkDir(repoPath: string, top: string): Promise<boolean> {
  const r = await execGit(['ls-tree', 'HEAD', '--', top], {
    cwd: repoPath, allowNonZero: true,
  });
  if (r.exitCode !== 0 || !r.stdout.trim()) return false;
  return r.stdout.trim().split(/\s+/)[0] === '160000';
}
