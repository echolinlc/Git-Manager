// src/extension/store.ts
import { scanRepo, resolveVersion, execGit, buildRefIndex, listBranches, listTags } from '../git/index.js';
import { resetVersionCache } from '../git/versionResolver.js';
import type { RepoSnapshot, SubmoduleState, RefInfo } from '../git/types.js';
import type { RefIndex } from '../git/refIndex.js';

/** 防抖器：窗口内多次触发只执行最后一次（§4.3 防抖刷新） */
export function createDebouncer(windowMs: number, fn: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(fn, windowMs);
  };
}

/**
 * 递归填充子模块 version（§7.3：首屏只解析当前检出 SHA）。
 * 性能：每个子模块构建一次 RefIndex（供 version/lockedVersion 两个解析共用）；
 * 全部子模块及各子模块内部的解析步骤并行（Promise.all）；
 * 分支/标签列表不在采集期拉取（懒加载，getSubRefs 首次展开填充）。
 */
async function fillVersions(parent: string, subs: SubmoduleState[]): Promise<void> {
  await Promise.all(subs.map(async (s) => {
    if (!s.initialized || !s.headSha) return;
    // HEAD 分支名（detached 时 undefined）；与 aheadBehind 计算无依赖，先行并行发起
    const headBranchTask = execGit(['symbolic-ref', '--short', 'HEAD'], {
      cwd: s.fullPath, allowNonZero: true,
    }).then((r) => r.exitCode === 0 ? r.stdout.trim() : undefined)
      .catch(() => undefined);
    // 一次 RefIndex 供 version + lockedVersion 两级解析共用（省 2 次 for-each-ref）
    let index: RefIndex | undefined;
    try {
      index = await buildRefIndex(s.fullPath);
    } catch {
      index = undefined;
    }
    s.version = await resolveVersion(s.fullPath, s.headSha, index, { maxLevel: 3 });
    const driftTasks: Promise<void>[] = [];
    if (s.headSha !== s.recordedSha) {
      // 漂移：同时解析锁定 SHA 的版本 + 计算相对锁定点的超前/滞后
      // （锁定 SHA 可能不在子模块已 fetch 的历史里，失败则留空）
      driftTasks.push(
        resolveVersion(s.fullPath, s.recordedSha, index, { maxLevel: 3 })
          .then((v) => { s.lockedVersion = v; })
          .catch(() => undefined),
        execGit(
          ['rev-list', '--left-right', '--count', `${s.recordedSha}...${s.headSha}`],
          { cwd: s.fullPath, allowNonZero: true },
        ).then((ab) => {
          if (ab.exitCode !== 0) return;
          // left=recordedSha 独有提交（滞后） tab right=headSha 独有提交（超前）
          const [behind, ahead] = ab.stdout.trim().split(/\s+/).map(Number);
          if (ahead > 0 || behind > 0) s.aheadBehind = { ahead, behind };
        }).catch(() => undefined),
      );
    }
    // 相对最新（origin/HEAD 指向的远程跟踪分支尖端）的超前/滞后
    // 单次调用完成探测与计数（for-each-ref 探测 origin/HEAD + rev-list
    // --left-right --count HEAD...origin/HEAD），失败回退 main/master 尖端
    driftTasks.push((async () => {
      const probe = await execGit(
        ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin/HEAD'],
        { cwd: s.fullPath, allowNonZero: true },
      ).catch(() => ({ exitCode: -1, stdout: '' }));
      let tipRef = probe.exitCode === 0 ? probe.stdout.trim() : '';
      if (!tipRef) {
        const heads = await execGit(
          ['for-each-ref', '--format=%(refname:short)', 'refs/heads/main', 'refs/heads/master'],
          { cwd: s.fullPath, allowNonZero: true },
        ).catch(() => ({ exitCode: -1, stdout: '' }));
        tipRef = heads.stdout.trim().split('\n')[0]?.trim() ?? '';
      }
      if (!tipRef) return;
      const ab2 = await execGit(
        ['rev-list', '--left-right', '--count', `${s.headSha}...${tipRef}`],
        { cwd: s.fullPath, allowNonZero: true },
      ).catch(() => ({ exitCode: -1, stdout: '' }));
      if (ab2.exitCode !== 0) return;
      // left=headSha 独有（领先最新） tab right=tipRef 独有（落后最新）
      const [behind, ahead] = ab2.stdout.trim().split(/\s+/).map(Number);
      if (ahead > 0 || behind > 0) s.aheadBehindLatest = { ahead, behind };
    })());
    // 各步骤并行 + 嵌套子模块递归并行
    await Promise.all([...driftTasks, fillVersions(s.fullPath, s.nested)]);
    s.headBranch = await headBranchTask;
  }));
}

/** 递归统计脏子模块数 */
function countDirty(subs: SubmoduleState[]): number {
  return subs.reduce((n, s) => n + (s.dirty ? 1 : 0) + countDirty(s.nested), 0);
}

/**
 * 会话级仓库快照缓存。视图层只读此缓存；
 * refreshAll 由激活、命令、防抖文件事件触发。
 */
