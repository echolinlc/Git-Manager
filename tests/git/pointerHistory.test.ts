// tests/git/pointerHistory.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { tempDir, initRepo, addSubmodule, commitFile, git } from '../helpers/repos.js';
import { getPointerHistory } from '../../src/git/pointerHistory.js';

describe('getPointerHistory', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'devk');
    addSubmodule(root, repo, 'softplan', 3); // 引入提交
    // 再推进两次指针：源仓库提交 + 子模块工作区跟进 + 父仓库记录新 gitlink
    const soft = join(repo, 'softplan');
    const softSrc = join(root, 'softplan-src');
    for (const [file, msg] of [
      ['p1.txt', 'bump softplan p1'],
      ['p2.txt', 'bump softplan p2'],
    ] as const) {
      commitFile(softSrc, file, 'x\n', file);
      const sha = git(softSrc, 'rev-parse', 'HEAD').trim();
      git(soft, 'fetch', 'origin');
      git(soft, 'checkout', '--quiet', sha);
      git(repo, 'add', 'softplan');
      git(repo, 'commit', '-m', msg);
    }
  });

  it('按时间倒序列出指针变更', { timeout: 30000 }, async () => {
    const history = await getPointerHistory(repo, 'softplan', 50);
    expect(history.length).toBe(3); // 引入 + 两次 bump
    expect(history[0].commit.subject).toBe('bump softplan p2');
    expect(history[0].toSha).not.toBe(history[0].fromSha);
    expect(history[1].commit.subject).toBe('bump softplan p1');
    // 首次引入条目 fromSha 为空
    expect(history[2].fromSha).toBe('');
    expect(history[2].toSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('limit 生效', { timeout: 30000 }, async () => {
    const history = await getPointerHistory(repo, 'softplan', 2);
    expect(history).toHaveLength(2);
    expect(history[0].commit.subject).toBe('bump softplan p2');
  });
});
