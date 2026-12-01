// tests/git/submoduleScanner.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import {
  tempDir, initRepo, addSubmodule, commitFile, git,
} from '../helpers/repos.js';
import { scanSubmodules, parseSubmoduleStatus } from '../../src/git/submoduleScanner.js';

describe('parseSubmoduleStatus（纯函数）', () => {
  it('解析正常/未初始化/漂移/冲突四种行', () => {
    const lines = [
      ' a1b2c3def0123456789012345678901234567890 softplan (v1.0)',
      '-b1c2d3def0123456789012345678901234567890 missing',
      '+c1d2e3fef0123456789012345678901234567890 drifted (v1.1)',
      'Ud1e2f3fff0123456789012345678901234567890 conflicted',
    ].join('\n');
    const parsed = parseSubmoduleStatus(lines);
    expect(parsed).toHaveLength(4);
    expect(parsed[0]).toMatchObject({ sha: 'a1b2c3def0123456789012345678901234567890', path: 'softplan', marker: ' ' });
    expect(parsed[1]).toMatchObject({ marker: '-' });
    expect(parsed[2]).toMatchObject({ marker: '+' });
    expect(parsed[3]).toMatchObject({ marker: 'U' });
  });

  it('跳过畸形行（短 SHA / 空路径）', () => {
    const parsed = parseSubmoduleStatus([
      ' a1b2 short',
      ' garbage line',
      '',
    ].join('\n'));
    expect(parsed).toHaveLength(0);
  });
});

describe('scanSubmodules（真实仓库）', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'devc');
    // softplan（3 个提交），softplan 内嵌 lib（2 个提交）
    addSubmodule(root, repo, 'softplan', 3);
    const softDir = join(repo, 'softplan');
    addSubmodule(root, softDir, 'lib', 2);
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'nest lib into softplan');
    // 推进 lib 1 个提交 → 二级嵌套漂移（一级 softplan 未漂移）
    commitFile(join(softDir, 'lib'), 'x.txt', 'x\n', 'lib advance');
  });

  it('递归采集两级子模块', { timeout: 20000 }, async () => {
    const subs = await scanSubmodules(repo);
    expect(subs).toHaveLength(1);
    const soft = subs[0];
    expect(soft.path).toBe('softplan');
    expect(soft.initialized).toBe(true);
    expect(soft.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(soft.recordedSha).toMatch(/^[0-9a-f]{40}$/);
    expect(soft.nested).toHaveLength(1);
    const lib = soft.nested[0];
    expect(lib.path).toBe('lib');
    // lib 内部推进了 → 漂移：检出 SHA ≠ 父仓库（softplan）记录 SHA
    expect(lib.headSha).not.toBe(lib.recordedSha);
    // softplan 自身未漂移
    expect(soft.headSha).toBe(soft.recordedSha);
  });

  it('未初始化子模块：initialized=false，无 nested 采集', async () => {
    const cloneDir = join(root, 'clone-target');
    git(root, 'clone', repo, cloneDir);
    const subs = await scanSubmodules(cloneDir);
    expect(subs[0].initialized).toBe(false);
    expect(subs[0].recordedSha).toMatch(/^[0-9a-f]{40}$/);
    expect(subs[0].headSha).toBeUndefined();
    expect(subs[0].nested).toHaveLength(0);
  });
});
