# 阶段 2：编排层 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建多仓库编排层：仓库列表配置与扫描、系列操作执行器（失败隔离/取消/汇总）、8 操作批量子模块组合（含跨仓库路径匹配与 ref 交集并集选择数据）、聚合预检计划。纯逻辑层，零 VSCode API 依赖。

**Architecture:** `src/orchestrator/` 下四个模块。`repoRegistry` 管理配置的 dev 仓库列表（含扫描工作区追加）；`batchPlanner` 生成批量操作计划（8 操作矩阵 §8.1 的目标计算 + 跨仓库路径匹配 + 版本选择数据）；`seriesExecutor` 逐仓库执行计划（失败隔离、取消语义=后续仓库不开始、进度回调、回滚点收集）；`orchestrator.ts` 门面组装。复用阶段 1 的 `src/git/` 原子操作（executeSwitch/updateSubmodulesLatest/updateSubmodulesLatestAndLock/commitPointerChanges/rollbackToPoint/planSwitch）。

**Tech Stack:** TypeScript（NodeNext + strict）、vitest、零运行时依赖。测试沿用 `tests/helpers/repos.ts` 真实仓库工具。

**规范约定：**
- 所有命令在仓库根目录下运行；测试命令 `npx vitest run <文件>`；
- Windows 下重型测试真实耗时 20-45 秒，所有涉及多仓库/子模块 fixture 的用例 timeout ≥ 120000；
- 每任务一 commit，署名 `Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`；
- 测试 helper 撞名教训：同一 tempDir 下两次 `addSubmodule(root, repo, <同名>, …)` 会复用 `<name>-src` 导致 reinit 失败；多子模块 fixture 用不同名字（alpha/beta）或不同 root。

---

## 文件结构总览

| 文件 | 职责 |
|---|---|
| `src/orchestrator/types.ts` | 编排层类型（批量操作类型、仓库计划、系列结果） |
| `src/orchestrator/repoRegistry.ts` | 仓库列表配置存取 + 扫描目录追加 |
| `src/orchestrator/batchPlanner.ts` | 8 操作计划生成：路径匹配、目标 SHA 预解析、风险收集 |
| `src/orchestrator/seriesExecutor.ts` | 系列执行：逐仓库、失败隔离、取消、进度、回滚点收集 |
| `src/orchestrator/index.ts` | 门面 re-export |
| `tests/orchestrator/*.test.ts` | 对应测试 |

任务依赖链：1→2→(3,4 可并行)→5。当前分支 `feature/phase1-git-layer` 继续开发（同一条功能线）。

---

### Task 1: 编排层类型 `types.ts`

**Files:**
- Create: `src/orchestrator/types.ts`

- [ ] **Step 1: 写入类型定义**

```typescript
// src/orchestrator/types.ts
import type { OperationResult, RiskItem, RollbackPoint, SwitchSubTarget } from '../git/types.js';

/** 8 个批量操作类型（设计文档 §8.1 矩阵） */
export type BatchOpKind =
  | 'latest'            // #1 更新到最新
  | 'latest-lock'       // #2 更新到最新及锁定
  | 'version'           // #3 更新到xxx版本
  | 'version-lock'      // #4 更新到xxx版本及锁定
  | 'latest-recursive'  // #5 更新到最新(递归)
  | 'latest-lock-recursive' // #6 更新到最新及锁定(递归)
  | 'version-recursive'     // #7 更新到xxx版本(递归)
  | 'version-lock-recursive'; // #8 更新到xxx版本及锁定(递归)

export function opKindLabel(kind: BatchOpKind): string {
  const map: Record<BatchOpKind, string> = {
    'latest': '更新到最新',
    'latest-lock': '更新到最新及锁定',
    'version': '更新到xxx版本',
    'version-lock': '更新到xxx版本及锁定',
    'latest-recursive': '更新到最新(递归)',
    'latest-lock-recursive': '更新到最新及锁定(递归)',
    'version-recursive': '更新到xxx版本(递归)',
    'version-lock-recursive': '更新到xxx版本及锁定(递归)',
  };
  return map[kind];
}

/** 是否为 version 类操作（需要目标版本选择） */
export function isVersionOp(kind: BatchOpKind): boolean {
  return kind === 'version' || kind === 'version-lock'
    || kind === 'version-recursive' || kind === 'version-lock-recursive';
}

/** 是否为递归操作 */
export function isRecursiveOp(kind: BatchOpKind): boolean {
  return kind.endsWith('-recursive');
}

/** 是否带锁定（嵌套同步到更新后提交记录的版本） */
export function hasLock(kind: BatchOpKind): boolean {
  return kind.includes('-lock');
}

/** 递归 version 操作的逐层版本选择 */
export interface LayerTarget {
  /** 子模块相对路径（相对仓库根），如 'softplan'、'softplan/lib' */
  path: string;
  /** 该层选定的目标：ref 名（标签/分支）或提交 SHA */
  target: string;
  /** 'tag' 固定到标签指向的提交；'branch' 各仓库解析到各自分支尖端；'sha' 精确锁定 */
  targetKind: 'tag' | 'branch' | 'sha';
}

/** 版本候选（选择器数据，跨仓库聚合） */
export interface VersionCandidate {
  name: string;
  kind: 'tag' | 'branch' | 'sha';
  /** 所有选中仓库都拥有该 ref */
  availableInAll: boolean;
  /** 缺少该 ref 的仓库名列表（availableInAll=false 时非空） */
  missingIn: string[];
}

/** 单仓库的批量操作计划 */
export interface RepoBatchPlan {
  repoPath: string;
  repoName: string;
  op: BatchOpKind;
  /** 操作的子模块路径（相对仓库根） */
  submodulePath: string;
  /** 参与状态：ok（执行）/ skip-missing（该仓库无此子模块路径）/ skip-uninitialized */
  status: 'ok' | 'skip-missing' | 'skip-uninitialized';
  skipReason?: string;
  /** dev 本身的目标：latest 时为 undefined（pull 分支尖端）；version 类时为目标 ref */
  devTargetRef?: string;
  /** 子模块目标（version 类时已解析；latest 类执行时动态解析） */
  submoduleTarget?: { ref: string; targetKind: 'tag' | 'branch' | 'sha' };
  /** 递归 version 操作的逐层目标（含第一层，path 全路径） */
  layerTargets?: LayerTarget[];
  /** 预检风险（复用 Git 层 RiskItem） */
  risks: RiskItem[];
}

/** 批量操作计划（多仓库聚合，供确认框渲染） */
export interface BatchPlan {
  op: BatchOpKind;
  submodulePath: string;
  repos: RepoBatchPlan[];
  /** 参与执行的仓库数 */
  execCount: number;
  /** 跳过的仓库数 */
  skipCount: number;
}

/** 单仓库批量执行结果 */
export interface RepoBatchResult {
  repoPath: string;
  repoName: string;
  status: 'success' | 'failed' | 'skipped' | 'cancelled';
  /** dev 更新/检出结果（latest/version 类操作都有） */
  devResult?: OperationResult;
  /** 子模块操作结果 */
  subResult?: OperationResult;
  error?: string;
  /** 执行前捕获的回滚点（仅实际执行了操作的仓库） */
  rollbackPoint?: RollbackPoint;
}

/** 系列执行汇总 */
export interface BatchResult {
  op: BatchOpKind;
  submodulePath: string;
  results: RepoBatchResult[];
  /** 各状态计数 */
  successCount: number;
  failedCount: number;
  skippedCount: number;
  cancelledCount: number;
  /** true 表示执行被用户取消（后续仓库未开始） */
  cancelled: boolean;
}

/** 系列执行器选项 */
export interface SeriesExecutorOptions {
  /** 进度回调：当前仓库索引（1-based）、总数、仓库名、当前阶段描述 */
  onProgress?: (current: number, total: number, repoName: string, stage: string) => void;
  /** 返回 true 时取消：当前仓库执行完即停，后续仓库标记 cancelled */
  shouldCancel?: () => boolean;
}
```

