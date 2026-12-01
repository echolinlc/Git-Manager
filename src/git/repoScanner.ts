// src/git/repoScanner.ts
import { basename } from 'path';
import { execGit } from './exec.js';
import { scanSubmodules } from './submoduleScanner.js';
import type {
  HeadState, RefInfo, RepoSnapshot, SubmoduleState,
} from './types.js';

/** HEAD 状态：分支 / detached / 标签 / 空仓库 */
export async function getHeadState(repoPath: string): Promise<HeadState> {
  const headOut = await execGit(['rev-parse', '--verify', 'HEAD'], {
    cwd: repoPath, allowNonZero: true,
  });
  if (headOut.exitCode !== 0) {
    return { kind: 'empty', sha: '', shortSha: '' };
  }
  const sha = headOut.stdout.trim();
  const shortSha = sha.slice(0, 7);

  const branchOut = await execGit(['symbolic-ref', '--short', '-q', 'HEAD'], {
    cwd: repoPath, allowNonZero: true,
  });
  // 分支尖端或 detached 检出点恰好有标签指向时，优先展示标签名
  const tagOut = await execGit(['tag', '--points-at', 'HEAD'], { cwd: repoPath });
  const tags = tagOut.stdout.trim();
  if (tags) {
    return { kind: 'tag', name: tags.split('\n')[0].trim(), sha, shortSha };
  }
  if (branchOut.exitCode === 0) {
    const name = branchOut.stdout.trim();
    return { kind: 'branch', name, sha, shortSha };
  }
  return { kind: 'detached', sha, shortSha };
}

/** 本地+远程分支列表（不含标签）。远程分支名为 origin/xxx 形式 */
export async function listBranches(repoPath: string): Promise<RefInfo[]> {
  const out = await execGit([
    'for-each-ref', 'refs/heads', 'refs/remotes',
    '--format=%(refname)%00%(objectname)',
  ], { cwd: repoPath });
  const result: RefInfo[] = [];
  for (const line of out.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [refname, sha] = line.split('\x00');
    if (refname.endsWith('/HEAD')) continue; // origin/HEAD 符号引用跳过
    const isLocal = refname.startsWith('refs/heads/');
    const name = isLocal
      ? refname.slice('refs/heads/'.length)
      : refname.replace('refs/remotes/', '');
    result.push({
      name, commit: sha,
      type: isLocal ? 'local-branch' : 'remote-branch',
    });
  }
  return result;
}

/** 标签列表，注释标签解引用到 commit（设计文档 §7.1 归一化） */
export async function listTags(repoPath: string): Promise<RefInfo[]> {
  const out = await execGit([
    'for-each-ref', 'refs/tags',
    '--format=%(refname:short)%00%(objectname)%00%(*objectname)',
    '--sort=-creatordate',
  ], { cwd: repoPath });
  const result: RefInfo[] = [];
  for (const line of out.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [name, objectname, deref] = line.split('\x00');
    result.push({ name, commit: deref || objectname, type: 'tag' });
  }
  return result;
}

/** 父仓库工作区是否脏（含子模块指针变化） */
export async function isDirty(repoPath: string): Promise<boolean> {
  const out = await execGit(['status', '--porcelain'], { cwd: repoPath });
  return out.stdout.trim().length > 0;
}

/** 单仓库完整快照（子模块 version 字段由调用方按需填充，见阶段后续任务） */
export async function scanRepo(repoPath: string): Promise<RepoSnapshot> {
  const name = basename(repoPath);
  const base: RepoSnapshot = {
    path: repoPath, name, valid: false,
    head: { kind: 'empty', sha: '', shortSha: '' },
    branches: [], tags: [], dirty: false, submodules: [], driftedCount: 0,
  };
  try {
    const probe = await execGit(['rev-parse', '--is-inside-work-tree'], {
      cwd: repoPath, allowNonZero: true,
    });
    if (probe.exitCode !== 0 || probe.stdout.trim() !== 'true') {
      return { ...base, error: 'not a git repository' };
    }
  } catch (err) {
    return { ...base, error: String(err) };
  }

  const head = await getHeadState(repoPath);
  const [branches, tags, dirty, submodules] = await Promise.all([
    listBranches(repoPath), listTags(repoPath), isDirty(repoPath),
    scanSubmodules(repoPath),
  ]);
  const driftedCount = countDrifted(submodules);
  return {
    ...base, valid: true, head, branches, tags, dirty, submodules, driftedCount,
  };
}

function countDrifted(subs: SubmoduleState[]): number {
  return subs.reduce((n, s) => {
    const self = s.initialized && s.headSha !== s.recordedSha ? 1 : 0;
    return n + self + countDrifted(s.nested);
  }, 0);
}
