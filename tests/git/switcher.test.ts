// tests/git/switcher.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { writeFileSync } from 'fs';
import {
  tempDir, initRepo, addSubmodule, commitFile, createTag, git,
} from '../helpers/repos.js';
import { planSwitch, executeSwitch, SubmoduleDirtyError } from '../../src/git/switcher.js';

describe('planSwitch', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'devf');
    addSubmodule(root, repo, 'softplan', 3);
    createTag(repo, 'v1.0.0');
    // 新标签指向新的子模块指针
    const src = join(root, 'softplan-src');
    commitFile(src, 'n.txt', 'n\n', 'soft advance');
    git(repo, 'add', 'softplan');
    commitFile(repo, 'app.txt', 'x\n', 'bump softplan');
    createTag(repo, 'v2.0.0');
  });

  it('计划含目标提交与子模块目标 SHA 及风险', { timeout: 30000 }, async () => {
    const plan = await planSwitch(repo, 'v1.0.0');
    expect(plan.targetRef).toBe('v1.0.0');
    expect(plan.targetCommit).toBe(git(repo, 'rev-parse', 'v1.0.0').trim());
    expect(plan.targets).toHaveLength(1);
    expect(plan.targets[0].path).toBe('softplan');
    expect(plan.targets[0].initialized).toBe(true);
    expect(plan.risks).toHaveLength(0);
  });

  it('目标 ref 不存在 → missing-ref 风险', { timeout: 30000 }, async () => {
    const plan = await planSwitch(repo, 'no-such-tag');
    expect(plan.risks.some((r) => r.kind === 'missing-ref')).toBe(true);
  });

  it('父仓库脏 → dirty-worktree 风险（forceable=false）', { timeout: 30000 }, async () => {
    // 写未跟踪文件使工作区变脏（不能 commitFile，提交后即干净）
    writeFileSync(join(repo, 'wip.txt'), 'wip\n');
    const plan = await planSwitch(repo, 'v1.0.0');
    expect(plan.risks.some((r) => r.kind === 'dirty-worktree' && !r.forceable)).toBe(true);
    const { unlinkSync } = await import('fs');
    unlinkSync(join(repo, 'wip.txt'));
  });
});

describe('executeSwitch', () => {
  let root: string;
  let repo: string;
  let softSrc: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'devg');
    softSrc = addSubmodule(root, repo, 'softplan', 3);
    // softplan 内嵌 lib
    addSubmodule(root, join(repo, 'softplan'), 'lib', 2);
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'nest lib');
    // old 分支 = 尚未推进的基线（含两级子模块锁定）
    git(repo, 'branch', 'old');
    // v2: softplan 与 lib 各推进。softplan 侧不能直接 checkout origin/main
    // （那会检出不含 lib 的源仓库提交、丢失 .gitmodules），改为
    // merge origin/main 保留 lib 配置；lib 直接在其检出内推进。
    commitFile(softSrc, 's.txt', 's\n', 'soft advance');
    git(join(repo, 'softplan'), 'fetch', 'origin');
    git(join(repo, 'softplan'), 'merge', 'origin/main', '-m', 'merge soft advance');
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'bump softplan');
    commitFile(join(repo, 'softplan', 'lib'), 'l.txt', 'l\n', 'lib advance');
    git(join(repo, 'softplan'), 'add', 'lib');
    git(join(repo, 'softplan'), 'commit', '-m', 'bump lib');
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'bump softplan again');
    createTag(repo, 'new');
    git(repo, 'checkout', 'old');
    // 手动把子模块同步回 old 锁定版，使基线干净（模拟"历史一致"状态）
    const softOld = git(repo, 'ls-tree', 'old', 'softplan').split(/\s+/)[2];
    git(join(repo, 'softplan'), 'checkout', softOld);
    const libOld = git(join(repo, 'softplan'), 'ls-tree', softOld, 'lib').split(/\s+/)[2];
    git(join(repo, 'softplan', 'lib'), 'checkout', libOld);
  });

  it('切换到 new 后两级子模块同步到锁定版（历史一致）', { timeout: 120000 }, async () => {
    const plan = await planSwitch(repo, 'new');
    const result = await executeSwitch(plan, { force: false });
    expect(result.success).toBe(true);
    // softplan HEAD == new 提交中记录的 gitlink
    const softRecorded = git(repo, 'ls-tree', 'HEAD', 'softplan').split(/\s+/)[2];
    const softHead = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    expect(softHead).toBe(softRecorded);
    // lib HEAD == softplan 新提交中记录的 gitlink
    const libRecorded = git(join(repo, 'softplan'), 'ls-tree', 'HEAD', 'lib').split(/\s+/)[2];
    const libHead = git(join(repo, 'softplan', 'lib'), 'rev-parse', 'HEAD').trim();
    expect(libHead).toBe(libRecorded);
    // 回滚点完整：父分支名 + 两级子模块路径
    expect(result.rollbackPoint.headName).toBe('old');
    const paths = result.rollbackPoint.submodules.map((s) => s.path).sort();
    expect(paths).toEqual(['softplan', 'softplan/lib']);
  });

  it('切回 old 后子模块同步回旧锁定版', { timeout: 120000 }, async () => {
    const plan = await planSwitch(repo, 'old');
    const result = await executeSwitch(plan, { force: false });
    expect(result.success).toBe(true);
    const libRecorded = git(join(repo, 'softplan'), 'ls-tree', 'HEAD', 'lib').split(/\s+/)[2];
    const libHead = git(join(repo, 'softplan', 'lib'), 'rev-parse', 'HEAD').trim();
    expect(libHead).toBe(libRecorded);
  });

  it('子模块脏时阻断并抛 SubmoduleDirtyError', { timeout: 30000 }, async () => {
    writeFileSync(join(repo, 'softplan', 'dirty.txt'), 'd\n');
    const plan = await planSwitch(repo, 'new');
    await expect(executeSwitch(plan, { force: false })).rejects.toThrow(SubmoduleDirtyError);
    // 清理未跟踪文件
    const { unlinkSync } = await import('fs');
    unlinkSync(join(repo, 'softplan', 'dirty.txt'));
  });

  it('force=true 丢弃子模块未提交改动并完成切换', { timeout: 120000 }, async () => {
    writeFileSync(join(repo, 'softplan', 'uncommitted.txt'), 'zzz\n');
    const plan = await planSwitch(repo, 'new');
    const result = await executeSwitch(plan, { force: true });
    expect(result.success).toBe(true);
    const softHead = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    const softRecorded = git(repo, 'ls-tree', 'HEAD', 'softplan').split(/\s+/)[2];
    expect(softHead).toBe(softRecorded);
    // 切回 old 供状态干净
    const back = await planSwitch(repo, 'old');
    await executeSwitch(back, { force: true });
  });
});
