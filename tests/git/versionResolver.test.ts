// tests/git/versionResolver.test.ts
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { join } from 'path';
import {
  tempDir, initRepo, commitFile, createTag, git, addSubmodule,
} from '../helpers/repos.js';
import { buildRefIndex, pickBestTag } from '../../src/git/refIndex.js';
import { resolveVersion, resetVersionCache } from '../../src/git/versionResolver.js';

describe('pickBestTag（纯函数，设计文档 §7.1 多标签取最高语义化版本）', () => {
  it('语义化版本取最高', () => {
    expect(pickBestTag(['v1.2.0', 'v1.10.0', 'v1.9.0'])).toBe('v1.10.0');
  });
  it('非语义化版本排在语义化之后', () => {
    expect(pickBestTag(['release-2', 'v1.0.0'])).toBe('v1.0.0');
    expect(pickBestTag(['release-2', 'release-10'])).toBe('release-10');
  });
  it('单个标签直接返回', () => {
    expect(pickBestTag(['v0.1.0'])).toBe('v0.1.0');
  });
});

describe('resolveVersion（真实仓库，五级优先级）', () => {
  let root: string;
  let repo: string;
  let index: Awaited<ReturnType<typeof buildRefIndex>>;

  beforeEach(() => {
    resetVersionCache(); // 缓存跨用例隔离（repoPath 不同的用例本身不冲突，防御性清理）
  });

  beforeAll(async () => {
    root = tempDir();
    repo = initRepo(root, 'devd');
    commitFile(repo, 'a.txt', '1\n', 'c1');       // base
    createTag(repo, 'v1.0.0');                     // L1 测试锚点
    commitFile(repo, 'b.txt', '2\n', 'c2');        // tip of main（L2）
    git(repo, 'branch', 'side');
    // L3 锚点：v2.0.0 指向 c2，之后推进 3 个提交
    createTag(repo, 'v2.0.0');
    commitFile(repo, 'c.txt', '3\n', 'c3');
    commitFile(repo, 'd.txt', '4\n', 'c4');
    commitFile(repo, 'e.txt', '5\n', 'c5');
    // 再推进一个提交作为 main 尖端；c5 = v2.0.0 后第 3 个提交且非任何分支尖端（L3 锚点）
    commitFile(repo, 'f0.txt', '6\n', 'c6');
    index = await buildRefIndex(repo);
  });

  it('L1: SHA 恰为标签指向 → 标签名 + 短 SHA', async () => {
    const sha = git(repo, 'rev-parse', 'v1.0.0').trim();
    const v = await resolveVersion(repo, sha, index);
    expect(v.kind).toBe('tag');
    expect(v.display).toBe(`v1.0.0 (${sha.slice(0, 7)})`);
    expect(v.tags).toContain('v1.0.0');
  });

  it('L2: SHA 恰为本地分支尖端 → 分支名（本地优先于远程）', async () => {
    const sha = git(repo, 'rev-parse', 'main').trim();
    const v = await resolveVersion(repo, sha, index);
    expect(v.kind).toBe('branch-tip');
    expect(v.branchTip).toBe('main');
    expect(v.display).toBe(`main (${sha.slice(0, 7)})`);
  });

  it('L3: 标签祖先 → 最近标签 + 距离', async () => {
    const sha = git(repo, 'rev-parse', 'HEAD~1').trim(); // v2.0.0 之后 3 个提交，非分支尖端
    const v = await resolveVersion(repo, sha, index);
    expect(v.kind).toBe('tag-ancestor');
    expect(v.nearestTag).toBe('v2.0.0');
    expect(v.distance).toBe(3);
    expect(v.display).toBe(`v2.0.0+3 (${sha.slice(0, 7)})`);
  });

  it('L4: 仅能定位包含分支 → "某分支之后"', async () => {
    // ahead 为独立根的孤儿分支，含两个提交：HEAD 解析为 ahead 尖端，
    // 再往回一个提交不是尖端但 describe 无标签可达 → 只能靠 branch --contains 定位
    git(repo, 'checkout', '--orphan', 'ahead');
    git(repo, 'rm', '-rf', '.');
    commitFile(repo, 'root.txt', 'r\n', 'ahead-root');
    commitFile(repo, 'g.txt', '7\n', 'ahead-c1');
    const sha = git(repo, 'rev-parse', 'HEAD~1').trim(); // ahead 非尖端提交
    const idx = await buildRefIndex(repo);
    const v = await resolveVersion(repo, sha, idx);
    git(repo, 'checkout', 'main');
    expect(v.kind).toBe('branch-descendant');
    expect(v.containingBranch).toBe('ahead');
    expect(v.display).toBe(`ahead 之后 (${sha.slice(0, 7)})`);
  });

  it('L5: 无任何 ref 信息 → 裸短 SHA', async () => {
    // 孤儿提交：不在任何分支/标签可达范围内
    git(repo, 'checkout', '--orphan', 'tmp-orphan');
    commitFile(repo, 'orphan.txt', 'o\n', 'orphan c1');
    const sha = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'checkout', 'main');
    git(repo, 'branch', '-D', 'tmp-orphan');
    const v = await resolveVersion(repo, sha, index);
    expect(v.kind).toBe('raw');
    expect(v.display).toBe(sha.slice(0, 7));
  });

  it('子模块检出中间提交时解析为最近标签+距离', async () => {
    const root2 = tempDir();
    const r2 = initRepo(root2, 'deve');
    addSubmodule(root2, r2, 'softplan', 4); // softplan-src 有 4 个提交
    const src = join(root2, 'softplan-src');
    createTag(src, 'v1.8.2');
    commitFile(src, 'post1.txt', '1\n', 'p1');
    commitFile(src, 'post2.txt', '2\n', 'p2');
    const midSha = git(src, 'rev-parse', 'HEAD~1').trim();
    const sub = join(r2, 'softplan');
    git(sub, 'fetch', 'origin'); // 子模块克隆里还没有 post1/post2 提交
    git(sub, 'checkout', midSha);
    const v = await resolveVersion(sub, midSha);
    expect(v.kind).toBe('tag-ancestor');
    expect(v.nearestTag).toBe('v1.8.2');
    expect(v.distance).toBe(1);
  });

  it('多标签同 SHA：取最高语义化版本（真实仓库）', { timeout: 60000 }, async () => {
    const root2 = tempDir();
    const r2 = initRepo(root2, 'multi-tag');
    commitFile(r2, 'a.txt', '1\n', 'c1');
    git(r2, 'tag', 'v1.2.0');
    git(r2, 'tag', 'v1.10.0');
    git(r2, 'tag', 'v1.9.0');
    git(r2, 'tag', 'release-notes');
    const sha = git(r2, 'rev-parse', 'HEAD').trim();
    const v = await resolveVersion(r2, sha);
    expect(v.kind).toBe('tag');
    expect(v.display).toContain('v1.10.0'); // 数字感知取最高（v1.10.0 > v1.9.0 > v1.2.0）
    expect(v.tags).toHaveLength(4);
  });

  it('maxLevel=3：L4 解析降级为裸短 SHA（采集期性能档）', async () => {
    // ahead 孤儿分支上的非尖端提交：L1/L2/L3 均不命中，maxLevel=3 时不做 branch --contains
    const root2 = tempDir();
    const r2 = initRepo(root2, 'lvl3');
    commitFile(r2, 'a.txt', '1\n', 'c1');
    git(r2, 'checkout', '--orphan', 'orphan3');
    git(r2, 'rm', '-rf', '.');
    commitFile(r2, 'root.txt', 'r\n', 'o-root');
    commitFile(r2, 'x.txt', 'x\n', 'o-c1');
    const sha = git(r2, 'rev-parse', 'HEAD~1').trim(); // 非尖端，无标签可达
    git(r2, 'checkout', 'main');
    const v = await resolveVersion(r2, sha, undefined, { maxLevel: 3 });
    expect(v.kind).toBe('raw');
    expect(v.display).toBe(sha.slice(0, 7));
    // 对照：默认 maxLevel=4 能定位包含分支
    const v4 = await resolveVersion(r2, sha);
    expect(v4.kind).toBe('branch-descendant');
  });

  it('解析缓存：同参数重复调用命中缓存（结果相同），resetVersionCache 清空', async () => {
    const root2 = tempDir();
    const r2 = initRepo(root2, 'cache-test');
    commitFile(r2, 'a.txt', '1\n', 'c1');
    createTag(r2, 'v0.1.0');
    const sha = git(r2, 'rev-parse', 'HEAD').trim();
    const first = await resolveVersion(r2, sha);
    const second = await resolveVersion(r2, sha); // 应命中缓存
    expect(second.display).toBe(first.display);
    resetVersionCache();
    const third = await resolveVersion(r2, sha);
    expect(third.display).toBe(first.display);
  });
});
