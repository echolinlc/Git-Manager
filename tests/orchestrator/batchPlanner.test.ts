// tests/orchestrator/batchPlanner.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import {
  tempDir, initRepo, addSubmodule, createTag, git,
} from '../helpers/repos.js';
import {
  planBatch, collectVersionCandidates, matchSubmoduleAcrossRepos,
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
    // 第二次 addSubmodule(root, devb, 'softplan', …) 会 reinit 同名源仓库而失败，
    // 手动把同一源仓库加入 devb（helper 的 addSubmodule 以 name 命名源仓库）
    const src = addSubmodule(root, deva, 'softplan', 3);
    git(devb, '-c', 'protocol.file.allow=always', 'submodule', 'add', src, 'softplan');
    git(devb, 'commit', '-m', 'add submodule softplan');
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
    // devb 复用同一源仓库（手动加入，避免 addSubmodule reinit 同名源仓库）
    git(devb, '-c', 'protocol.file.allow=always', 'submodule', 'add', softA, 'softplan');
    git(devb, 'commit', '-m', 'add submodule softplan');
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
    // 递归 version 的 dev 目标 = layerTargets[0]（执行器据此检出 dev）
    expect(plan.repos[0].devTargetRef).toBe('v1.9.0');
    expect(plan.repos[0].submoduleTarget).toBeUndefined();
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
