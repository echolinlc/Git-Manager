// tests/orchestrator/repoRegistry.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { mkdirSync } from 'fs';
import { tempDir, initRepo } from '../helpers/repos.js';
import {
  loadRepoList, saveRepoList, scanDirForRepos, validateRepos,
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
});