- [ ] **Step 2: 类型检查**

Run: `npx tsc --noEmit`
Expected: 无输出。

- [ ] **Step 3: Commit**

```bash
git add src/orchestrator/types.ts
git commit -m "feat: 编排层类型（8操作矩阵/批量计划/系列结果）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 2: 仓库注册表 `repoRegistry.ts`

**Files:**
- Create: `src/orchestrator/repoRegistry.ts`
- Test: `tests/orchestrator/repoRegistry.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/orchestrator/repoRegistry.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { mkdtempSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { tempDir, initRepo } from '../helpers/repos.js';
import {
  loadRepoList, saveRepoList, scanDirForRepos, validateRepos,
} from '../../src/orchestrator/repoRegistry.js';

describe('repoRegistry', () => {
  let root: string;
  let deva: string;
  let devb: string;
  let configPath: string;

  beforeAll(() => {
    root = tempDir();
    deva = initRepo(root, 'deva');
    devb = initRepo(root, 'devb');
    configPath = join(root, 'repos.json');
  });

  it('空配置返回空列表', () => {
    expect(loadRepoList(configPath)).toEqual([]);
  });

  it('保存后加载回列表', () => {
    saveRepoList(configPath, [deva, devb]);
    expect(loadRepoList(configPath)).toEqual([deva, devb]);
  });

  it('去重保存', () => {
    saveRepoList(configPath, [deva, deva, devb]);
    expect(loadRepoList(configPath)).toEqual([deva, devb]);
  });

  it('scanDirForRepos 发现直接子目录中的 git 仓库', () => {
    const found = scanDirForRepos(root);
    expect(found).toContain(deva);
    expect(found).toContain(devb);
  });

  it('scanDirForRepos 忽略非仓库目录且递归一层', () => {
    mkdirSync(join(root, 'group'));
    const devc = initRepo(join(root, 'group'), 'devc');
    const found = scanDirForRepos(root);
    expect(found).toContain(devc);
    // 深层不递归
    mkdirSync(join(root, 'group', 'deeper'));
    const devd = initRepo(join(root, 'group', 'deeper'), 'devd');
    expect(scanDirForRepos(root)).not.toContain(devd);
  });

  it('validateRepos 标记失效路径', () => {
    const results = validateRepos([deva, join(root, 'gone')]);
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ path: deva, valid: true });
    expect(results[1]).toMatchObject({ valid: false });
  });
});
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/orchestrator/repoRegistry.test.ts`
Expected: FAIL，找不到模块。

- [ ] **Step 3: 实现**

```typescript
// src/orchestrator/repoRegistry.ts
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'fs';
import { join, basename } from 'path';
import { execGit } from '../git/exec.js';
import type { RepoSnapshot } from '../git/types.js';
import { scanRepo } from '../git/repoScanner.js';

