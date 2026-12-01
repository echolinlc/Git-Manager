// tests/git/updater.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import {
  tempDir, initRepo, addSubmodule, commitFile, git,
} from '../helpers/repos.js';
import {
  updateDevLatest, updateSubmodulesLatest, updateSubmodulesLatestAndLock,
} from '../../src/git/updater.js';

describe('updater', () => {
  let root: string;
  let repo: string;
  let softSrc: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'devh');
    softSrc = addSubmodule(root, repo, 'softplan', 3);
    // softplan 内嵌 lib（供及锁定用例）
    addSubmodule(root, join(repo, 'softplan'), 'lib', 2);
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'nest lib');
    // softplan 建 bare 远程并设跟踪
    const softBare = join(root, 'softplan-origin.git');
    git(root, 'clone', '--bare', softSrc, softBare);
    git(softSrc, 'remote', 'add', 'origin', softBare);
    git(softSrc, 'fetch', 'origin');
    git(softSrc, 'branch', '--set-upstream-to=origin/main', 'main');
    // softplan 检出的 origin 已由 submodule add 指向源仓库，改指 bare 远程
    // （不能 remote add：origin 已存在会报错）
    git(join(repo, 'softplan'), 'remote', 'set-url', 'origin', softBare);
    git(join(repo, 'softplan'), 'fetch', 'origin');
    git(join(repo, 'softplan'), 'branch', '--set-upstream-to=origin/main', 'main');
    // dev 仓库自身建 bare 远程
    const bare = join(root, 'devh-origin.git');
    git(root, 'clone', '--bare', repo, bare);
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'fetch', 'origin');
    git(repo, 'branch', '--set-upstream-to=origin/main', 'main');
  }, 120000);

  it('dev 更新到分支尖端：--ff-only 快进', { timeout: 60000 }, async () => {
    // 远程推进（通过 clone-push 模拟协作）：直接在 bare 里放新提交太绕，
    // 改为本地推进后 push
    commitFile(repo, 'new.txt', 'n\n', 'new commit');
    git(repo, 'push', 'origin', 'main');
    git(repo, 'reset', '--hard', 'HEAD~1'); // 本地回退模拟落后
    const tipBefore = git(repo, 'rev-parse', 'origin/main').trim();
    const r = await updateDevLatest(repo);
    expect(r.success).toBe(true);
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(tipBefore);
  });

  it('更新到最新（非递归）：子模块到跟踪分支尖端，嵌套不动', { timeout: 60000 }, async () => {
    // softplan 源推进 2 个提交
    commitFile(softSrc, 'u1.txt', '1\n', 'u1');
    commitFile(softSrc, 'u2.txt', '2\n', 'u2');
    git(softSrc, 'push', 'origin', 'main');
    // lib 停在旧版
    const libHeadBefore = git(join(repo, 'softplan', 'lib'), 'rev-parse', 'HEAD').trim();

    const r = await updateSubmodulesLatest(repo, { recursive: false });
    expect(r.success).toBe(true);
    const softHead = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    expect(softHead).toBe(git(softSrc, 'rev-parse', 'main').trim());
    const libHeadAfter = git(join(repo, 'softplan', 'lib'), 'rev-parse', 'HEAD').trim();
    expect(libHeadAfter).toBe(libHeadBefore); // 非递归：嵌套不动
  });

  it('更新到最新及锁定：嵌套同步到新 softplan 记录的版本', { timeout: 60000 }, async () => {
    // 在仓库内的 softplan 检出里推进 lib 指针并提交（模拟 softplan 上游的指针升级）
    commitFile(join(repo, 'softplan', 'lib'), 'libnew.txt', 'n\n', 'lib new');
    git(join(repo, 'softplan'), 'add', 'lib');
    git(join(repo, 'softplan'), 'commit', '-m', 'bump lib in softplan');
    // 测试 2 后 softplan 检出处于 detached HEAD，用 HEAD:main 推送
    git(join(repo, 'softplan'), 'push', 'origin', 'HEAD:main');
    // 把父仓库 softplan 指针退回旧版（模拟尚未更新状态）
    git(join(repo, 'softplan'), 'reset', '--hard', 'HEAD~1');

    const r = await updateSubmodulesLatestAndLock(repo);
    expect(r.success).toBe(true);
    // softplan 在远程尖端（含 lib bump 提交）
    const softHead = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    expect(softHead).toBe(git(join(repo, 'softplan'), 'rev-parse', 'origin/main').trim());
    // lib 同步到新 softplan HEAD 记录的 gitlink
    const libRecorded = git(join(repo, 'softplan'), 'ls-tree', 'HEAD', 'lib').split(/\s+/)[2];
    const libHead = git(join(repo, 'softplan', 'lib'), 'rev-parse', 'HEAD').trim();
    expect(libHead).toBe(libRecorded);
  });

  it('网络不可达时保留原状态', { timeout: 60000 }, async () => {
    git(join(repo, 'softplan'), 'remote', 'set-url', 'origin', '/nonexistent/path.git');
    const before = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    const r = await updateSubmodulesLatest(repo, { recursive: false });
    expect(r.success).toBe(false);
    const after = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    expect(after).toBe(before);
    git(join(repo, 'softplan'), 'remote', 'set-url', 'origin', join(root, 'softplan-origin.git'));
  });

  it('两阶段更新：任一子模块 fetch 失败时不做部分更新', { timeout: 120000 }, async () => {
    // 第二个子模块 fetch 失败时，第一个子模块的 HEAD 必须保持原状（§9.2/§11）
    const alphaSrc = addSubmodule(root, repo, 'alpha', 3);
    const betaSrc = addSubmodule(root, repo, 'beta', 3);
    for (const [name, src] of [
      ['alpha', alphaSrc],
      ['beta', betaSrc],
    ] as const) {
      const bare = join(root, `${name}-origin.git`);
      git(root, 'clone', '--bare', src, bare);
      git(src, 'remote', 'add', 'origin', bare);
      git(src, 'fetch', 'origin');
      git(src, 'branch', '--set-upstream-to=origin/main', 'main');
      git(join(repo, name), 'remote', 'set-url', 'origin', bare);
      git(join(repo, name), 'fetch', 'origin');
    }
    // alpha 远程推进：若发生部分更新，alpha 会被检出到新尖端
    commitFile(alphaSrc, 'a1.txt', '1\n', 'alpha advance');
    git(alphaSrc, 'push', 'origin', 'main');
    // 弄坏 beta 的远程
    git(join(repo, 'beta'), 'remote', 'set-url', 'origin', '/nonexistent/beta.git');
    const alphaBefore = git(join(repo, 'alpha'), 'rev-parse', 'HEAD').trim();
    const betaBefore = git(join(repo, 'beta'), 'rev-parse', 'HEAD').trim();
    const r = await updateSubmodulesLatest(repo, { recursive: false });
    expect(r.success).toBe(false);
    expect(r.syncedPaths).toHaveLength(0);
    expect(git(join(repo, 'alpha'), 'rev-parse', 'HEAD').trim()).toBe(alphaBefore);
    expect(git(join(repo, 'beta'), 'rev-parse', 'HEAD').trim()).toBe(betaBefore);
    // 还原，不影响后续用例
    git(join(repo, 'beta'), 'remote', 'set-url', 'origin', join(root, 'beta-origin.git'));
  });

  it('递归更新：两级子模块各自到达远程尖端', { timeout: 120000 }, async () => {
    // 两级 fixture：softplan 内含 lib，各自有远程与跟踪分支。
    // 先把 .gitmodules（lib 记录）提交进 softplan 源仓库 main：
    // lib 作为 submodule 加进的是 repo/softplan 检出，其 .gitmodules 从未提交到
    // softSrc；更新把检出切到 softSrc 的提交后 `submodule status` 会因缺
    // .gitmodules 而失败，递归扫描就看不到 lib
    // softSrc 需先对齐远程（测试 3 已把 "bump lib in softplan" 推上去了），
    // 然后把 .gitmodules（lib 记录）提交进 softplan 源仓库 main：
    // lib 作为 submodule 加进的是 repo/softplan 检出，其 .gitmodules 从未提交到
    // softSrc；更新把检出切到 softSrc 的提交后 `submodule status` 会因缺
    // .gitmodules 而失败，递归扫描就看不到 lib
    const soft = join(repo, 'softplan');
    const libSrc = join(root, 'lib-src');
    git(softSrc, 'fetch', 'origin');
    git(softSrc, 'reset', '--hard', 'origin/main');
    commitFile(softSrc, '.gitmodules', `[submodule "lib"]\n\tpath = lib\n\turl = ${libSrc.replace(/\\/g, '/')}\n`, 'commit gitmodules');
    git(softSrc, 'push', 'origin', 'main');
    // 让 softplan 检出跟上新 tip（否则其 HEAD 不含 .gitmodules，扫描仍失败）
    git(soft, 'fetch', 'origin');
    git(soft, 'reset', '--hard', 'origin/main');
    const libBare = join(root, 'lib-origin.git');
    git(root, 'clone', '--bare', libSrc, libBare);
    git(libSrc, 'remote', 'add', 'origin', libBare);
    git(libSrc, 'fetch', 'origin');
    git(libSrc, 'branch', '--set-upstream-to=origin/main', 'main');
    const libInSoft = join(soft, 'lib');
    git(libInSoft, 'remote', 'set-url', 'origin', libBare);
    git(libInSoft, 'fetch', 'origin');
    git(libInSoft, 'branch', '--set-upstream-to=origin/main', 'main');
    // 两级源仓库各推进 1 个提交
    commitFile(softSrc, 'rec-soft.txt', 's\n', 'recursive soft advance');
    git(softSrc, 'push', 'origin', 'main');
    commitFile(libSrc, 'rec-lib.txt', 'l\n', 'recursive lib advance');
    git(libSrc, 'push', 'origin', 'main');
    const r = await updateSubmodulesLatest(repo, { recursive: true });
    expect(r.success).toBe(true);
    expect(r.syncedPaths).toContain('softplan');
    expect(r.syncedPaths).toContain('softplan/lib');
    expect(git(soft, 'rev-parse', 'HEAD').trim())
      .toBe(git(softSrc, 'rev-parse', 'main').trim());
    expect(git(libInSoft, 'rev-parse', 'HEAD').trim())
      .toBe(git(libSrc, 'rev-parse', 'main').trim());
  });
});
