// src/git/switcher.ts
import { join } from 'path';
import { execGit } from './exec.js';
import { scanSubmodules, parseSubmoduleStatus } from './submoduleScanner.js';
import { isDirty } from './repoScanner.js';
import { initSubmodules } from './submoduleInit.js';
import type {
  RiskItem, RollbackPoint, RollbackSub, SwitchPlan, SwitchSubTarget, OperationResult,
} from './types.js';

export class SubmoduleDirtyError extends Error {
  constructor(public path: string) {
    super(`submodule "${path}" has uncommitted changes`);
    this.name = 'SubmoduleDirtyError';
  }
}

/** 目标提交下各子模块的目标 SHA（gitlink 读自目标提交，设计文档 §9.1 前置校验） */
async function targetsAt(repoPath: string, targetCommit: string): Promise<SwitchSubTarget[]> {
  const status = await execGit(['submodule', 'status', '--cached'], {
    cwd: repoPath, allowNonZero: true,
  });
  if (status.exitCode !== 0) return [];
  const current = parseSubmoduleStatus(status.stdout);
  const targets: SwitchSubTarget[] = [];
  for (const entry of current) {
    const treeOut = await execGit(['ls-tree', targetCommit, '--', entry.path], {
      cwd: repoPath, allowNonZero: true,
    });
    if (treeOut.exitCode !== 0 || !treeOut.stdout.trim()) continue;
    const mode = treeOut.stdout.trim().split(/\s+/)[0];
    if (mode !== '160000') continue; // 不是 gitlink
    const toSha = treeOut.stdout.trim().split(/\s+/)[2];
    let headSha: string | undefined;
    if (entry.marker !== '-') {
      const head = await execGit(['rev-parse', 'HEAD'], {
        cwd: join(repoPath, entry.path), allowNonZero: true,
      });
      if (head.exitCode === 0) headSha = head.stdout.trim();
    }
    targets.push({
      path: entry.path,
      fullPath: join(repoPath, entry.path),
      initialized: entry.marker !== '-',
      fromSha: headSha,
      toSha,
    });
  }
  return targets;
}

/** 预检：目标存在性 + 工作区/子模块风险（设计文档 §9.1） */
export async function planSwitch(repoPath: string, targetRef: string): Promise<SwitchPlan> {
  const risks: RiskItem[] = [];
  const rev = await execGit(['rev-parse', '--verify', `${targetRef}^{commit}`], {
    cwd: repoPath, allowNonZero: true,
  });
  if (rev.exitCode !== 0) {
    risks.push({
      repoPath, kind: 'missing-ref',
      message: `目标 ref "${targetRef}" 不存在或不可解析`,
      forceable: false,
    });
    return { repoPath, targetRef, targetCommit: '', targets: [], risks };
  }
  const targetCommit = rev.stdout.trim();

  if (await isDirty(repoPath)) {
    risks.push({
      repoPath, kind: 'dirty-worktree',
      message: '父仓库工作区有未提交改动（不阻断，检出可能冲突）',
      forceable: false,
    });
  }

  const targets = await targetsAt(repoPath, targetCommit);
  for (const t of targets) {
    if (!t.initialized) {
      risks.push({
        repoPath, submodulePath: t.path, kind: 'uninitialized',
        message: `子模块 ${t.path} 未初始化（默认跳过；开启自动初始化后先 init 再检出）`,
        forceable: false,
      });
      continue;
    }
    const st = await execGit(['status', '--porcelain'], {
      cwd: t.fullPath, allowNonZero: true,
    });
    if (st.exitCode === 0 && st.stdout.trim()) {
      risks.push({
        repoPath, submodulePath: t.path, kind: 'dirty-submodule',
        message: `子模块 ${t.path} 有未提交改动（阻断切换；可强制覆盖丢弃）`,
        forceable: true,
      });
    }
  }
  return { repoPath, targetRef, targetCommit, targets, risks };
}

/** 切换前捕获回滚点：父 ref + 全部已初始化子模块（含嵌套）当前 SHA */
async function captureRollbackPoint(repoPath: string): Promise<RollbackPoint> {
  const headNameOut = await execGit(['symbolic-ref', '--short', '-q', 'HEAD'], {
    cwd: repoPath, allowNonZero: true,
  });
  const headSha = (await execGit(['rev-parse', 'HEAD'], { cwd: repoPath })).stdout.trim();
  const subs: RollbackSub[] = [];
  await walkSubs(repoPath, '', subs);
  return {
    repoPath,
    headName: headNameOut.exitCode === 0 ? headNameOut.stdout.trim() : undefined,
    headSha,
    submodules: subs,
  };

  async function walkSubs(parent: string, prefix: string, acc: RollbackSub[]): Promise<void> {
    const subs = await scanSubmodules(parent);
    for (const s of subs) {
      if (!s.initialized || !s.headSha) continue;
      acc.push({ path: prefix + s.path, fullPath: s.fullPath, sha: s.headSha });
      await walkSubs(s.fullPath, `${prefix}${s.path}/`, acc);
    }
  }
}

