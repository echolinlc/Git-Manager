// src/extension/store.ts
import { scanRepo, resolveVersion, execGit, listBranches, listTags } from '../git/index.js';
import type { RepoSnapshot, SubmoduleState } from '../git/types.js';

/** 防抖器：窗口内多次触发只执行最后一次（§4.3 防抖刷新） */
export function createDebouncer(windowMs: number, fn: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(fn, windowMs);
  };
}

/** 递归填充子模块 version（§7.3：首屏只解析当前检出 SHA） */
async function fillVersions(parent: string, subs: SubmoduleState[]): Promise<void> {
  await Promise.all(subs.map(async (s) => {
    if (!s.initialized || !s.headSha) return;
    s.version = await resolveVersion(s.fullPath, s.headSha);
    // 子模块自身分支/标签（总览对称树用；失败留空不阻断快照）
    const [sBranches, sTags] = await Promise.all([
      listBranches(s.fullPath).catch(() => []),
      listTags(s.fullPath).catch(() => []),
    ]);
    s.branches = sBranches;
    s.tags = sTags;
    if (s.headSha !== s.recordedSha) {
      // 漂移：同时解析锁定 SHA 的版本 + 计算相对锁定点的超前/滞后
      // （锁定 SHA 可能不在子模块已 fetch 的历史里，失败则留空）
      s.lockedVersion = await resolveVersion(s.fullPath, s.recordedSha);
      const ab = await execGit(
        ['rev-list', '--left-right', '--count', `${s.recordedSha}...${s.headSha}`],
        { cwd: s.fullPath, allowNonZero: true },
      );
      if (ab.exitCode === 0) {
        // left=recordedSha 独有提交（滞后） tab right=headSha 独有提交（超前）
        const [behind, ahead] = ab.stdout.trim().split(/\s+/).map(Number);
        if (ahead > 0 || behind > 0) s.aheadBehind = { ahead, behind };
      }
    }
    // 相对最新（origin/HEAD 指向的远程跟踪分支尖端）的超前/滞后
    // 取不到 origin/HEAD 时回退本地默认分支（main/master 任一存在者）
    const sym = await execGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
      cwd: s.fullPath, allowNonZero: true,
    });
    let tipRef = sym.exitCode === 0 ? sym.stdout.trim() : '';
    if (!tipRef) {
      const heads = await execGit(
        ['for-each-ref', '--format=%(refname:short)', 'refs/heads/main', 'refs/heads/master'],
        { cwd: s.fullPath, allowNonZero: true },
      );
      tipRef = heads.stdout.trim().split('\n')[0]?.trim() ?? '';
    }
    if (tipRef) {
      const tipSha = await execGit(['rev-parse', tipRef], { cwd: s.fullPath, allowNonZero: true });
      if (tipSha.exitCode === 0) {
        const ab2 = await execGit(
          ['rev-list', '--left-right', '--count', `${s.headSha}...${tipSha.stdout.trim()}`],
          { cwd: s.fullPath, allowNonZero: true },
        );
        if (ab2.exitCode === 0) {
          // left=headSha 独有（领先最新） tab right=tipSha 独有（落后最新）
          const [behind, ahead] = ab2.stdout.trim().split(/\s+/).map(Number);
          if (ahead > 0 || behind > 0) s.aheadBehindLatest = { ahead, behind };
        }
      }
    }
    await fillVersions(s.fullPath, s.nested);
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

  /** 刷新全部仓库；完成后通知监听者 */
  async refreshAll(): Promise<void> {
    await Promise.all(this.repoPaths.map((p) => this.refreshOne(p)));
    this.listeners.forEach((fn) => fn());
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
