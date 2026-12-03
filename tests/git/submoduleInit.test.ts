// tests/git/submoduleInit.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import {
  tempDir, initRepo, addSubmodule, commitFile, git,
} from '../helpers/repos.js';
import { initSubmodulesRecursive } from '../../src/git/submoduleInit.js';
import { scanSubmodules } from '../../src/git/submoduleScanner.js';

describe('initSubmodulesRecursive（自动现场保障）', () => {
  let root: string;
  let repo: string;
  let clone: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'devi');
    // softplan（3 提交）内嵌 lib（2 提交）
    addSubmodule(root, repo, 'softplan', 3);
    addSubmodule(root, join(repo, 'softplan'), 'lib', 2);
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'nest lib');
    // softplan 检出内的"nest lib"提交要推回其源仓库（克隆的子模块 origin
    // 指向 softplan-src，未推送的提交在子模块侧不可达）；
    // 源仓库 main 被检出占用，推到独立分支 refs/heads/lib-lock
    git(join(repo, 'softplan'), 'push', 'origin', 'HEAD:refs/heads/lib-lock');
    // 克隆（不带 --recurse-submodules）：两级子模块全部未初始化
    clone = join(root, 'devi-clone');
    git(root, 'clone', repo, clone);
  }, 120000);

  it('未初始化两级子模块一次递归初始化并同步到锁定版本', { timeout: 120000 }, async () => {
    const before = await scanSubmodules(clone);
    expect(before[0].initialized).toBe(false);

    const r = await initSubmodulesRecursive(clone);
    expect(r.failed).toEqual([]);
    expect(r.done).toContain('softplan');

    // 两级全部初始化且检出 == 各自父仓库记录的 gitlink
    const after = await scanSubmodules(clone);
    const soft = after[0];
    expect(soft.initialized).toBe(true);
    expect(soft.headSha).toBe(soft.recordedSha);
    expect(soft.nested).toHaveLength(1);
    const lib = soft.nested[0];
    expect(lib.initialized).toBe(true);
    expect(lib.headSha).toBe(lib.recordedSha);
  });

  it('已初始化且漂移的子模块被拉回锁定版本', { timeout: 120000 }, async () => {
    // 推进 lib 1 个提交（克隆内直接推进 → 漂移）
    commitFile(join(clone, 'softplan', 'lib'), 'd.txt', 'd\n', 'drift');
    const drifted = await scanSubmodules(clone);
    const libBefore = drifted[0].nested[0];
    expect(libBefore.headSha).not.toBe(libBefore.recordedSha);

    const r = await initSubmodulesRecursive(clone);
    expect(r.failed).toEqual([]);
    // 无新初始化，但漂移被拉回（done 记录拉回路径）
    expect(r.done).toContain('softplan/lib');

    const after = await scanSubmodules(clone);
    expect(after[0].nested[0].headSha).toBe(after[0].nested[0].recordedSha);
  });

  it('全部就绪时幂等：done/failed 均为空', { timeout: 60000 }, async () => {
    const r = await initSubmodulesRecursive(clone);
    expect(r.done).toEqual([]);
    expect(r.failed).toEqual([]);
  });
});
