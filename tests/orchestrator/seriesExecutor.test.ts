// tests/orchestrator/seriesExecutor.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { writeFileSync } from 'fs';
import {
  tempDir, initRepo, addSubmodule, createTag, git, commitFile,
} from '../helpers/repos.js';
import { planBatch, planBatchMulti } from '../../src/orchestrator/batchPlanner.js';
import { executeBatchPlan, executeBatchPlans, mergeBatchResults } from '../../src/orchestrator/seriesExecutor.js';
import type { BatchResult } from '../../src/orchestrator/types.js';

describe('executeBatchPlan', { timeout: 180000 }, () => {
  let root: string;
  let deva: string;
  let devb: string;
  let devc: string; // 脏子模块，将失败
  let softSrcA: string;

  beforeAll(() => {
    root = tempDir();
    deva = initRepo(root, 'e-deva');
    devb = initRepo(root, 'e-devb');
    devc = initRepo(root, 'e-devc');
    softSrcA = addSubmodule(root, deva, 'softplan', 3);
    addSubmodule(root, devb, 'softplan', 3);
    addSubmodule(root, devc, 'softplan', 3);
    createTag(join(root, 'softplan-src'), 'v1.9.0');
    // dev 仓库自身也要有该标签（version 类操作 dev 检出选定 ref）
    createTag(deva, 'v1.9.0');
    createTag(devb, 'v1.9.0');
    createTag(devc, 'v1.9.0');
    // 子模块 checkout 内 fetch 标签（源仓库打标签后克隆不会自动获得）
    for (const d of [deva, devb, devc]) {
      git(join(d, 'softplan'), 'fetch', 'origin', '--tags');
    }
    // devc 的子模块弄脏（未提交文件）
    writeFileSync(join(devc, 'softplan', 'dirty.txt'), 'd\n');
    // latest 类操作 dev 侧 pull 需要跟踪分支：为每个 dev 仓库建 bare 远程并设 upstream
    for (const [i, d] of [deva, devb, devc].entries()) {
      const bare = join(root, `e-dev${String.fromCharCode(97 + i)}-origin.git`);
      git(root, 'clone', '--bare', d, bare);
      git(d, 'remote', 'add', 'origin', bare);
      git(d, 'fetch', 'origin');
      git(d, 'branch', '--set-upstream-to=origin/main', 'main');
    }
  }, 180000);

  it('系列 version 操作：失败隔离，成功仓库正常切换', { timeout: 180000 }, async () => {
    const plan = await planBatch([deva, devb, devc], 'softplan', 'version', {
      target: 'v1.9.0', targetKind: 'tag',
    });
    const result = await executeBatchPlan(plan, {});
    expect(result.cancelled).toBe(false);
    expect(result.failedCount).toBe(1);
    expect(result.successCount).toBe(2);
    const failed = result.results.find((r) => r.repoPath === devc)!;
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('softplan');
    // deva 子模块已切到 v1.9.0 指向的提交
    const tip = git(softSrcA, 'rev-parse', 'v1.9.0').trim();
    expect(git(join(deva, 'softplan'), 'rev-parse', 'HEAD').trim()).toBe(tip);
  });

  it('回滚点已收集，可逐仓库回滚', { timeout: 180000 }, async () => {
    const plan = await planBatch([deva], 'softplan', 'version', {
      target: 'v1.9.0', targetKind: 'tag',
    });
    const result = await executeBatchPlan(plan, {});
    const rp = result.results.find((r) => r.repoPath === deva)!.rollbackPoint;
    expect(rp).toBeTruthy();
    expect(rp!.submodules.some((s) => s.path === 'softplan')).toBe(true);
    // 回滚点在操作前捕获：softplan 的 sha 是上一个用例检出 v1.9.0 之前…
    // 实际上上个用例已检出 v1.9.0，这里记录的就是 v1.9.0 提交（幂等重放前的状态）
  });

  it('shouldCancel 取消后续仓库', { timeout: 180000 }, async () => {
    // 前面的 version 用例把 deva/devb 检出到 detached HEAD（v1.9.0），
    // latest 的 dev pull 需要分支 HEAD——先恢复分支
    for (const d of [deva, devb]) {
      git(d, 'checkout', 'main');
      git(d, 'reset', '--hard', 'main'); // 回到分支尖端（撤销 version 检出的偏离）
    }
    const plan = await planBatch([deva, devb], 'softplan', 'latest');
    let calls = 0;
    const result = await executeBatchPlan(plan, {
      shouldCancel: () => ++calls > 1, // 第一个仓库执行后取消
    });
    expect(result.cancelled).toBe(true);
    expect(result.cancelledCount).toBe(1);
    expect(result.results[0].status).toBe('success');
    expect(result.results[1].status).toBe('cancelled');
  });

  it('进度回调逐仓库触发', { timeout: 180000 }, async () => {
    const plan = await planBatch([deva, devb], 'softplan', 'latest');
    const events: string[] = [];
    await executeBatchPlan(plan, {
      onProgress: (cur, total, name) => events.push(`${cur}/${total}:${name}`),
    });
    expect(events[0]).toBe(`1/2:${deva}`);
    expect(events[1]).toBe(`2/2:${devb}`);
  });

  it('三仓库两失败：汇总计数与失败明细正确', { timeout: 240000 }, async () => {
    // 恢复分支 HEAD（前序用例可能把 dev 检出到 detached）
    for (const d of [deva, devb, devc]) {
      git(d, 'checkout', 'main');
      git(d, 'reset', '--hard', 'main');
    }
    // devb/devc 的子模块远程弄坏 → latest 操作 fetch 失败，deva 正常
    git(devb, 'submodule', 'set-url', 'softplan', '/nonexistent/b.git');
    git(devc, 'submodule', 'set-url', 'softplan', '/nonexistent/c.git');
    // 推进源仓库并推送，使 deva 的子模块 fetch/pull 有新目标
    commitFile(softSrcA, 'adv2.txt', 'x\n', 'advance');
    const softBare = join(root, 'softplan-src-bare.git');
    git(root, 'clone', '--bare', softSrcA, softBare); // 源仓库需要可推送的远程
    git(softSrcA, 'remote', 'add', 'origin', softBare);
    git(softSrcA, 'push', 'origin', 'main');

    const plan = await planBatch([deva, devb, devc], 'softplan', 'latest');
    const result = await executeBatchPlan(plan, {});
    expect(result.failedCount).toBe(2);
    expect(result.successCount).toBe(1);
    const failed = result.results.filter((r) => r.status === 'failed');
    expect(failed.map((f) => f.repoPath).sort()).toEqual([devb, devc].sort());
    expect(failed.every((f) => f.error)).toBe(true);
  });
});

