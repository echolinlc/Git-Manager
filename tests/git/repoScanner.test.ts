// tests/git/repoScanner.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { writeFileSync } from 'fs';
import {
  tempDir, initRepo, commitFile, createTag, git, addSubmodule,
} from '../helpers/repos.js';
import { scanRepo, getHeadState, listTags, isDirty } from '../../src/git/repoScanner.js';

describe('repoScanner', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'deva');
    commitFile(repo, 'src/a.txt', 'a\n', 'add a');
    createTag(repo, 'v1.0.0');
    commitFile(repo, 'src/b.txt', 'b\n', 'add b');
    git(repo, 'branch', 'feature/x');
    git(repo, 'branch', 'release/v2');
  });

  it('分支 HEAD 识别', async () => {
    const head = await getHeadState(repo);
    expect(head.kind).toBe('branch');
    expect(head.name).toBe('main');
  });

  it('detached HEAD 识别', async () => {
    const sha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '--detach', sha.trim());
    const head = await getHeadState(repo);
    expect(head.kind).toBe('detached');
    git(repo, 'checkout', 'main'); // 恢复（detached 后 `-` 不稳定，显式回 main）
  });

  it('标签指向 HEAD 时识别为 tag 状态', async () => {
    createTag(repo, 'v-head');
    git(repo, 'checkout', 'v-head');
    const head = await getHeadState(repo);
    expect(head.kind).toBe('tag');
    expect(head.name).toBe('v-head');
    git(repo, 'checkout', 'main');
  });

  it('标签列表解引用注释标签到 commit', async () => {
    git(repo, 'commit', '--allow-empty', '-m', 'empty');
    git(repo, 'tag', '-a', 'v2.0.0', '-m', 'annotated');
    const tags = await listTags(repo);
    const ann = tags.find((t) => t.name === 'v2.0.0')!;
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    expect(ann.commit).toBe(head);
  });

  it('脏状态检测', async () => {
    expect(await isDirty(repo)).toBe(false);
    commitFile(repo, 'dirty.txt', 'x\n', 'dirty');
    // commitFile 提交后工作区是干净的，需真实修改已跟踪文件才产生脏状态
    writeFileSync(join(repo, 'dirty.txt'), 'x\nmodified\n');
    expect(await isDirty(repo)).toBe(true);
    git(repo, 'rm', '-f', 'dirty.txt');
    git(repo, 'commit', '-m', 'clean');
  });

  it('scanRepo 聚合快照', { timeout: 30000 }, async () => {
    const snap = await scanRepo(repo);
    expect(snap.valid).toBe(true);
    expect(snap.name).toBe('deva');
    expect(snap.branches.some((b) => b.name === 'feature/x')).toBe(true);
    expect(snap.branches.some((b) => b.name === 'v-head')).toBe(false); // 分支列表不含标签
    expect(snap.tags.some((t) => t.name === 'v1.0.0')).toBe(true);
    expect(snap.dirty).toBe(false);
    expect(snap.driftedCount).toBe(0);
  });

  it('无效路径快照 valid=false', async () => {
    const snap = await scanRepo(join(root, 'not-exist'));
    expect(snap.valid).toBe(false);
    expect(snap.error).toBeTruthy();
  });

  it('含子模块的仓库：漂移计数', { timeout: 20000 }, async () => {
    const root2 = tempDir();
    const r2 = initRepo(root2, 'devb');
    addSubmodule(root2, r2, 'softplan', 3);
    // 子模块内部推进 2 个提交但不推进父仓库指针 → 漂移
    const subDir = join(r2, 'softplan');
    commitFile(subDir, 'new1.txt', '1\n', 'n1');
    commitFile(subDir, 'new2.txt', '2\n', 'n2');
    const snap = await scanRepo(r2);
    expect(snap.submodules).toHaveLength(1);
    expect(snap.submodules[0].dirty).toBe(false);
    expect(snap.submodules[0].headSha).not.toBe(snap.submodules[0].recordedSha);
    expect(snap.driftedCount).toBe(1);
  });

  it('浅克隆：标签列表为空但不报错（降级基础）', { timeout: 60000 }, async () => {
    const root3 = tempDir();
    const src = initRepo(root3, 'shallow-src');
    commitFile(src, 'a.txt', 'a\n', 'a');
    createTag(src, 'v1.0.0');
    commitFile(src, 'b.txt', 'b\n', 'b');
    const dest = join(root3, 'shallow-clone');
    // file:// 协议使 --depth 真正生效（本地路径克隆会忽略 --depth 并带来全部标签）
    git(root3, 'clone', '--depth', '1', `file:///${src.replace(/\\/g, '/')}`, dest);
    const snap = await scanRepo(dest);
    expect(snap.valid).toBe(true);
    expect(snap.tags).toHaveLength(0); // 浅克隆无标签 → 版本解析自然降级到 L2/L4/L5
    expect(snap.branches.length).toBeGreaterThan(0);
  });
});