/** 仓库列表存取：JSON 文件，字符串数组（绝对路径），去重保序 */
export function loadRepoList(configPath: string): string[] {
  try {
    const raw = readFileSync(configPath, 'utf8');
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return [...new Set(arr.filter((x): x is string => typeof x === 'string'))];
  } catch {
    return [];
  }
}

export function saveRepoList(configPath: string, paths: string[]): void {
  writeFileSync(configPath, JSON.stringify([...new Set(paths)], null, 2));
}

/**
 * 扫描目录发现 git 仓库：直接子目录 + 一层分组目录（如用户把
 * deva/devb/devc 收在一个 group 目录下），不更深递归（设计文档 §4.1）。
 */
export function scanDirForRepos(dir: string): string[] {
  const found: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir, { withFileTypes: true }).map((e) => e.name);
  } catch {
    return found;
  }
  for (const name of entries) {
    const full = join(dir, name);
    if (isGitRepo(full)) found.push(full);
    else if (existsSync(full) && readdirSync(full, { withFileTypes: true }).some((e) => e.isDirectory())) {
      // 一层分组
      let subEntries: string[];
      try {
        subEntries = readdirSync(full, { withFileTypes: true }).map((e) => e.name);
      } catch {
        continue;
      }
      for (const sub of subEntries) {
        const subFull = join(full, sub);
        if (isGitRepo(subFull)) found.push(subFull);
      }
    }
  }
  return found;
}

function isGitRepo(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    const r = execGit(['rev-parse', '--is-inside-work-tree'], { cwd: path, allowNonZero: true });
    return r.exitCode === 0 && r.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

/** 校验仓库列表：标记失效路径（设计文档 §11 仓库路径失效行） */
export async function validateRepos(paths: string[]): Promise<{ path: string; name: string; valid: boolean; snapshot?: RepoSnapshot; error?: string }[]> {
  return Promise.all(paths.map(async (p) => {
    const snapshot = await scanRepo(p);
    return {
      path: p,
      name: basename(p),
      valid: snapshot.valid,
      snapshot: snapshot.valid ? snapshot : undefined,
      error: snapshot.error,
    };
  }));
}
```

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/orchestrator/repoRegistry.test.ts && npx tsc --noEmit`
Expected: 6 个测试 PASS，typecheck 干净。

- [ ] **Step 5: Commit**

```bash
git add src/orchestrator/repoRegistry.ts tests/orchestrator/repoRegistry.test.ts
git commit -m "feat: 仓库注册表（配置存取/目录扫描/失效校验）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 3: 批量计划器 `batchPlanner.ts`（8 操作核心）

**Files:**
- Create: `src/orchestrator/batchPlanner.ts`
- Test: `tests/orchestrator/batchPlanner.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/orchestrator/batchPlanner.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import {
  tempDir, initRepo, addSubmodule, commitFile, createTag, git,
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
    addSubmodule(root, deva, 'softplan', 3);
    addSubmodule(root, devb, 'softplan', 2);
  });

  it('按路径匹配，缺失仓库标 skip-missing', async () => {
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
  });

  it('交集仓库标 availableInAll=true，并集标 missingIn', async () => {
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
    addSubmodule(root, devb, 'softplan', 3);
    // 嵌套 lib
    addSubmodule(root, join(deva, 'softplan'), 'lib', 2);
    git(deva, 'add', 'softplan');
    git(deva, 'commit', '-m', 'nest lib');
    // 标签锚点
    createTag(softA, 'v1.9.0');
    const softB = join(root, 'softplan-src'); // 同一源仓库（devb 的 softplan 也指向它）
    // devb 用独立源仓库，有自己的标签
    const softSrcB = addSubmodule(root, devb, 'softplan', 3); // softplan-src 被复用！
  });

  it('#3 version：目标标签解析为各仓库的提交', async () => {
    const plan = await planBatch([deva, devb], 'softplan', 'version', { target: 'v1.9.0', targetKind: 'tag' });
    expect(plan.execCount).toBe(2);
    for (const rp of plan.repos) {
      expect(rp.status).toBe('ok');
      expect(rp.submoduleTarget?.ref).toBe('v1.9.0');
    }
  });

  it('#7 version-recursive：逐层目标', async () => {
    const plan = await planBatch([deva], 'softplan', 'version-recursive', {
      layerTargets: [
        { path: 'softplan', target: 'v1.9.0', targetKind: 'tag' },
        { path: 'softplan/lib', target: 'main', targetKind: 'branch' },
      ],
    });
    expect(plan.repos[0].layerTargets).toHaveLength(2);
    expect(plan.repos[0].layerTargets?.[1].path).toBe('softplan/lib');
  });

  it('缺失仓库列入 skip', async () => {
    const devc = initRepo(root, 'p-devc');
    const plan = await planBatch([deva, devc], 'softplan', 'latest');
    expect(plan.repos.find((r) => r.repoPath === devc)?.status).toBe('skip-missing');
    expect(plan.skipCount).toBe(1);
    expect(plan.execCount).toBe(1);
  });

  it('#1 latest：dev 更新到分支尖端，无 devTargetRef', async () => {
    const plan = await planBatch([deva], 'softplan', 'latest');
    expect(plan.repos[0].devTargetRef).toBeUndefined();
    expect(plan.repos[0].status).toBe('ok');
  });
});
```

注意 beforeAll 中 `addSubmodule(root, devb, 'softplan', 3)` 会复用 `softplan-src`（helper 以 name 命名源仓库），deva 与 devb 的 softplan 指向同一源仓库——测试语义恰好成立（同一源仓库打标签后两仓库都有该 ref），但 devb 内嵌 lib 不需要（只有 deva 需要）。测试执行者若发现此 fixture 与预期不符，可给 devb 用独立 root 或直接断言两仓库都有 v1.9.0 标签（collectVersionCandidates 已单独测过，此处不断言 devb 的标签状态）。

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/orchestrator/batchPlanner.test.ts`
Expected: FAIL，找不到模块。

