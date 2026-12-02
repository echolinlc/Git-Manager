// tests/git/graphData.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { tempDir, initRepo, addSubmodule, commitFile, createTag, git } from '../helpers/repos.js';
import { getGraphData, parseLogLine, assignLanes, getCommitFiles } from '../../src/git/graphData.js';

describe('parseLogLine（纯函数）', () => {
  it('解析 SHA/父/装饰/主题', () => {
    const p = parseLogLine('abc1234\x00def5678 ghi9012\x00HEAD -> main, tag: v1.0\x00提交主题\x00dev\x002026-12-01T10:00:00+08:00');
    expect(p.sha).toBe('abc1234');
    expect(p.parents).toEqual(['def5678', 'ghi9012']);
    expect(p.decorations).toContain('main');
    expect(p.decorations).toContain('v1.0');
    expect(p.subject).toBe('提交主题');
    expect(p.author).toBe('dev');
  });
  it('无父提交（根）', () => {
    const p = parseLogLine('abc1234\x00\x00\x00root\x00d\x002026-01-01');
    expect(p.parents).toEqual([]);
    expect(p.decorations).toEqual([]);
    expect(p.subject).toBe('root');
  });
});

describe('assignLanes（泳道分配纯函数）', () => {
  it('直线提交沿用同一泳道', () => {
    const lanes = assignLanes([
      { sha: 'a', parents: ['b'] },
      { sha: 'b', parents: ['c'] },
      { sha: 'c', parents: [] },
    ]);
    expect(lanes.get('a')).toBe(lanes.get('b'));
    expect(lanes.get('b')).toBe(lanes.get('c'));
  });
  it('分叉提交开新泳道', () => {
    const lanes = assignLanes([
      { sha: 'merge', parents: ['a', 'b'] },
      { sha: 'a', parents: [] },
      { sha: 'b', parents: [] },
    ]);
    expect(lanes.get('merge')).toBe(lanes.get('a'));
    expect(lanes.get('b')).not.toBe(lanes.get('a'));
  });
});

describe('getGraphData（真实仓库）', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'gd-deva');
    addSubmodule(root, repo, 'softplan', 3);
    createTag(repo, 'v1.0.0');
    // 源仓库推进 + 子模块工作克隆跟进到新尖端，父仓库才能产生指针变更
    commitFile(join(root, 'softplan-src'), 'x.txt', 'x\n', 'advance');
    git(join(repo, 'softplan'), 'fetch', 'origin');
    git(join(repo, 'softplan'), 'checkout', 'origin/main');
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'bump softplan');
    git(repo, 'branch', 'side');
    commitFile(repo, 'y.txt', 'y\n', 'on main');
  });

  it('返回提交列表含子模块指针与装饰', { timeout: 60000 }, async () => {
    const data = await getGraphData(repo, 50);
    expect(data.commits.length).toBeGreaterThanOrEqual(3);
    const bump = data.commits.find((c) => c.subject === 'bump softplan')!;
    expect(bump.submodules).toHaveLength(1);
    expect(bump.submodules[0].path).toBe('softplan');
    expect(bump.submodules[0].toSha).toMatch(/^[0-9a-f]{40}$/);
    // HEAD -> main 归一化后 decorations 只含分支/标签名
    const head = data.commits.find((c) => c.sha === data.headSha)!;
    expect(head.decorations).toContain('main');
    expect(data.headSha).toBe(git(repo, 'rev-parse', 'HEAD').trim());
  });

  it('变更文件懒加载', { timeout: 60000 }, async () => {
    const data = await getGraphData(repo, 50);
    const bump = data.commits.find((c) => c.subject === 'bump softplan')!;
    expect(bump.files).toBeUndefined(); // 未加载
    const files = await getCommitFiles(repo, bump.sha);
    expect(files.some((f) => f.path === 'softplan')).toBe(true);
  });
});
