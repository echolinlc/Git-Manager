// tests/git/uncommitted.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { writeFileSync, unlinkSync } from 'fs';
import { tempDir, initRepo, addSubmodule, commitFile, createTag, git } from '../helpers/repos.js';
import { getUncommittedChanges } from '../../src/git/uncommitted.js';
import type { ChangeEntry } from '../../src/git/uncommitted.js';

describe('getUncommittedChanges（真实仓库）', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'uc-deva');
    addSubmodule(root, repo, 'softplan', 3);
    createTag(join(root, 'softplan-src'), 'v1.0.0');
    // 子模块内推进但不提交指针 → gitlink 行
    commitFile(join(root, 'softplan-src'), 'n.txt', 'n\n', 'advance');
    git(join(repo, 'softplan'), 'fetch', 'origin');
    git(join(repo, 'softplan'), 'checkout', git(join(root, 'softplan-src'), 'rev-parse', 'HEAD').trim());
    // 普通文件修改
    writeFileSync(join(repo, 'README.md'), '# uc-deva modified\n');
    // 新增未跟踪文件
    writeFileSync(join(repo, 'new.txt'), 'new\n');
  });

  it('返回文件行与 gitlink 行', { timeout: 60000 }, async () => {
    const changes = await getUncommittedChanges(repo);
    const fileChanges = changes.filter((c) => c.kind === 'file');
    const gitlinks = changes.filter((c) => c.kind === 'gitlink');
    expect(fileChanges.some((c) => c.path === 'README.md' && c.state === 'unstaged')).toBe(true);
    expect(fileChanges.some((c) => c.path === 'new.txt' && c.state === 'untracked')).toBe(true);
    const gl = gitlinks.find((c) => c.path === 'softplan')!;
    expect(gl).toBeTruthy();
    expect(gl.fromSha).toMatch(/^[0-9a-f]{40}$/);   // HEAD 中记录
    expect(gl.toSha).toMatch(/^[0-9a-f]{40}$/);     // 工作区实际检出
    expect(gl.fromSha).not.toBe(gl.toSha);
    const asEntry: ChangeEntry = gl;
    expect(asEntry.kind).toBe('gitlink');
  });

  it('干净仓库返回空', { timeout: 60000 }, async () => {
    const repo2 = initRepo(root, 'uc-clean');
    expect(await getUncommittedChanges(repo2)).toHaveLength(0);
  });

  it('指针一致时无 gitlink 行', { timeout: 60000 }, async () => {
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'bump pointer');
    const changes = await getUncommittedChanges(repo);
    expect(changes.some((c) => c.kind === 'gitlink')).toBe(false);
    unlinkSync(join(repo, 'new.txt'));
  });
});
