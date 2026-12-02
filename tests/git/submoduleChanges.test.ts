// tests/git/submoduleChanges.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { writeFileSync, mkdirSync } from 'fs';
import { tempDir, initRepo, addSubmodule, git } from '../helpers/repos.js';
import { parseSubmoduleChangeLines, getSubmoduleChanges } from '../../src/git/submoduleChanges.js';

describe('parseSubmoduleChangeLines（纯函数）', () => {
  it('解析 status --porcelain v1 -z 输出的四种状态', () => {
    // z 分隔：XY<space>path\0...；重命名成对（origPath 紧随 path，无 -> 箭头）
    const raw = [
      ' M src/a.ts',
      'M  lib/b.py',
      '?? new.txt',
      'R  new-name.txt',
      'old.txt',
    ].join('\0');
    const parsed = parseSubmoduleChangeLines(raw);
    expect(parsed).toHaveLength(4);
    expect(parsed[0]).toEqual({ path: 'src/a.ts', state: 'unstaged', renameFrom: undefined });
    expect(parsed[1]).toEqual({ path: 'lib/b.py', state: 'staged', renameFrom: undefined });
    expect(parsed[2]).toEqual({ path: 'new.txt', state: 'untracked', renameFrom: undefined });
    expect(parsed[3]).toEqual({ path: 'new-name.txt', state: 'staged', renameFrom: 'old.txt' });
  });

  it('MM 状态拆分为 staged 与 unstaged 两条', () => {
    const raw = 'MM src/a.ts\0';
    const parsed = parseSubmoduleChangeLines(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({ path: 'src/a.ts', state: 'staged', renameFrom: undefined });
    expect(parsed[1]).toEqual({ path: 'src/a.ts', state: 'unstaged', renameFrom: undefined });
  });
});

describe('getSubmoduleChanges（真实仓库）', () => {
  let root: string;
  let repo: string;
  let subDir: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'sc-deva');
    addSubmodule(root, repo, 'softplan', 3);
    subDir = join(repo, 'softplan');
    // 未暂存修改（f1.txt 是 addSubmodule 提交过的已跟踪文件）
    writeFileSync(join(subDir, 'f1.txt'), 'modified\n');
    // 未跟踪文件
    writeFileSync(join(subDir, 'untracked.txt'), 'u\n');
  });

  it('返回未暂存与未跟踪变更', { timeout: 60000 }, async () => {
    const changes = await getSubmoduleChanges(subDir);
    const unstaged = changes.filter((c) => c.state === 'unstaged');
    const untracked = changes.filter((c) => c.state === 'untracked');
    expect(unstaged.some((c) => c.path === 'f1.txt')).toBe(true);
    expect(untracked.some((c) => c.path === 'untracked.txt')).toBe(true);
  });

  it('暂存后状态变为 staged', { timeout: 60000 }, async () => {
    git(subDir, 'add', 'f1.txt');
    const changes = await getSubmoduleChanges(subDir);
    const staged = changes.find((c) => c.path === 'f1.txt');
    expect(staged?.state).toBe('staged');
    git(subDir, 'reset', 'f1.txt');
  });

  it('提交后列表清空', { timeout: 60000 }, async () => {
    git(subDir, 'add', 'f1.txt');
    git(subDir, 'commit', '-m', 'commit m');
    const changes = await getSubmoduleChanges(subDir);
    expect(changes.some((c) => c.path === 'f1.txt')).toBe(false);
  });
});
