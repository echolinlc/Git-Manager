// tests/orchestrator/batchPlanner.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import {
  tempDir, initRepo, addSubmodule, createTag, git,
} from '../helpers/repos.js';
import {
  planBatch, planBatchMulti, collectVersionCandidates, matchSubmoduleAcrossRepos,
} from '../../src/orchestrator/batchPlanner.js';
import { opKindLabel, isVersionOp, isRecursiveOp, hasLock } from '../../src/orchestrator/types.js';

describe('opKind 工具函数', () => {
  it('标签与判定', () => {
    expect(opKindLabel('latest-lock-recursive')).toBe('更新到最新及锁定(递归)');
    expect(isVersionOp('version')).toBe(true);
    expect(isVersionOp('latest')).toBe(false);
    expect(isRecursiveOp('latest-recursive')).toBe(true);
    expect(isRecursiveOp('version')).toBe(false);
    expect(hasLock('version-lock')).toBe(true);
    expect(hasLock('latest')).toBe(false);
  });
});

describe('matchSubmoduleAcrossRepos（跨仓库路径匹配）', () => {
  let root: string;
  let deva: string;
  let devb: string;
  let devc: string; // 无子模块

  beforeAll(() => {
    root = tempDir();
    deva = initRepo(root, 'm-deva');
    devb = initRepo(root, 'm-devb');
    devc = initRepo(root, 'm-devc');
    addSubmodule(root, deva, 'softplan', 3);
    addSubmodule(root, devb, 'softplan', 2);
  }, 120000);

  it('按路径匹配，缺失仓库标 skip-missing', { timeout: 180000 }, async () => {
    const matches = await matchSubmoduleAcrossRepos([deva, devb, devc], 'softplan');
    expect(matches).toHaveLength(3);
    const a = matches.find((m) => m.repoPath === deva)!;
    const c = matches.find((m) => m.repoPath === devc)!;
    expect(a.initialized).toBe(true);
    expect(c.initialized).toBe(false);
  });
});

describe('collectVersionCandidates（ref 交集优先）', () => {
  let root: string;
  let deva: string;
  let devb: string;

  beforeAll(() => {
    root = tempDir();
    deva = initRepo(root, 'v-deva');
    devb = initRepo(root, 'v-devb');
    // 两仓库共有标签 + deva 独有标签 + 各自分支
    createTag(deva, 'v1.9.0');
    createTag(devb, 'v1.9.0');
    createTag(deva, 'v2.0.0');
    git(deva, 'branch', 'shared');
    git(devb, 'branch', 'shared');
    git(deva, 'branch', 'only-a');
  }, 120000);

  it('交集仓库标 availableInAll=true，并集标 missingIn', { timeout: 120000 }, async () => {
    const cands = await collectVersionCandidates([deva, devb], '');
    const v19 = cands.find((c) => c.name === 'v1.9.0')!;
    expect(v19.availableInAll).toBe(true);
    expect(v19.missingIn).toEqual([]);
    const v20 = cands.find((c) => c.name === 'v2.0.0')!;
    expect(v20.availableInAll).toBe(false);
    expect(v20.missingIn).toHaveLength(1);
    const shared = cands.find((c) => c.name === 'shared')!;
    expect(shared.kind).toBe('branch');
    expect(shared.availableInAll).toBe(true);
  });
});