export class SnapshotStore {
  private snapshots = new Map<string, RepoSnapshot>();
  private listeners = new Set<() => void>();
  /** 输出通道（可选；挂接后 refreshAll 完成时写一行 `[采集] …` 耗时摘要） */
  logChannel?: { appendLine(line: string): void };
  /** 子模块分支/标签懒加载缓存（subFullPath 归一化 → refs；刷新清空） */
  private subRefsCache = new Map<string, { branches: RefInfo[]; tags: RefInfo[] }>();
  /** getSubRefs 进行中的请求（subFullPath → promise，防并发重复采集） */
  private subRefsPending = new Map<string, Promise<{ branches: RefInfo[]; tags: RefInfo[] }>>();
  /** 进行中的全量刷新（并发调用合并到同一 promise） */
  private refreshInFlight?: Promise<void>;
  /** runRefreshAll 实际执行次数（测试用：并发调用应只触发一次采集） */
  runCount = 0;

  constructor(private repoPaths: string[]) {}

  setRepos(paths: string[]): void {
    this.repoPaths = [...new Set(paths)];
    for (const p of this.repoPaths) {
      if (!this.snapshots.has(p)) this.snapshots.delete(p); // 触发重新采集
    }
  }

  getRepos(): string[] {
    return [...this.repoPaths];
  }

  get(repoPath: string): RepoSnapshot | undefined {
    return this.snapshots.get(repoPath);
  }

  /**
   * 全部管理仓库的未提交变更总数：父仓库脏（计 1）+ 漂移子模块数
   * + 递归统计的脏子模块数（状态栏黄球数字用）。
   */
  totalUncommitted(): number {
    let total = 0;
    for (const p of this.getRepos()) {
      const snap = this.get(p);
      if (!snap?.valid) continue;
      total += (snap.dirty ? 1 : 0) + snap.driftedCount;
      total += countDirty(snap.submodules);
    }
    return total;
  }

  /**
   * 刷新全部仓库；完成后通知监听者（挂接 logChannel 时输出一行耗时摘要）。
   * 合并进行中的刷新：并发调用共享同一次扫描（激活/命令/防抖文件事件
   * 常在同窗口内叠加，重复全量采集只浪费 CPU）；进行中调用直接复用
   * 同一 promise，采集完成后清空供下一轮重新执行。
   */
  async refreshAll(): Promise<void> {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.runRefreshAll();
    try {
      await this.refreshInFlight;
    } finally {
      this.refreshInFlight = undefined;
    }
  }

  private async runRefreshAll(): Promise<void> {
    this.runCount++;
    const started = Date.now();
    await Promise.all(this.repoPaths.map((p) => this.refreshOne(p)));
    // 版本解析缓存失效（快照已重建，旧缓存可能指向过期 ref 状态）
    resetVersionCache();
    // 子模块分支/标签懒加载缓存失效（快照已重建，引用旧 SubmoduleState 对象）
    this.subRefsCache.clear();
    this.listeners.forEach((fn) => fn());
    if (this.logChannel) {
      const ms = Date.now() - started;
      let subs = 0;
      const countSubs = (list: SubmoduleState[]): number =>
        list.reduce((n, s) => n + 1 + countSubs(s.nested), 0);
      for (const p of this.getRepos()) {
        const snap = this.get(p);
        if (snap?.valid) subs += countSubs(snap.submodules);
      }
      this.logChannel.appendLine(`[采集] ${this.getRepos().length} 仓库, ${subs} 子模块, 耗时 ${ms}ms`);
    }
  }

  /**
   * 子模块分支/标签懒加载（sub-branch-group / sub-remote-group / sub-tag-group
   * 展开时调用）：首次拉取该子模块工作目录的分支与标签并缓存；
   * 并发展开合并为同一请求；刷新后缓存失效重新拉取。
   */
  async getSubRefs(subFullPath: string): Promise<{ branches: RefInfo[]; tags: RefInfo[] }> {
    const key = subFullPath.replace(/\\/g, '/').toLowerCase();
    const cached = this.subRefsCache.get(key);
    if (cached) return cached;
    const pending = this.subRefsPending.get(key);
    if (pending) return pending;
    const task = (async () => {
      const [branches, tags] = await Promise.all([
        listBranches(subFullPath).catch(() => [] as RefInfo[]),
        listTags(subFullPath).catch(() => [] as RefInfo[]),
      ]);
      const result = { branches, tags };
      this.subRefsCache.set(key, result);
      this.subRefsPending.delete(key);
      return result;
    })();
    this.subRefsPending.set(key, task);
    return task;
  }

  private async refreshOne(repoPath: string): Promise<void> {
    try {
      const snap = await scanRepo(repoPath);
      await fillVersions(repoPath, snap.submodules);
      this.snapshots.set(repoPath, snap);
    } catch (err) {
      this.snapshots.set(repoPath, {
        path: repoPath, name: repoPath.split(/[\\/]/).pop() ?? repoPath,
        valid: false, error: String(err),
        head: { kind: 'empty', sha: '', shortSha: '' },
        branches: [], tags: [], dirty: false, submodules: [], driftedCount: 0,
      });
    }
  }

  /** 快照变化回调（TreeView.refresh 用） */
  onChange(fn: () => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }
}
