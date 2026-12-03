// src/git/versionResolver.ts
import { execGit } from './exec.js';
import { buildRefIndex, pickBestTag, type RefIndex } from './refIndex.js';
import type { VersionInfo } from './types.js';

/** 解析深度：默认到 L4（branch --contains）；fillVersions 采集期用 3 砍掉 L4 */
export interface ResolveVersionOptions {
  /** 最深解析级别（3=最多到 describe；4=含 branch --contains）。默认 4 */
  maxLevel?: 3 | 4;
}

/**
 * 会话级解析缓存：(repoPath, sha, maxLevel) → VersionInfo。
 * 同一 SHA 在确认框/详情/多次刷新中重复解析极其常见（五级解析含
 * describe/branch --contains 多次 git 调用）；缓存按会话生命周期，
 * refreshAll 后通过 resetVersionCache 失效（ref 状态可能已变化）。
 */
const versionCache = new Map<string, VersionInfo>();

/** 清空解析缓存（快照重建后调用；测试隔离用） */
export function resetVersionCache(): void {
  versionCache.clear();
}

function cacheKey(repoPath: string, sha: string, maxLevel: number): string {
  return `${repoPath.replace(/\\/g, '/').toLowerCase()}\u0000${sha}\u0000${maxLevel}`;
}

/**
 * 五级解析（设计文档 §7.1）：
 * L1 标签指向 → L2 分支尖端 → L3 最近标签+距离 → L4 包含分支 → L5 裸短 SHA
 */
export async function resolveVersion(
  repoPath: string,
  sha: string,
  prebuilt?: RefIndex,
  options?: ResolveVersionOptions,
): Promise<VersionInfo> {
  const maxLevel = options?.maxLevel ?? 4;
  const key = cacheKey(repoPath, sha, maxLevel);
  const cached = versionCache.get(key);
  if (cached) return cached;
  const result = await resolveVersionUncached(repoPath, sha, prebuilt, maxLevel);
  versionCache.set(key, result);
  return result;
}

async function resolveVersionUncached(
  repoPath: string,
  sha: string,
  prebuilt: RefIndex | undefined,
  maxLevel: number,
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
        display: `${nearestTag}+${distance} (${shortSha})`,
      };
    }
  }

  if (maxLevel < 4) {
    // 采集期降级：L4 branch --contains 是最贵的解析（逐 ref 可达性计算），
    // 直接落到裸短 SHA 展示（标签/分支尖端主导真实使用场景）
    return { ...base, kind: 'raw', display: shortSha };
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