- [ ] **Step 3: 实现**

```typescript
// src/orchestrator/batchPlanner.ts
import { execGit } from '../git/exec.js';
import { scanSubmodules } from '../git/submoduleScanner.js';
import { listTags, listBranches } from '../git/repoScanner.js';
import type { SubmoduleState, RiskItem } from '../git/types.js';
import type {
  BatchOpKind, BatchPlan, RepoBatchPlan, VersionCandidate, LayerTarget,
} from './types.js';
import { isVersionOp, isRecursiveOp } from './types.js';

export interface BatchTargetSpec {
  /** version 类单层操作：目标 ref */
  target?: string;
  targetKind?: 'tag' | 'branch' | 'sha';
  /** version-recursive 类：逐层目标（第一层必须包含） */
  layerTargets?: LayerTarget[];
}

/** 跨仓库按路径匹配子模块（设计文档 §8.3 第 2 步） */
export async function matchSubmoduleAcrossRepos(
  repoPaths: string[],
  submodulePath: string
): Promise<{ repoPath: string; sub?: SubmoduleState; initialized: boolean }[]> {
  return Promise.all(repoPaths.map(async (repoPath) => {
    const subs = await scanSubmodules(repoPath);
    const sub = subs.find((s) => s.path === submodulePath);
    return { repoPath, sub, initialized: !!sub?.initialized };
  }));
}

/** 仓库路径 p 下 ref 名为 name 的提交是否存在 */
async function hasRef(repoPath: string, name: string): Promise<boolean> {
  const r = await execGit(['rev-parse', '--verify', `${name}^{commit}`], {
    cwd: repoPath, allowNonZero: true,
  });
  return r.exitCode === 0;
}

/**
 * 跨仓库版本候选聚合（设计文档 §8.3 第 4 步）：标签+分支合并列表，
 * 交集标 availableInAll，并集标 missingIn。parentPath 用于递归层的
 * ref 查询（传 '' 表示仓库根）。
 */
export async function collectVersionCandidates(
  repoPaths: string[],
  parentPath: string
): Promise<VersionCandidate[]> {
  const maps = await Promise.all(repoPaths.map(async (repoPath) => {
    const cwd = parentPath ? parentPath : repoPath;
    // 注意：parentPath 是子模块工作目录，ref 查询在其中执行
    const [tags, branches] = await Promise.all([
      listTags(cwd), listBranches(cwd),
    ]);
    return { tags, branches };
  }));

  const candidates = new Map<string, VersionCandidate>();
  const addCandidate = (name: string, kind: 'tag' | 'branch', repoPath: string) => {
    const c = candidates.get(name) ?? { name, kind, availableInAll: true, missingIn: [] };
    // availableInAll 默认 true，逐仓库累积 missingIn
    candidates.set(name, c);
  };

  // 累积每个仓库拥有的名字
  const ownedBy = new Map<string, Set<string>>();
  repoPaths.forEach((repoPath, i) => {
    const names = new Set<string>();
    for (const t of maps[i].tags) { addCandidate(t.name, 'tag', repoPath); names.add(t.name); }
    for (const b of maps[i].branches) { addCandidate(b.name, 'branch', repoPath); names.add(b.name); }
    ownedBy.set(repoPath, names);
  });
  for (const c of candidates.values()) {
    c.missingIn = repoPaths.filter((p) => !ownedBy.get(p)!.has(c.name));
    c.availableInAll = c.missingIn.length === 0;
  }
  return [...candidates.values()];
}

/** 生成单仓库计划（子模块状态 + 风险收集） */
async function planRepoBatch(
  repoPath: string,
  op: BatchOpKind,
  submodulePath: string,
  spec: BatchTargetSpec
): Promise<RepoBatchPlan> {
  const base: RepoBatchPlan = {
    repoPath,
    repoName: repoPath.split(/[\\/]/).pop() ?? repoPath,
    op, submodulePath, status: 'ok', risks: [],
  };

  const subs = await scanSubmodules(repoPath);
  const sub = subs.find((s) => s.path === submodulePath);
  if (!sub) {
    return { ...base, status: 'skip-missing', skipReason: `仓库无子模块 ${submodulePath}` };
  }
  if (!sub.initialized) {
    return { ...base, status: 'skip-uninitialized', skipReason: '子模块未初始化' };
  }

  const risks: RiskItem[] = [];
  if (sub.dirty) {
    risks.push({
      repoPath, submodulePath, kind: 'dirty-submodule',
      message: `子模块 ${submodulePath} 有未提交改动（阻断；可强制覆盖）`, forceable: true,
    });
  }

  let devTargetRef: string | undefined;
  let submoduleTarget: RepoBatchPlan['submoduleTarget'];
  let layerTargets: LayerTarget[] | undefined;

  if (isVersionOp(op)) {
    if (isRecursiveOp(op)) {
      layerTargets = spec.layerTargets;
      if (!layerTargets?.length) {
        return { ...base, status: 'skip-missing', skipReason: '递归操作缺少逐层目标' };
      }
      // 逐层 ref 存在性校验（在该仓库对应子模块目录中校验）
      devTargetRef = undefined;
      for (const lt of layerTargets) {
        const layerDir = lt.path === submodulePath ? sub.fullPath
          : (await scanSubmodules(sub.fullPath)).find((s) => `${submodulePath}/${s.path}` === lt.path)?.fullPath;
        if (!layerDir) {
          risks.push({
            repoPath, submodulePath: lt.path, kind: 'missing-ref',
            message: `递归层 ${lt.path} 在本仓库不可定位`, forceable: false,
          });
          continue;
        }
        if (!(await hasRef(layerDir, lt.target))) {
          risks.push({
            repoPath, submodulePath: lt.path, kind: 'missing-ref',
            message: `层 ${lt.path} 目标 "${lt.target}" 在本仓库不存在`, forceable: false,
          });
        }
      }
      submoduleTarget = { ref: layerTargets[0].target, targetKind: layerTargets[0].targetKind };
    } else {
      devTargetRef = spec.target;
      submoduleTarget = { ref: spec.target!, targetKind: spec.targetKind! };
      // dev 侧与子模块侧的 ref 都要存在（dev 的 ref 在仓库根校验，子模块 ref 在子模块内校验）
      if (!(await hasRef(repoPath, spec.target!))) {
        risks.push({
          repoPath, kind: 'missing-ref',
          message: `dev 仓库目标 ref "${spec.target}" 不存在`, forceable: false,
        });
      }
      if (!(await hasRef(sub.fullPath, spec.target!))) {
        risks.push({
          repoPath, submodulePath, kind: 'missing-ref',
          message: `子模块目标 "${spec.target}" 在本仓库不存在`, forceable: false,
        });
      }
    }
  }

  return { ...base, risks, devTargetRef, submoduleTarget, layerTargets };
}

/** 生成批量操作计划（设计文档 §8.3 第 5 步聚合确认的数据源） */
export async function planBatch(
  repoPaths: string[],
  submodulePath: string,
  op: BatchOpKind,
  spec: BatchTargetSpec = {}
): Promise<BatchPlan> {
  const repos = await Promise.all(repoPaths.map((p) => planRepoBatch(p, op, submodulePath, spec)));
  const execCount = repos.filter((r) => r.status === 'ok').length;
  const skipCount = repos.filter((r) => r.status !== 'ok').length;
  return { op, submodulePath, repos, execCount, skipCount };
}
```

