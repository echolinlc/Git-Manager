// tests/git/rollback.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { writeFileSync, unlinkSync } from 'fs';
import { tempDir, initRepo, addSubmodule, commitFile, createTag, git } from '../helpers/repos.js';
import { planSwitch, executeSwitch } from '../../src/git/switcher.js';
import { rollbackToPoint } from '../../src/git/rollback.js';

describe('rollbackToPoint', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'devj');
    addSubmodule(root, repo, 'softplan', 3);
    createTag(repo, 'v1');
    commitFile(join(root, 'softplan-src'), 'm.txt', 'm\n', 'advance');
    git(repo, 'add', 'softplan');
    commitFile(repo, 'k.txt', 'k\n', 'bump');
    createTag(repo, 'v2');
    git(repo, 'checkout', 'v1');
  });

  it('从 v2 回滚到回滚点：父仓库与子模块都恢复', { timeout: 30000 }, async () => {
    const plan = await planSwitch(repo, 'v2');
    const result = await executeSwitch(plan, { force: false });
    expect(result.success).toBe(true);

    const r = await rollbackToPoint(repo, result.rollbackPoint);
    expect(r.success).toBe(true);
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(git(repo, 'rev-parse', 'v1').trim());
    // 子模块回到 v1 时的锁定 SHA
    const softRecorded = git(repo, 'ls-tree', 'HEAD', 'softplan').split(/\s+/)[2];
    const softHead = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    expect(softHead).toBe(softRecorded);
  });

  it('子模块脏时回滚该条目失败但不影响父仓库恢复', { timeout: 30000 }, async () => {
    const plan = await planSwitch(repo, 'v2');
    const result = await executeSwitch(plan, { force: false });
    writeFileSync(join(repo, 'softplan', 'block.txt'), 'b\n');
    const r = await rollbackToPoint(repo, result.rollbackPoint);
    expect(r.success).toBe(true);
    expect(r.failedSubs.some((f) => f.path === 'softplan')).toBe(true);
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(git(repo, 'rev-parse', 'v1').trim());
    unlinkSync(join(repo, 'softplan', 'block.txt'));
  });
});
