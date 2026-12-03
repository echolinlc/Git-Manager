// tests/orchestrator/repoRegistry.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { mkdirSync } from 'fs';
import { tempDir, initRepo, addSubmodule } from '../helpers/repos.js';
import {
  loadRepoList, saveRepoList, scanDirForRepos, validateRepos,
  collectSubmodulePaths, normalizeRepoPath,
  isUnderFolders, pickPathsUnderFolders, pruneOutsideInvalid, mergeDiscovered,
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

describe('工作区作用域的仓库列表（跨窗口泄漏修复）', () => {
  let root: string;
  let wsA: string;
  let deva: string;
  let devb: string;

  beforeAll(() => {
    root = tempDir();
    wsA = join(root, 'wsA');
    mkdirSync(wsA);
    deva = initRepo(wsA, 'deva');
    devb = initRepo(wsA, 'devb');
  });

  it('isUnderFolders：工作区内路径命中（含相等），跨目录路径不命中', () => {
    expect(isUnderFolders([wsA], deva)).toBe(true);
    expect(isUnderFolders([wsA.toUpperCase()], deva)).toBe(true); // win32 大小写归一
    expect(isUnderFolders([join(wsA, 'nested')], deva)).toBe(false);
    expect(isUnderFolders([join(root, 'other')], deva)).toBe(false);
    // 前缀相似但不是目录边界（wsA-other）不算子路径
    expect(isUnderFolders([wsA], `${wsA}-other/repo`)).toBe(false);
    // 空工作区：任何路径都不在内部
    expect(isUnderFolders([], deva)).toBe(false);
  });

  it('pickPathsUnderFolders：只迁移工作区下的路径，跨目录路径被剔除，去重保序', () => {
    const elsewhere = initRepo(root, 'elsewhere');
    const global = [deva, elsewhere, devb, deva];
    const migrated = pickPathsUnderFolders(global, [wsA]);
    expect(migrated).toEqual([deva, devb]);
    // 空文件夹（用户刚打开空目录）：什么都不迁移
    expect(pickPathsUnderFolders(global, [])).toEqual([]);
  });

  it('pruneOutsideInvalid：仅剔除「工作区外且磁盘失效」的路径', () => {
    const validOutside = initRepo(root, 'validoutside');
    const gone = join(root, 'gone');
    const { kept, removed } = pruneOutsideInvalid(
      [deva, validOutside, gone],
      [wsA],
      (p) => p !== gone,
    );
    // 工作区内路径保留（失效由 ⚠ 行提示，不剔除）；工作区外有效保留（手动添加）；
    // 工作区外失效剔除（历史 Global 泄漏）
    expect(kept).toEqual([deva, validOutside]);
    expect(removed).toEqual([gone]);
    // 空文件夹：磁盘有效的路径也保留（迁移后的工作区外手动添加仓库）
    const empty = pruneOutsideInvalid([validOutside], [], (p) => p !== validOutside);
    expect(empty.kept).toEqual([validOutside]);
    expect(empty.removed).toEqual([]);
  });

  it('mergeDiscovered：合并去重并剔除子模块目录', async () => {
    const parent = initRepo(wsA, 'parent');
    addSubmodule(wsA, parent, 'child', 2);
    const childDir = join(parent, 'child');
    const subDirs = await collectSubmodulePaths([parent]);
    // 发现结果包含父仓库子模块目录：被剔除，父仓库保留，去重保序
    const merged = mergeDiscovered([deva], [parent, childDir, deva], subDirs);
    expect(merged).toEqual([deva, parent]);
  });
});