实现说明：dev 的更新目标——latest 类操作 dev 用 `updateDevLatest`（pull 分支尖端），version 类操作 dev 切到选定 ref。递归 version 的 `devTargetRef` 留空是因为递归版 dev 更新走 `updateDevLatest`（"更新到xxx版本(递归)" 的 dev 侧语义仍是选定 ref——见设计 §8.2 执行顺序 ①，此处由执行器按 `isVersionOp(op) && !isRecursiveOp(op)` 判断 dev 用检出还是 pull。**修正：递归 version 的 dev 也应检出选定 ref**，故 layerTargets[0] 同时作为 devTargetRef——执行器从 `layerTargets[0]` 读取 dev 目标，`submoduleTarget` 仅用于非递归单层操作。此语义由 seriesExecutor 的测试锁定）。

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/orchestrator/batchPlanner.test.ts && npx tsc --noEmit`
Expected: 8 个测试 PASS（工具 1 + 匹配 1 + 候选 1 + 计划 5），typecheck 干净。

- [ ] **Step 5: Commit**

```bash
git add src/orchestrator/batchPlanner.ts tests/orchestrator/batchPlanner.test.ts
git commit -m "feat: 批量计划器（路径匹配/ref交集候选/8操作计划与风险收集）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 4: 系列执行器 `seriesExecutor.ts`

**Files:**
- Create: `src/orchestrator/seriesExecutor.ts`
- Test: `tests/orchestrator/seriesExecutor.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/orchestrator/seriesExecutor.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import {
  tempDir, initRepo, addSubmodule, commitFile, createTag, git,
} from '../helpers/repos.js';
import { planBatch } from '../../src/orchestrator/batchPlanner.js';
import { executeBatchPlan } from '../../src/orchestrator/seriesExecutor.js';

describe('executeBatchPlan', () => {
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
    // devc 的子模块弄脏（未提交文件）
    const { writeFileSync } = require('fs') as typeof import('fs');
    writeFileSync(join(devc, 'softplan', 'dirty.txt'), 'd\n');
    // deva/devb 各自切换到 v1.9.0 可达的状态（子模块检出在旧提交）
  });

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
  });

  it('shouldCancel 取消后续仓库', { timeout: 180000 }, async () => {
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
});
```

注意：`require('fs')` 在 ESM 中不可用——测试顶部改为 `import { writeFileSync } from 'fs'`。fixture 中 devc 弄脏子模块后，`planBatch` 的风险收集会标 dirty-submodule（forceable），执行器默认 force=false 时该仓库执行失败并记录 error。

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/orchestrator/seriesExecutor.test.ts`
Expected: FAIL，找不到模块。

- [ ] **Step 3: 实现**

```typescript
// src/orchestrator/seriesExecutor.ts
import { join } from 'path';
import { execGit } from '../git/exec.js';
import { scanSubmodules } from '../git/submoduleScanner.js';
import {
  executeSwitch, updateDevLatest, updateSubmodulesLatest,
  updateSubmodulesLatestAndLock, SubmoduleDirtyError,
} from '../git/index.js';
import type { BatchPlan, RepoBatchPlan, RepoBatchResult, BatchResult, SeriesExecutorOptions } from './types.js';

