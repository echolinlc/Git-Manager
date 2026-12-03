// tests/orchestrator/repoRegistry.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { mkdirSync } from 'fs';
import { tempDir, initRepo, addSubmodule } from '../helpers/repos.js';
import {
  loadRepoList, saveRepoList, scanDirForRepos, validateRepos,
  collectSubmodulePaths, normalizeRepoPath,
} from '../../src/orchestrator/repoRegistry.js';

describe('repoRegistry', () => {
  let root: string;
  let deva: string;
  let devb: string;
  let configPath: string;

  beforeAll(() => {
    root = tempDir();
    deva = initRepo(root, 'deva');
    devb = initRepo(root, 'devb');
    configPath = join(root, 'repos.json');
  });

  it('空配置返回空列表', () => {
    expect(loadRepoList(configPath)).toEqual([]);
  });

  it('保存后加载回列表', () => {
    saveRepoList(configPath, [deva, devb]);
    expect(loadRepoList(configPath)).toEqual([deva, devb]);
  });

  it('去重保存', () => {
    saveRepoList(configPath, [deva, deva, devb]);
    expect(loadRepoList(configPath)).toEqual([deva, devb]);
  });

  it('scanDirForRepos 发现直接子目录中的 git 仓库', async () => {
    const found = await scanDirForRepos(root);
    expect(found).toContain(deva);
    expect(found).toContain(devb);
  });

  it('scanDirForRepos 忽略非仓库目录且递归一层', async () => {
    mkdirSync(join(root, 'group'));
    const devc = initRepo(join(root, 'group'), 'devc');
    const found = await scanDirForRepos(root);
    expect(found).toContain(devc);
    // 深层不递归
    mkdirSync(join(root, 'group', 'deeper'));
    const devd = initRepo(join(root, 'group', 'deeper'), 'devd');
    expect(await scanDirForRepos(root)).not.toContain(devd);
  });

  it('validateRepos 标记失效路径', { timeout: 30000 }, async () => {
    const results = await validateRepos([deva, join(root, 'gone')]);
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ path: deva, valid: true });
    expect(results[1]).toMatchObject({ valid: false });
  });

  it('scanDirForRepos 用 knownSubmodulePaths 跳过子模块目录', { timeout: 30000 }, async () => {
    // fixture：root/parent 为仓库，挂载子模块 subsrc 到 parent/child；
    // 扫描 parent 自身（工作区即父仓库的场景）会把子模块目录 child 误发现为独立仓库
    const parent = initRepo(root, 'parent');
    addSubmodule(root, parent, 'child', 2);
    const childDir = join(parent, 'child');

    const noSkip = await scanDirForRepos(parent);
    expect(noSkip).toContain(childDir); // 未排除时误发现（bug 复现）

    const subDirs = await collectSubmodulePaths([parent]);
    expect([...subDirs]).toContain(normalizeRepoPath(childDir));
    expect(normalizeRepoPath(childDir)).toBe(childDir.replace(/\\/g, '/').toLowerCase());

    const skipped = await scanDirForRepos(parent, subDirs);
    expect(skipped).not.toContain(childDir); // 子模块目录被剔除
    expect(skipped).toEqual([]); // parent 内除子模块外无其他仓库

    // 扫描上层 root（一层递归不含 parent/child），parent 正常发现
    const fromRoot = await scanDirForRepos(root, await collectSubmodulePaths([parent]));
    expect(fromRoot).toContain(parent);
  });
});