describe('planBatch（8 操作计划生成）', () => {
  let root: string;
  let deva: string;
  let devb: string;
  let softA: string;

  beforeAll(() => {
    root = tempDir();
    deva = initRepo(root, 'p-deva');
    devb = initRepo(root, 'p-devb');
    softA = addSubmodule(root, deva, 'softplan', 3);
    // devb 复用同一 softplan-src（helper 以 name 命名源仓库），两仓库都有该 ref
    addSubmodule(root, devb, 'softplan', 3);
    // 嵌套 lib（仅 deva 需要）
    addSubmodule(root, join(deva, 'softplan'), 'lib', 2);
    git(deva, 'add', 'softplan');
    git(deva, 'commit', '-m', 'nest lib');
    // 标签锚点：源仓库打 v1.9.0（两个子模块克隆共享该源仓库）
    createTag(softA, 'v1.9.0');
  }, 120000);

  it('#3 version：目标标签解析为各仓库的提交', { timeout: 180000 }, async () => {
    const plan = await planBatch([deva, devb], 'softplan', 'version', { target: 'v1.9.0', targetKind: 'tag' });
    expect(plan.execCount).toBe(2);
    for (const rp of plan.repos) {
      expect(rp.status).toBe('ok');
      expect(rp.submoduleTarget?.ref).toBe('v1.9.0');
    }
  });

  it('#7 version-recursive：逐层目标', { timeout: 120000 }, async () => {
    const plan = await planBatch([deva], 'softplan', 'version-recursive', {
      layerTargets: [
        { path: 'softplan', target: 'v1.9.0', targetKind: 'tag' },
        { path: 'softplan/lib', target: 'main', targetKind: 'branch' },
      ],
    });
    expect(plan.repos[0].layerTargets).toHaveLength(2);
    expect(plan.repos[0].layerTargets?.[1].path).toBe('softplan/lib');
  });

  it('缺失仓库列入 skip', { timeout: 120000 }, async () => {
    const devc = initRepo(root, 'p-devc');
    const plan = await planBatch([deva, devc], 'softplan', 'latest');
    expect(plan.repos.find((r) => r.repoPath === devc)?.status).toBe('skip-missing');
    expect(plan.skipCount).toBe(1);
    expect(plan.execCount).toBe(1);
  });

  it('#1 latest：dev 更新到分支尖端，无 devTargetRef', { timeout: 120000 }, async () => {
    const plan = await planBatch([deva], 'softplan', 'latest');
    expect(plan.repos[0].devTargetRef).toBeUndefined();
    expect(plan.repos[0].status).toBe('ok');
  });
});

describe('planBatchMulti（多子模块批量计划）', () => {
  let root: string;
  let deva: string;
  let devb: string;
  let softA: string;

  beforeAll(() => {
    root = tempDir();
    deva = initRepo(root, 'mp-deva');
    devb = initRepo(root, 'mp-devb');
    softA = addSubmodule(root, deva, 'softplan', 3);
    addSubmodule(root, devb, 'softplan', 3);
    addSubmodule(root, deva, 'relay', 2);
    addSubmodule(root, devb, 'relay', 2);
    // 标签锚点（源仓库共享）
    createTag(softA, 'v1.9.0');
  }, 120000);

  it('2 子模块 × 2 仓库：两个计划独立生成', { timeout: 180000 }, async () => {
    const plans = await planBatchMulti([deva, devb], ['softplan', 'relay'], 'version', {
      target: 'v1.9.0', targetKind: 'tag',
    });
    expect(plans).toHaveLength(2);
    expect(plans[0].submodulePath).toBe('softplan');
    expect(plans[1].submodulePath).toBe('relay');
    for (const plan of plans) {
      expect(plan.execCount).toBe(2);
      expect(plan.repos.every((r) => r.status === 'ok')).toBe(true);
    }
  });

  it('缺失子模块的仓库按计划标注 skip-missing', { timeout: 120000 }, async () => {
    const devc = initRepo(root, 'mp-devc'); // 无子模块
    const plans = await planBatchMulti([deva, devc], ['softplan', 'relay'], 'latest');
    for (const plan of plans) {
      expect(plan.repos.find((r) => r.repoPath === devc)?.status).toBe('skip-missing');
      expect(plan.skipCount).toBe(1);
      expect(plan.execCount).toBe(1);
    }
  });

  it('递归操作：第二子模块只保留自身首层目标', { timeout: 120000 }, async () => {
    const plans = await planBatchMulti([deva], ['softplan', 'relay'], 'version-recursive', {
      layerTargets: [
        { path: 'softplan', target: 'v1.9.0', targetKind: 'tag' },
        { path: 'softplan/lib', target: 'main', targetKind: 'branch' },
      ],
    });
    expect(plans).toHaveLength(2);
    // 第一个子模块保留完整逐层目标
    expect(plans[0].repos[0].layerTargets).toHaveLength(2);
    expect(plans[0].repos[0].layerTargets?.[1].path).toBe('softplan/lib');
    // 第二个子模块只保留自身路径的首层目标
    expect(plans[1].repos[0].layerTargets).toHaveLength(1);
    expect(plans[1].repos[0].layerTargets?.[0].path).toBe('relay');
    expect(plans[1].repos[0].layerTargets?.[0].target).toBe('v1.9.0');
  });
});