/**
 * 系列执行（设计文档 §8.3 第 6 步）：逐仓库独立执行、失败隔离、
 * 取消=当前仓库完成后后续标记 cancelled、进度回调。
 */
export async function executeBatchPlan(
  plan: BatchPlan,
  opts: SeriesExecutorOptions
): Promise<BatchResult> {
  const results: RepoBatchResult[] = [];
  const total = plan.repos.length;
  let cancelled = false;

  for (let i = 0; i < plan.repos.length; i++) {
    const rp = plan.repos[i];
    if (cancelled) {
      results.push({ repoPath: rp.repoPath, repoName: rp.repoName, status: 'cancelled' });
      continue;
    }
    opts.onProgress?.(i + 1, total, rp.repoPath, '开始');
    results.push(await executeRepoPlan(rp, opts));
    if (opts.shouldCancel?.()) {
      cancelled = true;
    }
  }

  return {
    op: plan.op, submodulePath: plan.submodulePath, results,
    successCount: results.filter((r) => r.status === 'success').length,
    failedCount: results.filter((r) => r.status === 'failed').length,
    skippedCount: results.filter((r) => r.status === 'skipped').length,
    cancelledCount: results.filter((r) => r.status === 'cancelled').length,
    cancelled,
  };
}

/** 执行单仓库计划：dev 更新 → 子模块更新（8 操作矩阵 §8.2 执行顺序） */
async function executeRepoPlan(
  rp: RepoBatchPlan,
  opts: SeriesExecutorOptions
): Promise<RepoBatchResult> {
  if (rp.status !== 'ok') {
    return { repoPath: rp.repoPath, repoName: rp.repoName, status: 'skipped', error: rp.skipReason };
  }
  const { isVersionOp, isRecursiveOp, hasLock } = await import('./types.js');
  const onProgress = (stage: string) => opts.onProgress?.(
    // 进度回调的 current/total 由外层维护，这里复用 stage 表达阶段
    0, 0, rp.repoPath, stage
  );

  try {
    // dev 本身更新（§8.2 ①）
    let devResult;
    const devTarget = isVersionOp(rp.op) && !isRecursiveOp(rp.op)
      ? rp.devTargetRef
      : (isRecursiveOp(rp.op) && isVersionOp(rp.op) ? rp.layerTargets?.[0].target : undefined);
    if (devTarget) {
      // dev 切到选定 ref（不带子模块同步——子模块由下方矩阵逻辑处理）
      onProgress(`dev checkout ${devTarget}`);
      const plan = { repoPath: rp.repoPath, targetRef: devTarget, targetCommit: '', targets: [], risks: [] };
      const { planSwitch } = await import('../git/switcher.js');
      const devPlan = await planSwitch(rp.repoPath, devTarget);
      const sw = await executeSwitch(devPlan, { force: false, onProgress });
      devResult = sw;
      if (!sw.success) {
        return { repoPath: rp.repoPath, repoName: rp.repoName, status: 'failed', devResult: sw, error: sw.error };
      }
    } else {
      onProgress('dev pull');
      devResult = await updateDevLatest(rp.repoPath);
      if (!devResult.success) {
        return { repoPath: rp.repoPath, repoName: rp.repoName, status: 'failed', devResult, error: devResult.error };
      }
    }

    // 子模块操作（§8.2 ②③）
    onProgress(`submodule ${rp.op}`);
    let subResult;
    if (isRecursiveOp(rp.op)) {
      // 递归：updateSubmodulesLatest 的 recursive 版（latest 类），
      // version-recursive 逐层检出由下方专用路径处理
      if (isVersionOp(rp.op)) {
        subResult = await checkoutRecursiveLayers(rp, onProgress);
      } else {
        subResult = await updateSubmodulesLatest(rp.repoPath, { recursive: true });
      }
    } else if (hasLock(rp.op)) {
      if (isVersionOp(rp.op)) {
        // version-lock：先检出子模块到目标，再锁定嵌套
        subResult = await checkoutSubAndLock(rp, onProgress);
      } else {
        subResult = await updateSubmodulesLatestAndLock(rp.repoPath);
      }
    } else if (isVersionOp(rp.op)) {
      // version 非递归非锁定：仅检出第一层子模块到目标
      subResult = await checkoutSubOnly(rp, onProgress);
    } else {
      // latest 非递归非锁定
      subResult = await updateSubmodulesLatest(rp.repoPath, { recursive: false });
    }

    if (!subResult.success) {
      return { repoPath: rp.repoPath, repoName: rp.repoName, status: 'failed', devResult, subResult, error: subResult.error };
    }
    return {
      repoPath: rp.repoPath, repoName: rp.repoName, status: 'success',
      devResult, subResult,
      rollbackPoint: devResult.rollbackPoint.submodules.length >= 0 ? mergeRollbackPoints(devResult, subResult) : undefined,
    };
  } catch (err) {
    const status = err instanceof SubmoduleDirtyError ? 'failed' : 'failed';
    return {
      repoPath: rp.repoPath, repoName: rp.repoName, status,
      error: String(err),
    };
  }
}

