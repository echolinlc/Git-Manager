// tests/extension/store.test.ts
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { join } from 'path';
import { writeFileSync } from 'fs';
import { tempDir, initRepo, addSubmodule, commitFile, createTag, git } from '../helpers/repos.js';
import { SnapshotStore, createDebouncer } from '../../src/extension/store.js';

describe('createDebouncer（防抖纯逻辑）', () => {
  it('窗口内多次触发只执行最后一次', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = createDebouncer(100, fn);
    d(); vi.advanceTimersByTime(50); d(); vi.advanceTimersByTime(50); d();
    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

describe('SnapshotStore', () => {
  let root: string;
  let deva: string;

  beforeAll(() => {
    root = tempDir();
    deva = initRepo(root, 'deva');
    addSubmodule(root, deva, 'softplan', 3);
    createTag(join(root, 'softplan-src'), 'v1.9.0');
    commitFile(join(root, 'softplan-src'), 'p.txt', '1\n', 'p1'); // softplan 检出仍停旧版 → tag-ancestor
    // version 解析在子模块工作克隆（deva/softplan）内进行，标签创建发生在源仓库，
    // 需把标签 fetch 进克隆才能被 resolveVersion 看到（真实场景用户克隆也会有标签）
    git(join(deva, 'softplan'), 'fetch', 'origin', '--tags');
  });

  it('refresh 后按仓库缓存快照，子模块 version 已填充', { timeout: 60000 }, async () => {
    const store = new SnapshotStore([deva]);
    await store.refreshAll();
    const snap = store.get(deva)!;
    expect(snap.valid).toBe(true);
    expect(snap.submodules[0].version).toBeTruthy();
    expect(snap.submodules[0].version!.display).toContain('v1.9.0');
  });

  it('失效仓库保留 error 快照', { timeout: 60000 }, async () => {
    const store = new SnapshotStore([join(root, 'gone')]);
    await store.refreshAll();
    expect(store.get(join(root, 'gone'))!.valid).toBe(false);
  });

  it('setRepos 变更列表后 refresh 只采集新列表', { timeout: 60000 }, async () => {
    const store = new SnapshotStore([]);
    store.setRepos([deva]);
    await store.refreshAll();
    expect(store.get(deva)).toBeTruthy();
  });
});

describe('totalUncommitted（状态栏未提交变更总数）', () => {
  it('父仓库脏 + 漂移子模块 + 脏子模块聚合计数', { timeout: 60000 }, async () => {
    const root2 = tempDir();
    // devb: 父仓库脏 + 子模块内部推进（漂移）+ 子模块内未提交文件
    const devb = initRepo(root2, 'store-devb');
    addSubmodule(root2, devb, 'softplan2', 3);
    commitFile(join(root2, 'softplan2-src'), 'adv.txt', 'x\n', 'advance'); // 源推进
    git(join(devb, 'softplan2'), 'fetch', 'origin');
    git(join(devb, 'softplan2'), 'checkout', 'origin/main'); // 漂移（子模块 HEAD ≠ 父记录）
    writeFileSync(join(devb, 'dirty-root.txt'), 'x\n'); // 父仓库脏
    writeFileSync(join(devb, 'softplan2', 'dirty-sub.txt'), 'x\n'); // 子模块脏
    const store = new SnapshotStore([devb]);
    await store.refreshAll();
    // 父脏 1 + 漂移 1 + 脏子模块 1 = 3
    expect(store.totalUncommitted()).toBe(3);
  });
});

describe('refreshAll 并发合并', () => {
  it('两个同步调用只触发一次采集，双方都等到结果', { timeout: 60000 }, async () => {
    const root2 = tempDir();
    const devc = initRepo(root2, 'coalesce-devc');
    addSubmodule(root2, devc, 'softplan3', 2);
    const store = new SnapshotStore([devc]);
    // 同一事件循环内发起两次调用：第二次应复用进行中的采集
    const [a, b] = await Promise.all([store.refreshAll(), store.refreshAll()]);
    expect(a).toBeUndefined(); // Promise<void>
    expect(b).toBeUndefined();
    expect(store.runCount).toBe(1);
    expect(store.get(devc)?.valid).toBe(true);
    // 采集完成后再次调用：应重新执行（合并只针对进行中的）
    await store.refreshAll();
    expect(store.runCount).toBe(2);
  });

  it('并发调用共享同一 promise（即使第一个被 await，第二个仍合并）', { timeout: 60000 }, async () => {
    const root2 = tempDir();
    const devd = initRepo(root2, 'coalesce-devd');
    const store = new SnapshotStore([devd]);
    const first = store.refreshAll();
    const second = store.refreshAll(); // 不 await first，直接并发发起
    await Promise.all([first, second]);
    expect(store.runCount).toBe(1);
    expect(store.get(devd)?.valid).toBe(true);
  });
});
