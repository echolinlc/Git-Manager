// tests/git/committer.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { tempDir, initRepo, addSubmodule, commitFile, git } from '../helpers/repos.js';
import { writeFileSync } from 'fs';
import { commitPointerChanges } from '../../src/git/committer.js';

describe('commitPointerChanges', () => {
  let root: string;
  let repo: string;
  // repo2 用独立临时目录：addSubmodule 的源仓库名固定为 "<name>-src"，
  // 与 repo 共用 root 会撞名导致第二次 init 无变更可提交
  let root2: string;
  let repo2: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'devi');
    addSubmodule(root, repo, 'softplan', 3);
    // 子模块内推进但不提交指针 → 父仓库出现 gitlink 变更
    commitFile(join(repo, 'softplan'), 'x.txt', 'x\n', 'advance');
    // 干净仓库（无指针变更）
    root2 = tempDir();
    repo2 = initRepo(root2, 'devi2');
    addSubmodule(root2, repo2, 'softplan', 2);
  });

  it('无指针变更时报 nothing to commit', { timeout: 30000 }, async () => {
    const r = await commitPointerChanges(repo2, ['softplan'], 'msg');
    expect(r.success).toBe(false);
    expect(r.error).toContain('nothing to commit');
  });

  it('提交 gitlink 变更并返回新提交 SHA', { timeout: 30000 }, async () => {
    const r = await commitPointerChanges(repo, ['softplan'], 'chore: bump softplan');
    expect(r.success).toBe(true);
    expect(r.commitSha).toMatch(/^[0-9a-f]{40}$/);
    // gitlink 已入库：status 不再显示 softplan 变更
    const status = git(repo, 'status', '--porcelain');
    expect(status).not.toMatch(/softplan/);
  });

  it('提交范围限定到请求路径：无关暂存变更不被卷入', { timeout: 30000 }, async () => {
    // 子模块内推进 → 父仓库出现 gitlink 变更
    commitFile(join(repo, 'softplan'), 'y.txt', 'y\n', 'advance again');
    // 无关文件已暂存
    writeFileSync(join(repo, 'unrelated.txt'), 'unrelated\n');
    git(repo, 'add', 'unrelated.txt');
    const r = await commitPointerChanges(repo, ['softplan'], 'chore: bump softplan 2');
    expect(r.success).toBe(true);
    expect(r.commitSha).toMatch(/^[0-9a-f]{40}$/);
    // 无关文件仍处于已暂存状态（未被卷入指针提交）
    const status = git(repo, 'status', '--porcelain');
    expect(status).toMatch(/^A\s+unrelated\.txt/m);
    // 该提交的 diff 只含 softplan 路径
    const diff = git(repo, 'diff-tree', '--no-commit-id', '--name-only', '-r', r.commitSha!);
    expect(diff.trim().split('\n')).toEqual(['softplan']);
  });
});