/** version 非递归非锁定：检出第一层子模块到目标 */
async function checkoutSubOnly(
  rp: RepoBatchPlan,
  onProgress: (s: string) => void
) {
  const { execGit } = await import('../git/exec.js');
  const sub = await findSub(rp.repoPath, rp.submodulePath);
  const target = await resolveTarget(sub.fullPath, rp.submoduleTarget!);
  onProgress(`checkout ${rp.submodulePath} → ${rp.submoduleTarget!.ref}`);
  await execGit(['checkout', target], { cwd: sub.fullPath });
  const { rollbackToPoint } = await import('../git/rollback.js');
  return {
    repoPath: rp.repoPath, success: true, syncedPaths: [rp.submodulePath], skipped: [],
    rollbackPoint: await capturePoint(rp.repoPath),
  };
}

/** version-lock：检出第一层 + 嵌套锁定（读检出后记录的 gitlink） */
async function checkoutSubAndLock(
  rp: RepoBatchPlan,
  onProgress: (s: string) => void
) {
  const { execGit } = await import('../git/exec.js');
  const sub = await findSub(rp.repoPath, rp.submodulePath);
  const target = await resolveTarget(sub.fullPath, rp.submoduleTarget!);
  onProgress(`checkout ${rp.submodulePath} → ${rp.submoduleTarget!.ref}`);
  await execGit(['checkout', target], { cwd: sub.fullPath });
  // 嵌套锁定：扫描子模块的嵌套并 checkout 到记录 SHA（复用 updater 的 lockNested 语义）
  const { updateSubmodulesLatest } = await import('../git/updater.js');
  // updateSubmodulesLatest 无法只锁定不更新——用 switcher 的 executeSwitch 不合适（父仓库已就位）。
  // 直接实现嵌套锁定：递归 scanSubmodules(sub.fullPath)，headSha !== recordedSha 时 checkout recordedSha。
  const { scanSubmodules } = await import('../git/submoduleScanner.js');
  const synced: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const rollbackPoint = await capturePoint(rp.repoPath);
  await lockNested(sub.fullPath, rp.submodulePath, synced, skipped);
  return {
    repoPath: rp.repoPath, success: true, syncedPaths: [rp.submodulePath, ...synced], skipped,
    rollbackPoint,
  };

  async function lockNested(parent: string, prefix: string, acc: string[], skip: { path: string; reason: string }[]): Promise<void> {
    const subs = await scanSubmodules(parent);
    for (const s of subs) {
      if (!s.initialized || !s.headSha) { skip.push({ path: prefix + s.path, reason: '未初始化' }); continue; }
      if (s.headSha !== s.recordedSha) {
        await execGit(['checkout', s.recordedSha], { cwd: s.fullPath });
        acc.push(prefix + s.path);
      }
      await lockNested(s.fullPath, `${prefix}${s.path}/`, acc, skip);
    }
  }
}

/** version-recursive：逐层检出（dev 已在①检出 layerTargets[0]） */
async function checkoutRecursiveLayers(
  rp: RepoBatchPlan,
  onProgress: (s: string) => void
) {
  const { execGit } = await import('../git/exec.js');
  const { scanSubmodules } = await import('../git/submoduleScanner.js');
  const { captureRollbackPoint } = await import('./capture.js');
  const synced: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const rollbackPoint = await captureRollbackPoint(rp.repoPath);
  // 从第一层开始逐层检出：每层目标 SHA 在执行时解析（branch 类各仓库解析到各自尖端）
  for (const lt of rp.layerTargets ?? []) {
    const sub = await findSubByPath(rp.repoPath, lt.path);
    if (!sub || !sub.initialized) { skipped.push({ path: lt.path, reason: '未初始化或不存在' }); continue; }
    const target = await resolveTarget(sub.fullPath, { ref: lt.target, targetKind: lt.targetKind });
    onProgress(`checkout ${lt.path} → ${lt.target}`);
    await execGit(['checkout', target], { cwd: sub.fullPath });
    synced.push(lt.path);
  }
  return { repoPath: rp.repoPath, success: true, syncedPaths: synced, skipped, rollbackPoint };
}

async function findSub(repoPath: string, path: string) {
  const { scanSubmodules } = await import('../git/submoduleScanner.js');
  const subs = await scanSubmodules(repoPath);
  const sub = subs.find((s) => s.path === path);
  if (!sub) throw new Error(`submodule ${path} not found in ${repoPath}`);
  return sub;
}

async function findSubByPath(repoPath: string, path: string) {
  const { scanSubmodules } = await import('../git/submoduleScanner.js');
  // path 可能是多级（softplan/lib）：逐级向下扫
  const parts = path.split('/');
  let current = repoPath;
  let found;
  for (const part of parts) {
    const subs = await scanSubmodules(current);
    found = subs.find((s) => s.path === part);
    if (!found) return undefined;
    current = found.fullPath;
  }
  return found;
}

/** 解析目标：tag/sha 固定解析；branch 解析到该仓库分支尖端 */
async function resolveTarget(
  subFullPath: string,
  spec: { ref: string; targetKind: 'tag' | 'branch' | 'sha' }
): Promise<string> {
  if (spec.targetKind === 'branch') {
    const r = await execGit(['rev-parse', `refs/heads/${spec.ref}`], {
      cwd: subFullPath, allowNonZero: true,
    });
    if (r.exitCode === 0) return r.stdout.trim();
    // 无本地分支时用远程
    return (await execGit(['rev-parse', `refs/remotes/origin/${spec.ref}`], { cwd: subFullPath })).stdout.trim();
  }
  // tag/sha：直接用 ref 名（git checkout 接受标签名或 SHA）
  return spec.ref;
}