describe('executeBatchPlans / mergeBatchResults（多子模块顺序执行）', () => {
  let root: string;
  let deva: string;
  let devb: string;
  let devc: string; // 无子模块

  beforeAll(() => {
    root = tempDir();
    deva = initRepo(root, 'mm-deva');
    devb = initRepo(root, 'mm-devb');
    devc = initRepo(root, 'mm-devc');
    addSubmodule(root, deva, 'softplan', 3);
    addSubmodule(root, devb, 'softplan', 3);
    addSubmodule(root, deva, 'relay', 2);
    addSubmodule(root, devb, 'relay', 2);
    createTag(join(root, 'softplan-src'), 'v1.9.0');
    createTag(join(root, 'relay-src'), 'v1.9.0');
    for (const d of [deva, devb]) {
      createTag(d, 'v1.9.0');
      git(join(d, 'softplan'), 'fetch', 'origin', '--tags');
      git(join(d, 'relay'), 'fetch', 'origin', '--tags');
    }
  }, 180000);

  it('两个计划顺序执行：全部成功，结果按计划拼接', { timeout: 240000 }, async () => {
    const plans = await planBatchMulti([deva, devb], ['softplan', 'relay'], 'version', {
      target: 'v1.9.0', targetKind: 'tag',
    });
    const results = await executeBatchPlans(plans, {});
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.successCount === 2)).toBe(true);
    // 子模块实际检出 v1.9.0
    const softTip = git(join(root, 'softplan-src'), 'rev-parse', 'v1.9.0').trim();
    expect(git(join(deva, 'softplan'), 'rev-parse', 'HEAD').trim()).toBe(softTip);
  });

  it('取消传播：第一个计划取消后，后续计划全部直接标记 cancelled', { timeout: 240000 }, async () => {
    // 恢复分支 HEAD（前序 version 检出为 detached）
    for (const d of [deva, devb]) {
      git(d, 'checkout', 'main');
      git(d, 'reset', '--hard', 'main');
    }
    const plans = await planBatchMulti([deva, devb], ['softplan', 'relay'], 'latest');
    let calls = 0;
    const results = await executeBatchPlans(plans, {
      // 取消检查在每个仓库开始前进行：calls=1（计划0仓库1）放行，
      // calls=2（计划0仓库2）触发取消 → 计划0 第二仓库起标记 cancelled
      shouldCancel: () => ++calls > 1,
    });
    expect(results[0].cancelled).toBe(true);
    expect(results[1].cancelled).toBe(true);
    expect(results[1].cancelledCount).toBe(2);
    expect(results[1].successCount).toBe(0);
  });

  it('mergeBatchResults：计数累加，results 拼接', { timeout: 120000 }, async () => {
    const fake: BatchResult[] = [
      { op: 'latest', submodulePath: 'softplan', results: [], successCount: 2, failedCount: 1, skippedCount: 0, cancelledCount: 0, cancelled: false },
      { op: 'latest', submodulePath: 'relay', results: [], successCount: 1, failedCount: 0, skippedCount: 2, cancelledCount: 1, cancelled: true },
    ];
    const merged = mergeBatchResults(fake);
    expect(merged.successCount).toBe(3);
    expect(merged.failedCount).toBe(1);
    expect(merged.skippedCount).toBe(2);
    expect(merged.cancelledCount).toBe(1);
    expect(merged.cancelled).toBe(true);
    expect(merged.submodulePath).toBe('softplan, relay');
  });
});
