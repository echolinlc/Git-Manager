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

  it('merge 提交的 fromSha 来自 first-parent，limit=1 时不为空', { timeout: 30000 }, async () => {
    // 独立仓库避免影响上面用例的历史
    const mroot = tempDir();
    const mrepo = initRepo(mroot, 'devk-merge');
    const msrc = initRepo(mroot, 'merge-src');
    addSubmodule(mroot, mrepo, 'softplan', 1);
    const soft = join(mrepo, 'softplan');
    // 改指独立源仓库（addSubmodule(mroot, ...) 撞名 softplan-src，故手动指向 merge-src）
    git(soft, 'remote', 'set-url', 'origin', msrc);
    const bump = (msg: string) => {
      commitFile(msrc, `b-${msg}.txt`, 'x\n', msg);
      const sha = git(msrc, 'rev-parse', 'HEAD').trim();
      git(soft, 'fetch', 'origin');
      git(soft, 'checkout', '--quiet', sha);
      git(mrepo, 'add', 'softplan');
      git(mrepo, 'commit', '-m', msg);
    };
    bump('bump base');
    bump('bump main1');
    // 从早期提交拉分支，推进指针后 --no-ff 合并回 main：
    // 合并结果的指针取 side 的值（合并时 git 优先保留已检出的指针方向），
    // 与 first-parent（main1）的 gitlink 不同 → merge 提交构成一次指针变化
    git(mrepo, 'checkout', '-b', 'side', 'HEAD~1');
    bump('bump side');
    git(mrepo, 'checkout', '--quiet', 'main');
    git(mrepo, 'merge', '--no-ff', '--no-edit', 'side');

    const history = await getPointerHistory(mrepo, 'softplan', 50);
    const merge = history.find(h => h.commit.subject.startsWith('Merge'));
    expect(merge).toBeDefined();
    // fromSha 是 merge 自身 first-parent（main1）记录的 gitlink，而非日志相邻条目
    const main1 = git(mrepo, 'rev-parse', 'main~1').trim();
    const parentGitlink = git(mrepo, 'ls-tree', main1, 'softplan').split(/\s+/)[2];
    expect(merge!.fromSha).toBe(parentGitlink);

    // limit=1 只看到 merge 提交：fromSha 不得被截断为 ''
    const limited = await getPointerHistory(mrepo, 'softplan', 1);
    expect(limited).toHaveLength(1);
    expect(limited[0].commit.subject).toBe(merge!.commit.subject);
    expect(limited[0].fromSha).toBe(parentGitlink);
    expect(limited[0].fromSha).not.toBe('');
  });

  it('嵌套子模块（b/lib）：gitlink 记录在内层仓库 b，历史可查询', { timeout: 30000 }, async () => {
    // 结构：parent-a → b（子模块）→ lib（b 的子模块）。
    // lib 的 gitlink 由仓库 b 记录，父仓库树中 b 是 gitlink，
    // `git log -- b/lib` 在父仓库内恒为空（用户报告"嵌套指针历史不显示"的根因）
    const nroot = tempDir();
    const nrepo = initRepo(nroot, 'parent-a');
    addSubmodule(nroot, nrepo, 'b', 1);
    const bRepo = join(nrepo, 'b');
    const libSrc = initRepo(nroot, 'lib-src');
    git(bRepo, '-c', 'protocol.file.allow=always', 'submodule', 'add', libSrc, 'lib');
    git(bRepo, 'commit', '-m', 'add submodule lib');
    git(nrepo, 'add', 'b');
    git(nrepo, 'commit', '-m', 'bump b');

    // lib 指针推进两次：源仓库提交 + b 内检出 + b 记录新 gitlink
    for (const [file, msg] of [
      ['n1.txt', 'bump lib n1'],
      ['n2.txt', 'bump lib n2'],
    ] as const) {
      commitFile(libSrc, file, 'x\n', file);
      const sha = git(libSrc, 'rev-parse', 'HEAD').trim();
      git(join(bRepo, 'lib'), 'fetch', 'origin');
      git(join(bRepo, 'lib'), 'checkout', '--quiet', sha);
      git(bRepo, 'add', 'lib');
      git(bRepo, 'commit', '-m', msg);
    }

    // 父仓库视角（总览树传入 repoPath + 完整嵌套路径 b/lib）
    const history = await getPointerHistory(nrepo, 'b/lib', 50);
    expect(history.length).toBe(3); // 引入 + 两次 bump（历史记录在仓库 b 内）
    expect(history[0].commit.subject).toBe('bump lib n2');
    expect(history[0].toSha).not.toBe(history[0].fromSha);
    expect(history[2].fromSha).toBe(''); // 引入提交
    expect(history[0].path).toBe('b/lib');
  });
});