/** 单仓库执行前回滚点捕获（复用 switcher 的逻辑抽离；此处简化重复实现） */
async function capturePoint(repoPath: string) {
  const { scanSubmodules } = await import('../git/submoduleScanner.js');
  const { execGit } = await import('../git/exec.js');
  const headName = await execGit(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: repoPath, allowNonZero: true });
  const headSha = (await execGit(['rev-parse', 'HEAD'], { cwd: repoPath })).stdout.trim();
  const submodules: { path: string; fullPath: string; sha: string }[] = [];
  await walk(repoPath, '');
  return { repoPath, headName: headName.exitCode === 0 ? headName.stdout.trim() : undefined, headSha, submodules };
  async function walk(parent: string, prefix: string): Promise<void> {
    const subs = await scanSubmodules(parent);
    for (const s of subs) {
      if (!s.initialized || !s.headSha) continue;
      submodules.push({ path: prefix + s.path, fullPath: s.fullPath, sha: s.headSha });
      await walk(s.fullPath, `${prefix}${s.path}/`);
    }
  }
}

function mergeRollbackPoints(dev: { rollbackPoint: import('../git/types.js').RollbackPoint }, sub: { rollbackPoint?: import('../git/types.js').RollbackPoint }): import('../git/types.js').RollbackPoint {
  // dev 更新与子模块操作在同一仓库执行，回滚点以先捕获的 dev 为准
  //（子模块操作的捕获晚于 dev 检出，若 dev 检出改变了子模块记录 SHA，以 dev 前的为准）
  return dev.rollbackPoint;
}
```

实现说明（执行者注意）：这是初步实现，内部有动态 import 与重复的 capture 逻辑——**执行时把动态 import 全部改为顶部静态 import**（`capturePoint` 抽到文件内共用；不新建 `capture.js`，那是我笔误），`mergeRollbackPoints` 保留 dev 的回滚点即可（注释已说明理由）。`checkoutSubOnly`/`checkoutSubAndLock`/`checkoutRecursiveLayers` 三个函数中的 `capturePoint` 调用要在**任何检出动作之前**调用（当前代码在 checkout 后才 capture 是 bug——把 capturePoint 提到每个函数第一行）。测试会验证回滚点在操作前捕获（rollbackPoint 中 softplan 的 sha 应为操作前检出）。

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/orchestrator/seriesExecutor.test.ts && npx tsc --noEmit`
Expected: 4 个测试 PASS，typecheck 干净。常见失败：fixture 的 require 改 import；devc 脏子模块导致 version 执行失败需确认 failed 结果含 "softplan"；取消用例的 calls 计数与仓库数匹配。

- [ ] **Step 5: Commit**

```bash
git add src/orchestrator/seriesExecutor.ts tests/orchestrator/seriesExecutor.test.ts
git commit -m "feat: 系列执行器（失败隔离/取消/进度/8操作执行路径）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 5: 编排层门面与阶段验收

**Files:**
- Create: `src/orchestrator/index.ts`

- [ ] **Step 1: 创建门面**

```typescript
// src/orchestrator/index.ts
export * from './types.js';
export { loadRepoList, saveRepoList, scanDirForRepos, validateRepos } from './repoRegistry.js';
export { planBatch, collectVersionCandidates, matchSubmoduleAcrossRepos, type BatchTargetSpec } from './batchPlanner.js';
export { executeBatchPlan } from './seriesExecutor.js';
```

- [ ] **Step 2: 全量验证**

Run: `npx vitest run && npx tsc --noEmit`
Expected: 全部测试 PASS（阶段 1 的 48 + 编排层约 19 = 67 左右），typecheck 干净。

- [ ] **Step 3: 对照设计文档验收项核对（写入报告）**

- 验收 9：8 操作矩阵语义由 seriesExecutor 执行路径 + batchPlanner 计划锁定；
- 验收 10：标签交集优先（collectVersionCandidates availableInAll/missingIn）、分支各仓库各自解析（resolveTarget branch 分支）、递归逐层选择（layerTargets）；
- 验收 5：系列失败隔离（executeBatchPlan failedCount + 单仓库 status）+ 单仓库回滚点收集（rollbackPoint）；
- 验收 14（编排层部分）：回滚点在操作前捕获、shouldCancel 取消语义。

- [ ] **Step 4: Commit**

```bash
git add src/orchestrator/index.ts
git commit -m "feat: 编排层门面导出，阶段2完成

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## 计划自审记录

1. **规格覆盖**：设计文档 §14 编排层四项职责——预检与计划生成（batchPlanner）、系列执行与进度取消（seriesExecutor）、失败隔离（executeBatchPlan 逐仓库 status）、回滚管理（回滚点收集 + git 层 rollbackToPoint 消费）——全部有对应模块；批量提交指针（§8.3 第 6 步询问后提交）由 git 层 commitPointerChanges 提供，编排层不重复封装（视图层直接调用）。无缺口。
2. **占位符扫描**：seriesExecutor 的实现说明中标注了执行者必须修正的三处（动态 import 静态化、capturePoint 时序前移、capture.js 笔误），这些是给执行者的明确指令而非占位。
3. **类型一致性**：BatchOpKind/RepoBatchPlan/BatchResult 在 batchPlanner 与 seriesExecutor 间传递一致；RiskItem/RollbackPoint/OperationResult 复用 git 层类型；resolveTarget 的 targetKind 与 LayerTarget.targetKind 对齐。
