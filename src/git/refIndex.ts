// src/git/refIndex.ts
import { execGit } from './exec.js';

export interface RefIndex {
  /** commit SHA → 指向它的全部标签名 */
  tagsByCommit: Map<string, string[]>;
  /** commit SHA → 指向它的分支名，本地分支在前 */
  branchesByCommit: Map<string, string[]>;
}

/** 比较两个语义化版本号字符串（如 "v1.10.0" vs "v1.9.0"） */
function compareSemver(a: string, b: string): number {
  const numA = a.match(/\d+/g)?.map(Number) ?? [];
  const numB = b.match(/\d+/g)?.map(Number) ?? [];
  for (let i = 0; i < Math.max(numA.length, numB.length); i++) {
    const x = numA[i] ?? 0;
    const y = numB[i] ?? 0;
    if (x !== y) return x - y;
  }
  return a.localeCompare(b);
}

/** 多标签取最高：语义化版本优先且取数字最高，非语义化按字典序靠后 */
export function pickBestTag(tags: string[]): string {
  const isSemver = (t: string) => /v?\d+(\.\d+)+/.test(t);
  const sorted = [...tags].sort((a, b) => {
    const sa = isSemver(a) ? 1 : 0;
    const sb = isSemver(b) ? 1 : 0;
    if (sa !== sb) return sb - sa; // 语义化在前
    return compareSemver(b, a); // 降序（数字感知，release-10 > release-2）
  });
  return sorted[0] ?? tags[0];
}

/** 构建仓库 ref 索引（注释标签已解引用；远程分支归一为 origin/xxx） */
export async function buildRefIndex(repoPath: string): Promise<RefIndex> {
  const tagsByCommit = new Map<string, string[]>();
  const tagsOut = await execGit([
    'for-each-ref', 'refs/tags',
    '--format=%(objectname)%00%(*objectname)%00%(refname:short)',
  ], { cwd: repoPath });
  for (const line of tagsOut.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [objectname, deref, name] = line.split('\x00');
    const commit = deref || objectname;
    const list = tagsByCommit.get(commit) ?? [];
    list.push(name);
    tagsByCommit.set(commit, list);
  }

  const branchesByCommit = new Map<string, string[]>();
  const brOut = await execGit([
    'for-each-ref', 'refs/heads', 'refs/remotes',
    '--format=%(objectname)%00%(refname)',
  ], { cwd: repoPath });
  for (const line of brOut.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [sha, refname] = line.split('\x00');
    if (refname.endsWith('/HEAD')) continue;
    const name = refname.startsWith('refs/heads/')
      ? refname.slice('refs/heads/'.length)
      : refname.replace('refs/remotes/', '');
    const list = branchesByCommit.get(sha) ?? [];
    if (refname.startsWith('refs/heads/')) list.unshift(name);
    else list.push(name);
    branchesByCommit.set(sha, list);
  }
  return { tagsByCommit, branchesByCommit };
}
