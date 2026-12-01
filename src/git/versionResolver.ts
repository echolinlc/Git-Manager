// src/git/versionResolver.ts
import { execGit } from './exec.js';
import { buildRefIndex, pickBestTag, type RefIndex } from './refIndex.js';
import type { VersionInfo } from './types.js';

/**
 * 五级解析（设计文档 §7.1）：
 * L1 标签指向 → L2 分支尖端 → L3 最近标签+距离 → L4 包含分支 → L5 裸短 SHA
 */
export async function resolveVersion(
  repoPath: string,
  sha: string,
  prebuilt?: RefIndex
): Promise<VersionInfo> {
  const shortSha = sha.slice(0, 7);
  const base = { sha, shortSha };
  const index = prebuilt ?? (await buildRefIndex(repoPath));

  // L1: 标签
  const tags = index.tagsByCommit.get(sha);
  if (tags?.length) {
    const best = pickBestTag(tags);
    return { ...base, kind: 'tag', tags, display: `${best} (${shortSha})` };
  }

  // L2: 分支尖端（本地优先）
  const branches = index.branchesByCommit.get(sha);
  if (branches?.length) {
    const tip = branches[0];
    return { ...base, kind: 'branch-tip', branchTip: tip, display: `${tip} (${shortSha})` };
  }

  // L3: 最近标签 + 距离（git describe 已将注释标签解引用到 commit）
  const desc = await execGit(['describe', '--tags', '--long', sha], {
    cwd: repoPath, allowNonZero: true,
  });
  if (desc.exitCode === 0) {
    const m = desc.stdout.trim().match(/^(.*)-(\d+)-g[0-9a-f]+$/);
    if (m && Number(m[2]) > 0) {
      const nearestTag = m[1];
      const distance = Number(m[2]);
      return {
        ...base, kind: 'tag-ancestor', nearestTag, distance,
        display: `${nearestTag} +${distance} (${shortSha})`,
      };
    }
  }

  // L4: 包含分支（本地优先）
  const cont = await execGit(['branch', '--contains', sha, '--format=%(refname:short)'], {
    cwd: repoPath, allowNonZero: true,
  });
  if (cont.exitCode === 0) {
    const names = cont.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (names.length) {
      return { ...base, kind: 'branch-descendant', containingBranch: names[0], display: `${names[0]} 之后 (${shortSha})` };
    }
  }

  // L5: 裸短 SHA
  return { ...base, kind: 'raw', display: shortSha };
}