/**
 * 显式逐个同步（设计文档 §12 定稿）：自顶向下，
 * 每层子模块 checkout 到上一层实际检出 HEAD 记录的 gitlink。
 * scanSubmodules 返回的 recordedSha 来自 `submodule status --cached`，
 * 即当前父仓库 HEAD 记录的 gitlink——检出后逐层向下读取，天然满足
 * "每层目标 SHA 从上一层实际检出结果读取"（§8.2）。
 */
async function syncRecursive(
  parentPath: string,
  prefix: string,
  force: boolean,
  synced: string[],
  skipped: { path: string; reason: string }[],
  autoInit = false,
): Promise<void> {
  const subs = await scanSubmodules(parentPath);
  for (const sub of subs) {
    if (!sub.initialized || !sub.headSha) {
      // autoInit：初始化该子模块（一级）后重扫并递归同步到锁定（自动现场保障）
      if (autoInit) {
        const r = await initSubmodules(parentPath, [sub.path]);
        const failed = r.failed.find((f) => f.path === sub.path);
        if (failed) {
          skipped.push({ path: prefix + sub.path, reason: `自动初始化失败: ${failed.reason}` });
          continue;
        }
        const re = await scanSubmodules(parentPath);
        const now = re.find((s) => s.path === sub.path);
        if (!now?.initialized || !now.headSha) {
          skipped.push({ path: prefix + sub.path, reason: '自动初始化后仍未就绪' });
          continue;
        }
        // 以重扫后的状态继续本子模块的检出与递归（落到下方通用逻辑）
        if (now.dirty || now.conflict) {
          if (!force) throw new SubmoduleDirtyError(prefix + now.path);
          await execGit(['reset', '--hard'], { cwd: now.fullPath });
        }
        if (now.headSha !== now.recordedSha) {
          await execGit(['checkout', now.recordedSha], { cwd: now.fullPath });
        }
        synced.push(prefix + now.path);
        await syncRecursive(now.fullPath, `${prefix}${now.path}/`, force, synced, skipped, true);
        continue;
      }
      skipped.push({ path: prefix + sub.path, reason: '未初始化' });
      continue;
    }
    if (sub.dirty || sub.conflict) {
      if (!force) throw new SubmoduleDirtyError(prefix + sub.path);
      await execGit(['reset', '--hard'], { cwd: sub.fullPath });
    }
    if (sub.headSha !== sub.recordedSha) {
      await execGit(['checkout', sub.recordedSha], { cwd: sub.fullPath });
    }
    synced.push(prefix + sub.path);
    await syncRecursive(sub.fullPath, `${prefix}${sub.path}/`, force, synced, skipped, autoInit);
  }
}

export interface ExecuteSwitchOptions {
  force: boolean;
  /** 未初始化子模块自动初始化后再同步（autoInitSubmodules 配置；默认 false 保持跳过） */
  autoInit?: boolean;
  /** 进度回调（后续视图层接入进度通知） */
  onProgress?: (message: string) => void;
}

/** 执行切换：检出父仓库目标提交 + 递归同步子模块（§9.1） */
export async function executeSwitch(
  plan: SwitchPlan,
  opts: ExecuteSwitchOptions
): Promise<OperationResult> {
  if (plan.risks.some((r) => r.kind === 'missing-ref')) {
    return {
      repoPath: plan.repoPath, success: false, syncedPaths: [], skipped: [],
      error: `目标 ref "${plan.targetRef}" 不存在`,
      rollbackPoint: { repoPath: plan.repoPath, headSha: '', submodules: [] },
    };
  }
  // 未强制覆盖且预检发现可强制风险（子模块脏）时直接阻断，不检出
  const blocking = plan.risks.find((r) => r.forceable && !opts.force);
  if (blocking) {
    throw new SubmoduleDirtyError(blocking.submodulePath ?? '');
  }
  const rollbackPoint = await captureRollbackPoint(plan.repoPath);
  const synced: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  try {
    opts.onProgress?.(`checkout ${plan.targetRef}`);
    await execGit(['checkout', plan.targetRef], { cwd: plan.repoPath });
    await syncRecursive(plan.repoPath, '', opts.force, synced, skipped, opts.autoInit ?? false);
    // 同步后校验（自动现场保障）：递归重扫，任何 initialized 层仍有
    // headSha !== recordedSha 的记入 skipped（reason=同步后仍不一致）
    await verifySync(plan.repoPath, '', synced, skipped);
    return { repoPath: plan.repoPath, success: true, syncedPaths: synced, skipped, rollbackPoint };
  } catch (err) {
    return {
      repoPath: plan.repoPath, success: false, syncedPaths: synced, skipped,
      error: String(err), rollbackPoint,
    };
  }
}

/** 同步后递归校验：检出与父仓库记录不一致的层记入 skipped */
async function verifySync(
  parent: string,
  prefix: string,
  synced: string[],
  skipped: { path: string; reason: string }[],
): Promise<void> {
  const subs = await scanSubmodules(parent);
  for (const s of subs) {
    if (!s.initialized || !s.headSha) continue;
    if (s.headSha !== s.recordedSha) {
      skipped.push({ path: prefix + s.path, reason: '同步后仍不一致' });
      continue; // 该层未锁定，下探无意义
    }
    await verifySync(s.fullPath, `${prefix}${s.path}/`, synced, skipped);
  }
}
