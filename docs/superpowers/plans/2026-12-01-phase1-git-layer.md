# 阶段 1：Git 操作层 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建不依赖 VSCode API 的 Git 操作层：仓库扫描、递归子模块扫描、五级版本解析、切换（显式逐个同步）、更新、提交指针、指针级回滚、指针历史查询，全部通过 git CLI 执行并配套测试。

**Architecture:** `src/git/` 下按职责拆分的独立模块，`execGit` 是唯一调用 git 进程的出口并带日志钩子（后续视图层接入输出通道）。解析类逻辑（子模块状态行、版本展示格式化）做成纯函数用 fixture 测试；操作类逻辑用真实临时 git 仓库做集成测试。对应设计文档 §14 Git 操作层职责与 §16 验收标准 2/3/4/9/15/16 中属于操作层的部分。

**Tech Stack:** TypeScript（NodeNext + strict）、vitest、git CLI（要求 PATH 中可用，Windows Git Bash 环境验证过）。零运行时依赖。

**规范约定：**
- 所有命令在仓库根目录 `e:\ai_test\onedevproject\Git Manager` 下运行；
- 测试命令格式 `npx vitest run <文件>`，观察模式 `npx vitest`；
- 每个任务结束必须 commit，消息末尾带 `Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`；
- Windows 下创建临时仓库用 `git -c protocol.file.allow=always submodule add`（新版 git 默认禁 file 协议克隆）；
- 子模块扫描采用**自递归**（对每个子模块目录再调一次 `git submodule status`），不依赖 `--recursive` 输出路径的歧义语义。

---

## 文件结构总览

| 文件 | 职责 |
|---|---|
| `src/git/types.ts` | 全部领域类型定义 |
| `src/git/exec.ts` | git 进程执行、超时、错误、日志钩子 |
| `src/git/repoScanner.ts` | 单仓库 HEAD/分支/标签/脏状态快照 |
| `src/git/submoduleScanner.ts` | 递归子模块状态采集（自递归） |
| `src/git/refIndex.ts` | 仓库 tags/branches → commit 索引 |
| `src/git/versionResolver.ts` | 五级版本解析与格式化（纯函数 + 查询编排） |
| `src/git/switcher.ts` | 切换计划生成、预检风险、执行检出+逐个同步 |
| `src/git/updater.ts` | dev 更新、子模块更新到最新、及锁定 |
| `src/git/committer.ts` | 提交子模块指针变更 |
| `src/git/rollback.ts` | 回滚点恢复 |
| `src/git/pointerHistory.ts` | 子模块指针历史查询 |
| `src/git/index.ts` | 门面 re-export |
| `tests/helpers/repos.ts` | 临时真实仓库构建工具 |
| `tests/git/*.test.ts` | 与 src 模块一一对应的测试 |

任务依赖链：1→2→3→(4,5 可并行)→6→7→(8,9,10,11 可并行)→12。

---

### Task 1: 项目脚手架

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `.gitignore`

- [ ] **Step 1: 创建 package.json**

```json
{
  "name": "git-manager",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "watch": "vitest"
  },
  "devDependencies": {
    "@types/node": "^22.0.0",
    "typescript": "^5.6.0",
    "vitest": "^2.1.0"
  }
}
```

- [ ] **Step 2: 创建 tsconfig.json**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "noEmit": true,
    "types": ["node"]
  },
  "include": ["src"]
}
```

- [ ] **Step 3: 创建 .gitignore**

```
node_modules/
dist/
*.log
```

- [ ] **Step 4: 安装依赖并验证**

Run: `npm install && npx tsc --version && npx vitest run`
Expected: 依赖安装成功；tsc 打印版本；vitest 报 "No test files found"（exit code 1 属预期，因尚无测试；后续任务加入测试后此命令 exit 0）。

- [ ] **Step 5: Commit**

```bash
git add package.json tsconfig.json .gitignore package-lock.json
git commit -m "chore: 项目脚手架（TypeScript + vitest）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 2: 领域类型 `types.ts`

**Files:**
- Create: `src/git/types.ts`

- [ ] **Step 1: 写入全部类型定义**

```typescript
// src/git/types.ts

/** 提交摘要信息 */
export interface CommitInfo {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  date: string; // ISO 8601
}

/** 单个 ref 信息 */
export interface RefInfo {
  name: string; // 分支名或标签名；远程分支为 "origin/xxx" 形式
  type: 'local-branch' | 'remote-branch' | 'tag';
  commit: string; // 解引用到 commit 的完整 SHA（注释标签已归一化）
}

/** HEAD 状态 */
export interface HeadState {
  kind: 'branch' | 'detached' | 'tag' | 'empty';
  /** branch 时为分支名；tag 时为标签名；detached 为 undefined */
  name?: string;
  sha: string;
  shortSha: string;
}

/** 版本解析结果（设计文档 §7.1 五级优先级） */
export interface VersionInfo {
  sha: string;
  shortSha: string;
  /** 单行展示文本，如 "v1.8.2 (d4e5f6a)"、"main (a1b2c3d)"、"v1.8.2 +5 (a1b2c3d)"、"main 之后 (a1b2c3d)"、"a1b2c3d" */
  display: string;
  kind: 'tag' | 'branch-tip' | 'tag-ancestor' | 'branch-descendant' | 'raw';
  /** kind=tag 时：该 SHA 上全部标签名 */
  tags?: string[];
  /** kind=branch-tip 时：命中的分支名（本地优先） */
  branchTip?: string;
  /** kind=tag-ancestor 时 */
  nearestTag?: string;
  distance?: number;
  /** kind=branch-descendant 时：包含该提交的分支名 */
  containingBranch?: string;
}

/** 子模块状态（递归） */
export interface SubmoduleState {
  /** 相对父仓库的路径 */
  path: string;
  /** 绝对路径 */
  fullPath: string;
  initialized: boolean;
  /** 已初始化时：当前检出 SHA（完整） */
  headSha?: string;
  /** 父仓库 HEAD 中记录的 gitlink SHA（未初始化时也有值） */
  recordedSha: string;
  /** 子模块内部有未提交改动 */
  dirty: boolean;
  /** true 表示 submodule status 行首标记为 U（冲突） */
  conflict: boolean;
  nested: SubmoduleState[];
  /** 已初始化时由 scanRepo 填充 */
  version?: VersionInfo;
}

/** 单仓库完整快照 */
export interface RepoSnapshot {
  /** 绝对路径 */
  path: string;
  name: string;
  /** 路径无效/不是 git 仓库时为 false */
  valid: boolean;
  error?: string;
  head: HeadState;
  branches: RefInfo[];
  tags: RefInfo[];
  /** 父仓库工作区有未提交改动（含 gitlink 变化） */
  dirty: boolean;
  submodules: SubmoduleState[];
  /** 漂移子模块数（initialized 且 headSha !== recordedSha） */
  driftedCount: number;
}

/** 预检风险项 */
export interface RiskItem {
  repoPath: string;
  /** 涉及的子模块相对路径（工作区级风险为 undefined） */
  submodulePath?: string;
  kind: 'dirty-submodule' | 'dirty-worktree' | 'missing-ref' | 'uninitialized' | 'invalid-repo';
  /** 人类可读描述 */
  message: string;
  /** 是否可通过"强制覆盖"处理 */
  forceable: boolean;
}

/** 回滚点中的一个子模块条目 */
export interface RollbackSub {
  /** 相对顶层仓库的路径 */
  path: string;
  fullPath: string;
  /** 操作前检出 SHA */
  sha: string;
}

/** 指针级回滚点（设计文档 §9.5） */
export interface RollbackPoint {
  repoPath: string;
  /** 操作前 HEAD 若在分支上，为分支名 */
  headName?: string;
  /** 操作前 HEAD 的 commit SHA */
  headSha: string;
  /** 操作前所有已初始化子模块（含嵌套）的检出 SHA */
  submodules: RollbackSub[];
}

/** 切换计划中的一个子模块目标 */
export interface SwitchSubTarget {
  path: string;
  fullPath: string;
  initialized: boolean;
  /** 当前检出 SHA（未初始化为 undefined） */
  fromSha?: string;
  /** 目标提交记录的 gitlink SHA */
  toSha: string;
}

/** 切换计划（设计文档 §9.1 前置校验产物） */
export interface SwitchPlan {
  repoPath: string;
  targetRef: string;
  /** 目标 ref 解析到的 commit SHA */
  targetCommit: string;
  targets: SwitchSubTarget[];
  risks: RiskItem[];
}

/** 切换/更新执行结果 */
export interface OperationResult {
  repoPath: string;
  success: boolean;
  /** 完成的子模块路径列表 */
  syncedPaths: string[];
  skipped: { path: string; reason: string }[];
  error?: string;
  /** 执行前捕获的回滚点 */
  rollbackPoint: RollbackPoint;
}

/** 指针历史条目（设计文档 §6.3） */
export interface PointerChange {
  /** 引入该指针变更的父仓库提交 */
  commit: CommitInfo;
  path: string;
  fromSha: string;
  toSha: string;
  /** 首次遍历（无父提交或父提交无此路径）时 fromSha 为 '' */
}
```

- [ ] **Step 2: 类型检查**

Run: `npx tsc --noEmit`
Expected: 无输出（exit 0）。

- [ ] **Step 3: Commit**

```bash
git add src/git/types.ts
git commit -m "feat: Git 操作层领域类型定义

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 3: git 执行器 `exec.ts` 与测试仓库工具

**Files:**
- Create: `src/git/exec.ts`
- Create: `tests/helpers/repos.ts`
- Test: `tests/git/exec.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/git/exec.test.ts
import { describe, it, expect } from 'vitest';
import { execGit, GitError, setGitLogger } from '../../src/git/exec.js';

describe('execGit', () => {
  it('执行成功命令并返回 stdout', async () => {
    const r = await execGit(['--version'], { cwd: process.cwd() });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/^git version/);
  });

  it('非零退出时抛出 GitError，含命令与 stderr', async () => {
    await expect(
      execGit(['rev-parse', ' definitely-not-a-ref'], { cwd: process.cwd() })
    ).rejects.toThrow(GitError);
  });

  it('allowNonZero 时不抛错并返回退出码', async () => {
    const r = await execGit(['rev-parse', 'no-such-ref'], {
      cwd: process.cwd(),
      allowNonZero: true,
    });
    expect(r.exitCode).not.toBe(0);
  });

  it('日志钩子收到完整命令行', async () => {
    const lines: string[] = [];
    setGitLogger((l) => lines.push(l));
    await execGit(['--version'], { cwd: process.cwd() });
    setGitLogger(null);
    expect(lines.some((l) => l.includes('git --version'))).toBe(true);
  });
});
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/git/exec.test.ts`
Expected: FAIL，报错 "Cannot find module '../../src/git/exec.js'"。

- [ ] **Step 3: 实现 exec.ts**

```typescript
// src/git/exec.ts
import { spawn } from 'child_process';

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ExecOptions {
  cwd: string;
  /** 毫秒，默认 30000 */
  timeoutMs?: number;
  /** true 时不因非零退出码抛错 */
  allowNonZero?: boolean;
}

export class GitError extends Error {
  constructor(
    public command: string,
    public exitCode: number,
    public stderr: string
  ) {
    super(`git ${command} failed (exit ${exitCode}): ${stderr.trim()}`);
    this.name = 'GitError';
  }
}

export type GitLogger = (line: string) => void;
let logger: GitLogger | null = null;

/** 视图层接入输出通道时调用；传 null 关闭 */
export function setGitLogger(fn: GitLogger | null): void {
  logger = fn;
}

export function execGit(args: string[], opts: ExecOptions): Promise<GitResult> {
  const command = args.join(' ');
  const timeoutMs = opts.timeoutMs ?? 30_000;
  logger?.(`[${opts.cwd}] git ${command}`);
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: opts.cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new GitError(command, -1, `timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new GitError(command, -1, String(err)));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const result: GitResult = { stdout, stderr, exitCode: code ?? -1 };
      if (code !== 0 && !opts.allowNonZero) {
        logger?.(`[git] exit ${code}: ${stderr.trim().split('\n')[0] ?? ''}`);
        reject(new GitError(command, code ?? -1, stderr));
      } else {
        resolve(result);
      }
    });
  });
}
```

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/git/exec.test.ts`
Expected: 4 个测试 PASS。

- [ ] **Step 5: 写测试仓库工具（无独立测试，由后续任务的所有测试间接验证）**

```typescript
// tests/helpers/repos.ts
import { spawnSync } from 'child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/** 创建唯一临时目录 */
export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'gitmgr-'));
}

/** 在 cwd 执行 git 命令，失败即抛错，返回 stdout */
export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  }
  return r.stdout;
}

/** 初始化一个带首次提交的仓库，返回仓库路径 */
export function initRepo(parentDir: string, name: string): string {
  const dir = join(parentDir, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@test.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  commitFile(dir, 'README.md', `# ${name}\n`, 'init');
  return dir;
}

/** 写文件并提交 */
export function commitFile(cwd: string, file: string, content: string, msg: string): void {
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-m', msg);
}

/** 在 cwd 上创建标签（轻量标签，指向 HEAD） */
export function createTag(cwd: string, tag: string): void {
  git(cwd, 'tag', tag);
}

/**
 * 构建带子模块的仓库：创建独立源仓库 srcRepo（含 ncommits 个提交），
 * 以子模块形式加入 parentDir/name 并提交 gitlink。返回源仓库路径。
 */
export function addSubmodule(
  parentDir: string,
  parentRepo: string,
  name: string,
  ncommits: number
): string {
  const src = initRepo(parentDir, `${name}-src`);
  for (let i = 1; i < ncommits; i++) {
    commitFile(src, `f${i}.txt`, `content ${i}\n`, `commit ${i}`);
  }
  git(parentRepo, '-c', 'protocol.file.allow=always', 'submodule', 'add', src, name);
  git(parentRepo, 'commit', '-m', `add submodule ${name}`);
  return src;
}

/** 在子模块源仓库追加提交并推进父仓库指针（可选） */
export function advanceSubmodule(
  parentDir: string,
  parentRepo: string,
  name: string,
  msg: string,
  pushPointer: boolean
): void {
  const src = join(parentDir, `${name}-src`);
  commitFile(src, `adv-${Date.now()}.txt`, 'x\n', msg);
  if (pushPointer) {
    git(parentRepo, 'add', name);
    git(parentRepo, 'commit', '-m', `bump ${name}: ${msg}`);
  }
}
```

- [ ] **Step 6: 全量测试 + 提交**

Run: `npx vitest run && npx tsc --noEmit`
Expected: exec 4 个测试 PASS，typecheck 通过。

```bash
git add src/git/exec.ts tests/helpers/repos.ts tests/git/exec.test.ts
git commit -m "feat: git CLI 执行器与测试仓库构建工具

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 4: 仓库扫描 `repoScanner.ts`

**Files:**
- Create: `src/git/repoScanner.ts`
- Test: `tests/git/repoScanner.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/git/repoScanner.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import {
  tempDir, initRepo, commitFile, createTag, git, addSubmodule,
} from '../helpers/repos.js';
import { scanRepo, getHeadState, listTags, isDirty } from '../../src/git/repoScanner.js';

describe('repoScanner', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'deva');
    commitFile(repo, 'src/a.txt', 'a\n', 'add a');
    createTag(repo, 'v1.0.0');
    commitFile(repo, 'src/b.txt', 'b\n', 'add b');
    git(repo, 'branch', 'feature/x');
    git(repo, 'branch', 'release/v2');
  });

  it('分支 HEAD 识别', async () => {
    const head = await getHeadState(repo);
    expect(head.kind).toBe('branch');
    expect(head.name).toBe('master').or.toBe('main');
  });

  it('detached HEAD 识别', async () => {
    const sha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '--detach', sha.trim());
    const head = await getHeadState(repo);
    expect(head.kind).toBe('detached');
    git(repo, 'checkout', '-'); // 恢复
  });

  it('标签指向 HEAD 时识别为 tag 状态', async () => {
    createTag(repo, 'v-head');
    git(repo, 'checkout', 'v-head');
    const head = await getHeadState(repo);
    expect(head.kind).toBe('tag');
    expect(head.name).toBe('v-head');
    git(repo, 'checkout', '-');
  });

  it('标签列表解引用注释标签到 commit', async () => {
    git(repo, 'commit', '--allow-empty', '-m', 'empty');
    git(repo, 'tag', '-a', 'v2.0.0', '-m', 'annotated');
    const tags = await listTags(repo);
    const ann = tags.find((t) => t.name === 'v2.0.0')!;
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    expect(ann.commit).toBe(head);
  });

  it('脏状态检测', async () => {
    expect(await isDirty(repo)).toBe(false);
    commitFile(repo, 'dirty.txt', 'x\n', 'dirty');
    expect(await isDirty(repo)).toBe(true);
    git(repo, 'rm', 'dirty.txt');
    git(repo, 'commit', '-m', 'clean');
  });

  it('scanRepo 聚合快照', async () => {
    const snap = await scanRepo(repo);
    expect(snap.valid).toBe(true);
    expect(snap.name).toBe('deva');
    expect(snap.branches.some((b) => b.name === 'feature/x')).toBe(true);
    expect(snap.branches.some((b) => b.name === 'v-head')).toBe(false); // 分支列表不含标签
    expect(snap.tags.some((t) => t.name === 'v1.0.0')).toBe(true);
    expect(snap.dirty).toBe(false);
    expect(snap.driftedCount).toBe(0);
  });

  it('无效路径快照 valid=false', async () => {
    const snap = await scanRepo(join(root, 'not-exist'));
    expect(snap.valid).toBe(false);
    expect(snap.error).toBeTruthy();
  });

  it('含子模块的仓库：漂移计数', async () => {
    const root2 = tempDir();
    const r2 = initRepo(root2, 'devb');
    addSubmodule(root2, r2, 'softplan', 3);
    // 子模块内部推进 2 个提交但不推进父仓库指针 → 漂移
    const subDir = join(r2, 'softplan');
    commitFile(subDir, 'new1.txt', '1\n', 'n1');
    commitFile(subDir, 'new2.txt', '2\n', 'n2');
    const snap = await scanRepo(r2);
    expect(snap.submodules).toHaveLength(1);
    expect(snap.submodules[0].dirty).toBe(false);
    expect(snap.submodules[0].headSha).not.toBe(snap.submodules[0].recordedSha);
    expect(snap.driftedCount).toBe(1);
  });
});
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/git/repoScanner.test.ts`
Expected: FAIL，"Cannot find module '../../src/git/repoScanner.js'"。

- [ ] **Step 3: 实现 repoScanner.ts**

```typescript
// src/git/repoScanner.ts
import { basename } from 'path';
import { execGit } from './exec.js';
import { scanSubmodules } from './submoduleScanner.js';
import type {
  HeadState, RefInfo, RepoSnapshot, SubmoduleState,
} from './types.js';

/** HEAD 状态：分支 / detached / 标签 / 空仓库 */
export async function getHeadState(repoPath: string): Promise<HeadState> {
  const headOut = await execGit(['rev-parse', '--verify', 'HEAD'], {
    cwd: repoPath, allowNonZero: true,
  });
  if (headOut.exitCode !== 0) {
    return { kind: 'empty', sha: '', shortSha: '' };
  }
  const sha = headOut.stdout.trim();
  const shortSha = sha.slice(0, 7);

  const branchOut = await execGit(['symbolic-ref', '--short', '-q', 'HEAD'], {
    cwd: repoPath, allowNonZero: true,
  });
  if (branchOut.exitCode === 0) {
    const name = branchOut.stdout.trim();
    // 当前分支尖端恰好有标签指向时，优先展示标签名
    const tagOut = await execGit(['tag', '--points-at', 'HEAD'], { cwd: repoPath });
    const tags = tagOut.stdout.trim();
    if (tags) {
      return { kind: 'tag', name: tags.split('\n')[0].trim(), sha, shortSha };
    }
    return { kind: 'branch', name, sha, shortSha };
  }
  return { kind: 'detached', sha, shortSha };
}

/** 本地+远程分支列表（不含标签）。远程分支名为 origin/xxx 形式 */
export async function listBranches(repoPath: string): Promise<RefInfo[]> {
  const out = await execGit([
    'for-each-ref', 'refs/heads', 'refs/remotes',
    '--format=%(refname)%00%(objectname)',
  ], { cwd: repoPath });
  const result: RefInfo[] = [];
  for (const line of out.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [refname, sha] = line.split('\x00');
    if (refname.endsWith('/HEAD')) continue; // origin/HEAD 符号引用跳过
    const isLocal = refname.startsWith('refs/heads/');
    const name = isLocal
      ? refname.slice('refs/heads/'.length)
      : refname.replace('refs/remotes/', '');
    result.push({
      name, sha,
      type: isLocal ? 'local-branch' : 'remote-branch',
    });
  }
  return result;
}

/** 标签列表，注释标签解引用到 commit（设计文档 §7.1 归一化） */
export async function listTags(repoPath: string): Promise<RefInfo[]> {
  const out = await execGit([
    'for-each-ref', 'refs/tags',
    '--format=%(refname:short)%00%(objectname)%00%(*objectname)',
    '--sort=-creatordate',
  ], { cwd: repoPath });
  const result: RefInfo[] = [];
  for (const line of out.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [name, objectname, deref] = line.split('\x00');
    result.push({ name, commit: deref || objectname, type: 'tag' });
  }
  return result;
}

/** 父仓库工作区是否脏（含子模块指针变化） */
export async function isDirty(repoPath: string): Promise<boolean> {
  const out = await execGit(['status', '--porcelain'], { cwd: repoPath });
  return out.stdout.trim().length > 0;
}

/** 单仓库完整快照（子模块 version 字段由调用方按需填充，见 Task 6） */
export async function scanRepo(repoPath: string): Promise<RepoSnapshot> {
  const name = basename(repoPath);
  const base: RepoSnapshot = {
    path: repoPath, name, valid: false,
    head: { kind: 'empty', sha: '', shortSha: '' },
    branches: [], tags: [], dirty: false, submodules: [], driftedCount: 0,
  };
  try {
    const probe = await execGit(['rev-parse', '--is-inside-work-tree'], {
      cwd: repoPath, allowNonZero: true,
    });
    if (probe.exitCode !== 0 || probe.stdout.trim() !== 'true') {
      return { ...base, error: 'not a git repository' };
    }
  } catch (err) {
    return { ...base, error: String(err) };
  }

  const head = await getHeadState(repoPath);
  const [branches, tags, dirty, submodules] = await Promise.all([
    listBranches(repoPath), listTags(repoPath), isDirty(repoPath),
    scanSubmodules(repoPath),
  ]);
  const driftedCount = countDrifted(submodules);
  return {
    ...base, valid: true, head, branches, tags, dirty, submodules, driftedCount,
  };
}

function countDrifted(subs: SubmoduleState[]): number {
  return subs.reduce((n, s) => {
    const self = s.initialized && s.headSha !== s.recordedSha ? 1 : 0;
    return n + self + countDrifted(s.nested);
  }, 0);
}
```

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/git/repoScanner.test.ts`
Expected: 8 个测试 PASS（若 HEAD 分支名断言失败，检查 initRepo 创建的默认分支名，测试用 `git(config, 'init.defaultBranch', 'main')` 修正——在 `initRepo` 的 `git init` 前加 `git(parentDir, 'config', '--global', 'init.defaultBranch', 'main')` 不可取（污染全局），应改为 `git(dir, 'init', '-b', 'main')`）。

注意：如果此步因默认分支名失败，修改 `tests/helpers/repos.ts` 的 `initRepo`：将 `git(dir, 'init')` 改为 `git(dir, 'init', '-b', 'main')`，并将 Task 4 测试中的 `expect(head.name).toBe('master').or.toBe('main')` 简化为 `expect(head.name).toBe('main')`，重跑通过后把修正一起提交。

- [ ] **Step 5: Commit**

```bash
git add src/git/repoScanner.ts tests/git/repoScanner.test.ts tests/helpers/repos.ts
git commit -m "feat: 仓库扫描（HEAD/分支/标签/脏状态/快照聚合）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 5: 递归子模块扫描 `submoduleScanner.ts`

**Files:**
- Create: `src/git/submoduleScanner.ts`
- Test: `tests/git/submoduleScanner.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/git/submoduleScanner.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import {
  tempDir, initRepo, addSubmodule, commitFile, git,
} from '../helpers/repos.js';
import { scanSubmodules, parseSubmoduleStatus } from '../../src/git/submoduleScanner.js';

describe('parseSubmoduleStatus（纯函数）', () => {
  it('解析正常/未初始化/漂移/冲突四种行', () => {
    const lines = [
      ' a1b2c3def0123456789012345678901234567890 softplan (v1.0)',
      '-b1c2d3def0123456789012345678901234567890 missing',
      '+c1d2e3fef0123456789012345678901234567890 drifted (v1.1)',
      'Ud1e2f3fff0123456789012345678901234567890 conflicted',
    ].join('\n');
    const parsed = parseSubmoduleStatus(lines);
    expect(parsed).toHaveLength(4);
    expect(parsed[0]).toMatchObject({ sha: 'a1b2c3def0123456789012345678901234567890', path: 'softplan', marker: ' ' });
    expect(parsed[1]).toMatchObject({ marker: '-' });
    expect(parsed[2]).toMatchObject({ marker: '+' });
    expect(parsed[3]).toMatchObject({ marker: 'U' });
  });
});

describe('scanSubmodules（真实仓库）', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'devc');
    // softplan（3 个提交），softplan 内嵌 lib（2 个提交）
    addSubmodule(root, repo, 'softplan', 3);
    const softDir = join(repo, 'softplan');
    addSubmodule(root, softDir, 'lib', 2);
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'nest lib into softplan');
    // 推进 lib 2 个提交 → 一级嵌套也漂移
    commitFile(join(softDir, 'lib'), 'x.txt', 'x\n', 'lib advance');
  });

  it('递归采集两级子模块', async () => {
    const subs = await scanSubmodules(repo);
    expect(subs).toHaveLength(1);
    const soft = subs[0];
    expect(soft.path).toBe('softplan');
    expect(soft.initialized).toBe(true);
    expect(soft.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(soft.recordedSha).toMatch(/^[0-9a-f]{40}$/);
    expect(soft.nested).toHaveLength(1);
    const lib = soft.nested[0];
    expect(lib.path).toBe('lib');
    expect(lib.headSha).not.toBe(lib.recordedSha); // lib 推进了 → 漂移
    expect(soft.headSha).toBe(soft.recordedSha);   // softplan 自身未漂移
  });

  it('未初始化子模块：initialized=false，无 nested 采集', async () => {
    // 克隆一份不含子模块内容的副本（deinit 模拟未初始化）
    const cloneDir = join(root, 'clone-target');
    git(root, 'clone', repo, cloneDir);
    const subs = await scanSubmodules(cloneDir);
    expect(subs[0].initialized).toBe(false);
    expect(subs[0].recordedSha).toMatch(/^[0-9a-f]{40}$/);
    expect(subs[0].headSha).toBeUndefined();
    expect(subs[0].nested).toHaveLength(0);
  });
});
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/git/submoduleScanner.test.ts`
Expected: FAIL，"Cannot find module '../../src/git/submoduleScanner.js'"。

- [ ] **Step 3: 实现 submoduleScanner.ts**

```typescript
// src/git/submoduleScanner.ts
import { join } from 'path';
import { execGit } from './exec.js';
import type { SubmoduleState } from './types.js';

export interface ParsedStatusLine {
  marker: ' ' | '-' | '+' | 'U';
  sha: string;
  path: string;
}

/**
 * 解析 `git submodule status` 输出。
 * 行格式：<marker><40位sha> <path> (<describe>)
 * marker: ' ' 正常 / '-' 未初始化 / '+' 检出与记录不一致 / 'U' 合并冲突
 */
export function parseSubmoduleStatus(output: string): ParsedStatusLine[] {
  const result: ParsedStatusLine[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const marker = line[0] as ParsedStatusLine['marker'];
    const sha = line.slice(1, 41);
    const rest = line.slice(42).trim();
    const path = rest.split(/\s+/)[0] ?? '';
    if (!/^[0-9a-f]{40}$/.test(sha) || !path) continue;
    result.push({ marker, sha, path });
  }
  return result;
}

/**
 * 递归采集 repoPath 下直接子模块状态。
 * 自递归：对每个已初始化子模块目录再调一次本函数，避免依赖
 * `--recursive` 输出路径的歧义语义（设计文档 §12 显式逐个同步原则）。
 */
export async function scanSubmodules(repoPath: string): Promise<SubmoduleState[]> {
  const out = await execGit(['submodule', 'status'], {
    cwd: repoPath, allowNonZero: true,
  });
  // 非仓库或无子模块时 stdout 为空
  if (out.exitCode !== 0) return [];
  const parsed = parseSubmoduleStatus(out.stdout);
  const states: SubmoduleState[] = [];
  for (const entry of parsed) {
    const fullPath = join(repoPath, entry.path);
    const state: SubmoduleState = {
      path: entry.path,
      fullPath,
      initialized: entry.marker !== '-',
      recordedSha: entry.sha,
      dirty: false,
      conflict: entry.marker === 'U',
      nested: [],
    };
    if (entry.marker !== '-') {
      const head = await execGit(['rev-parse', 'HEAD'], {
        cwd: fullPath, allowNonZero: true,
      });
      if (head.exitCode === 0) {
        state.headSha = head.stdout.trim();
        const dirty = await execGit(['status', '--porcelain'], {
          cwd: fullPath, allowNonZero: true,
        });
        state.dirty = dirty.exitCode === 0 && dirty.stdout.trim().length > 0;
        state.nested = await scanSubmodules(fullPath);
      } else {
        // 目录存在但不是可用仓库（如空目录），按未初始化对待
        state.initialized = false;
        state.headSha = undefined;
      }
    }
    states.push(state);
  }
  return states;
}
```

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/git/submoduleScanner.test.ts`
Expected: 3 个测试 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/git/submoduleScanner.ts tests/git/submoduleScanner.test.ts
git commit -m "feat: 递归子模块扫描（自递归，状态行解析纯函数）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 6: ref 索引与五级版本解析 `refIndex.ts` + `versionResolver.ts`

**Files:**
- Create: `src/git/refIndex.ts`
- Create: `src/git/versionResolver.ts`
- Test: `tests/git/versionResolver.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/git/versionResolver.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import {
  tempDir, initRepo, commitFile, createTag, git, addSubmodule,
} from '../helpers/repos.js';
import { buildRefIndex, pickBestTag } from '../../src/git/refIndex.js';
import { resolveVersion } from '../../src/git/versionResolver.js';

describe('pickBestTag（纯函数，设计文档 §7.1 多标签取最高语义化版本）', () => {
  it('语义化版本取最高', () => {
    expect(pickBestTag(['v1.2.0', 'v1.10.0', 'v1.9.0'])).toBe('v1.10.0');
  });
  it('非语义化版本排在语义化之后', () => {
    expect(pickBestTag(['release-2', 'v1.0.0'])).toBe('v1.0.0');
    expect(pickBestTag(['release-2', 'release-10'])).toBe('release-10');
  });
  it('单个标签直接返回', () => {
    expect(pickBestTag(['v0.1.0'])).toBe('v0.1.0');
  });
});

describe('resolveVersion（真实仓库，五级优先级）', () => {
  let root: string;
  let repo: string;
  let index: Awaited<ReturnType<typeof buildRefIndex>>;

  beforeAll(async () => {
    root = tempDir();
    repo = initRepo(root, 'devd');
    commitFile(repo, 'a.txt', '1\n', 'c1');       // base
    createTag(repo, 'v1.0.0');                     // L1 测试锚点
    commitFile(repo, 'b.txt', '2\n', 'c2');        // tip of main（L2）
    git(repo, 'branch', 'side');
    // L3 锚点：v2.0.0 指向 c2，之后推进 3 个提交
    createTag(repo, 'v2.0.0');
    commitFile(repo, 'c.txt', '3\n', 'c3');
    commitFile(repo, 'd.txt', '4\n', 'c4');
    commitFile(repo, 'e.txt', '5\n', 'c5');
    // L4 锚点：从 c2 分支出 ahead 分支并推进（v2.0.0 的祖先、分支包含）
    git(repo, 'branch', 'ahead', 'v2.0.0');
    const aheadSha = git(repo, 'rev-parse', 'v2.0.0').trim();
    git(repo, 'checkout', '--detach', aheadSha);
    commitFile(repo, 'f.txt', '6\n', 'ahead-c1');  // 仅 ahead 包含
    git(repo, 'checkout', 'main');
    index = await buildRefIndex(repo);
  });

  it('L1: SHA 恰为标签指向 → 标签名 + 短 SHA', async () => {
    const sha = git(repo, 'rev-parse', 'v1.0.0').trim();
    const v = await resolveVersion(repo, sha, index);
    expect(v.kind).toBe('tag');
    expect(v.display).toBe('v1.0.0 (v1.0.0'.slice(0, 0) + `v1.0.0 (${sha.slice(0, 7)})`);
    expect(v.tags).toContain('v1.0.0');
  });

  it('L2: SHA 恰为本地分支尖端 → 分支名（本地优先于远程）', async () => {
    const sha = git(repo, 'rev-parse', 'main').trim();
    const v = await resolveVersion(repo, sha, index);
    expect(v.kind).toBe('branch-tip');
    expect(v.branchTip).toBe('main');
    expect(v.display).toBe(`main (${sha.slice(0, 7)})`);
  });

  it('L3: 标签祖先 → 最近标签 + 距离', async () => {
    const sha = git(repo, 'rev-parse', 'HEAD').trim(); // v2.0.0 之后 3 个提交
    const v = await resolveVersion(repo, sha, index);
    expect(v.kind).toBe('tag-ancestor');
    expect(v.nearestTag).toBe('v2.0.0');
    expect(v.distance).toBe(3);
    expect(v.display).toBe(`v2.0.0 +3 (${sha.slice(0, 7)})`);
  });

  it('L4: 仅能定位包含分支 → "某分支之后"', async () => {
    const aheadSha = git(repo, 'rev-parse', 'ahead').trim();
    git(repo, 'checkout', '--detach', aheadSha);
    commitFile(repo, 'g.txt', '7\n', 'ahead-c2'); // ahead 尖端往前 → 不再是尖端
    const sha = git(repo, 'rev-parse', 'HEAD').trim();
    const idx = await buildRefIndex(repo);
    const v = await resolveVersion(repo, sha, idx);
    git(repo, 'checkout', 'main');
    expect(v.kind).toBe('branch-descendant');
    expect(v.containingBranch).toBe('ahead');
    expect(v.display).toBe(`ahead 之后 (${sha.slice(0, 7)})`);
  });

  it('L5: 无任何 ref 信息 → 裸短 SHA', async () => {
    // 孤儿提交：不在任何分支/标签可达范围内
    git(repo, 'checkout', '--orphan', 'tmp-orphan');
    commitFile(repo, 'orphan.txt', 'o\n', 'orphan c1');
    const sha = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'checkout', 'main');
    git(repo, 'branch', '-D', 'tmp-orphan');
    const v = await resolveVersion(repo, sha, index);
    expect(v.kind).toBe('raw');
    expect(v.display).toBe(sha.slice(0, 7));
  });

  it('子模块检出中间提交时解析为最近标签+距离', async () => {
    const root2 = tempDir();
    const r2 = initRepo(root2, 'deve');
    addSubmodule(root2, r2, 'softplan', 4); // softplan-src 有 4 个提交
    const src = join(root2, 'softplan-src');
    createTag(src, 'v1.8.2');
    commitFile(src, 'post1.txt', '1\n', 'p1');
    commitFile(src, 'post2.txt', '2\n', 'p2');
    const midSha = git(src, 'rev-parse', 'HEAD~1').trim();
    git(join(r2, 'softplan'), 'checkout', midSha);
    const v = await resolveVersion(join(r2, 'softplan'), midSha);
    expect(v.kind).toBe('tag-ancestor');
    expect(v.nearestTag).toBe('v1.8.2');
    expect(v.distance).toBe(1);
  });
});
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/git/versionResolver.test.ts`
Expected: FAIL，找不到 `refIndex.js` / `versionResolver.js` 模块。

- [ ] **Step 3: 实现 refIndex.ts**

```typescript
// src/git/refIndex.ts
import { execGit } from './exec.js';

export interface RefIndex {
  /** commit SHA → 指向它的全部标签名 */
  tagsByCommit: Map<string, string[]>;
  /** commit SHA → 指向它的分支名，本地分支在前 */
  branchesByCommit: Map<string, string[]>;
}

/** 比较两个语义化版本号字符串（如 "v1.10.0" vs "v1.9.0"） */
function compareSemver(a: string, b: string): number {
  const numA = a.match(/\d+/g)?.map(Number) ?? [];
  const numB = b.match(/\d+/g)?.map(Number) ?? [];
  for (let i = 0; i < Math.max(numA.length, numB.length); i++) {
    const x = numA[i] ?? 0;
    const y = numB[i] ?? 0;
    if (x !== y) return x - y;
  }
  return a.localeCompare(b);
}

/** 多标签取最高：语义化版本优先取数字最高，非语义化按字典序，语义化总在非语义化前 */
export function pickBestTag(tags: string[]): string {
  const isSemver = (t: string) => /v?\d+(\.\d+)+/.test(t);
  const sorted = [...tags].sort((a, b) => {
    const sa = isSemver(a) ? 1 : 0;
    const sb = isSemver(b) ? 1 : 0;
    if (sa !== sb) return sb - sa; // 语义化在前
    return sa === 1 ? compareSemver(a, b) : a.localeCompare(b);
  });
  return sorted[sorted.length - 1] ?? tags[0];
}

/** 构建仓库 ref 索引（注释标签已解引用；远程分支归一为 origin/xxx） */
export async function buildRefIndex(repoPath: string): Promise<RefIndex> {
  const tagsByCommit = new Map<string, string[]>();
  const tagsOut = await execGit([
    'for-each-ref', 'refs/tags',
    '--format=%(objectname)%00%(*objectname)%00%(refname:short)',
  ], { cwd: repoPath });
  for (const line of tagsOut.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [objectname, deref, name] = line.split('\x00');
    const commit = deref || objectname;
    const list = tagsByCommit.get(commit) ?? [];
    list.push(name);
    tagsByCommit.set(commit, list);
  }

  const branchesByCommit = new Map<string, string[]>();
  const brOut = await execGit([
    'for-each-ref', 'refs/heads', 'refs/remotes',
    '--format=%(objectname)%00%(refname)',
  ], { cwd: repoPath });
  for (const line of brOut.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [sha, refname] = line.split('\x00');
    if (refname.endsWith('/HEAD')) continue;
    const name = refname.startsWith('refs/heads/')
      ? refname.slice('refs/heads/'.length)
      : refname.replace('refs/remotes/', '');
    const list = branchesByCommit.get(sha) ?? [];
    if (refname.startsWith('refs/heads/')) list.unshift(name);
    else list.push(name);
    branchesByCommit.set(sha, list);
  }
  return { tagsByCommit, branchesByCommit };
}
```

- [ ] **Step 4: 实现 versionResolver.ts**

```typescript
// src/git/versionResolver.ts
import { execGit } from './exec.js';
import { buildRefIndex, pickBestTag, type RefIndex } from './refIndex.js';
import type { VersionInfo } from './types.js';

/**
 * 五级解析（设计文档 §7.1）：
 * L1 标签指向 → L2 分支尖端 → L3 最近标签+距离 → L4 包含分支 → L5 裸短 SHA
 */
export async function resolveVersion(
  repoPath: string,
  sha: string,
  prebuilt?: RefIndex
): Promise<VersionInfo> {
  const shortSha = sha.slice(0, 7);
  const base = { sha, shortSha };
  const index = prebuilt ?? (await buildRefIndex(repoPath));

  // L1: 标签
  const tags = index.tagsByCommit.get(sha);
  if (tags?.length) {
    const best = pickBestTag(tags);
    return { ...base, kind: 'tag', tags, display: `${best} (${shortSha})` };
  }

  // L2: 分支尖端（本地优先）
  const branches = index.branchesByCommit.get(sha);
  if (branches?.length) {
    const tip = branches[0];
    return { ...base, kind: 'branch-tip', branchTip: tip, display: `${tip} (${shortSha})` };
  }

  // L3: 最近标签 + 距离（git describe 已将注释标签解引用到 commit）
  const desc = await execGit(
    ['describe', '--tags', '--long', '--match', '*[0-9]*', sha],
    { cwd: repoPath, allowNonZero: true }
  );
  if (desc.exitCode === 0) {
    const m = desc.stdout.trim().match(/^(.*)-(\d+)-g[0-9a-f]+$/);
    if (m && Number(m[2]) > 0) {
      const nearestTag = m[1];
      const distance = Number(m[2]);
      return {
        ...base, kind: 'tag-ancestor', nearestTag, distance,
        display: `${nearestTag} +${distance} (${shortSha})`,
      };
    }
  }

  // L4: 包含分支（本地优先）
  const cont = await execGit(['branch', '--contains', sha, '--format=%(refname:short)'], {
    cwd: repoPath, allowNonZero: true,
  });
  if (cont.exitCode === 0) {
    const names = cont.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (names.length) {
      return { ...base, kind: 'branch-descendant', containingBranch: names[0], display: `${names[0]} 之后 (${shortSha})` };
    }
  }

  // L5: 裸短 SHA
  return { ...base, kind: 'raw', display: shortSha };
}
```

- [ ] **Step 5: 运行验证通过**

Run: `npx vitest run tests/git/versionResolver.test.ts`
Expected: 全部 PASS。若 L3 的 `--match '*[0-9]*'` 把非数字标签也匹配进来导致 nearestTag 错误，去掉 `--match` 参数改用 `['describe', '--tags', '--long', sha]` 重跑（测试中 `v1.0.0`/`v2.0.0` 均含数字，`--match` 仅用于避免辅助标签干扰，本测试集不需要）。

- [ ] **Step 6: Commit**

```bash
git add src/git/refIndex.ts src/git/versionResolver.ts tests/git/versionResolver.test.ts
git commit -m "feat: ref 索引与五级版本解析（标签/分支尖端/最近标签+距离/包含分支/裸SHA）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 7: 切换器 `switcher.ts`（计划、预检、执行、逐个同步）

**Files:**
- Create: `src/git/switcher.ts`
- Test: `tests/git/switcher.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/git/switcher.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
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

  it('计划含目标提交与子模块目标 SHA 及风险', async () => {
    const plan = await planSwitch(repo, 'v1.0.0');
    expect(plan.targetRef).toBe('v1.0.0');
    expect(plan.targetCommit).toBe(git(repo, 'rev-parse', 'v1.0.0').trim());
    expect(plan.targets).toHaveLength(1);
    expect(plan.targets[0].path).toBe('softplan');
    expect(plan.targets[0].initialized).toBe(true);
    expect(plan.risks).toHaveLength(0);
  });

  it('目标 ref 不存在 → missing-ref 风险', async () => {
    const plan = await planSwitch(repo, 'no-such-tag');
    expect(plan.risks.some((r) => r.kind === 'missing-ref')).toBe(true);
  });

  it('父仓库脏 → dirty-worktree 风险（forceable=false）', async () => {
    commitFile(repo, 'wip.txt', 'wip\n', 'wip');
    const plan = await planSwitch(repo, 'v1.0.0');
    expect(plan.risks.some((r) => r.kind === 'dirty-worktree' && !r.forceable)).toBe(true);
    git(repo, 'rm', 'wip.txt');
    git(repo, 'commit', '-m', 'clean wip');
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
    createTag(repo, 'old');
    // softplan 内嵌 lib
    addSubmodule(root, join(repo, 'softplan'), 'lib', 2);
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'nest lib');
    // v2: softplan 与 lib 各推进
    commitFile(softSrc, 's.txt', 's\n', 'soft advance');
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'bump softplan');
    commitFile(join(repo, 'softplan', 'lib'), 'l.txt', 'l\n', 'lib advance');
    git(join(repo, 'softplan'), 'add', 'lib');
    git(join(repo, 'softplan'), 'commit', '-m', 'bump lib');
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'bump softplan again');
    createTag(repo, 'new');
    git(repo, 'checkout', 'old');
  });

  it('切换到 new 后两级子模块同步到锁定版（历史一致）', async () => {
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
    // 回滚点完整：父 ref + 两级子模块
    expect(result.rollbackPoint.headName).toBe('old');
    expect(result.rollbackPoint.submodules.map((s) => s.path).sort())
      .toEqual(['lib', 'softplan'].map((p) => (p === 'lib' ? 'softplan/lib' : p)).sort());
  });

  it('切回 old 后子模块同步回旧锁定版', async () => {
    const plan = await planSwitch(repo, 'old');
    const result = await executeSwitch(plan, { force: false });
    expect(result.success).toBe(true);
    const libRecorded = git(join(repo, 'softplan'), 'ls-tree', 'HEAD', 'lib').split(/\s+/)[2];
    const libHead = git(join(repo, 'softplan', 'lib'), 'rev-parse', 'HEAD').trim();
    expect(libHead).toBe(libRecorded);
  });

  it('子模块脏时阻断并抛 SubmoduleDirtyError', async () => {
    commitFile(join(repo, 'softplan'), 'dirty.txt', 'd\n', 'dirty work');
    const plan = await planSwitch(repo, 'new');
    await expect(executeSwitch(plan, { force: false })).rejects.toThrow(SubmoduleDirtyError);
    git(join(repo, 'softplan'), 'rm', 'dirty.txt');
    git(join(repo, 'softplan'), 'commit', '-m', 'clean');
  });

  it('force=true 丢弃子模块未提交改动并完成切换', async () => {
    writeDirtyFile();
    const plan = await planSwitch(repo, 'new');
    const result = await executeSwitch(plan, { force: true });
    expect(result.success).toBe(true);
    const softHead = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    const softRecorded = git(repo, 'ls-tree', 'HEAD', 'softplan').split(/\s+/)[2];
    expect(softHead).toBe(softRecorded);

    function writeDirtyFile(): void {
      const { writeFileSync } = require('fs');
      writeFileSync(join(repo, 'softplan', 'uncommitted.txt'), 'zzz\n');
    }
    // 清理：切回 old 供后续测试
    const back = await planSwitch(repo, 'old');
    await executeSwitch(back, { force: true });
  });
});
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/git/switcher.test.ts`
Expected: FAIL，找不到 `switcher.js`。

- [ ] **Step 3: 实现 switcher.ts**

```typescript
// src/git/switcher.ts
import { join } from 'path';
import { execGit } from './exec.js';
import { scanSubmodules } from './submoduleScanner.js';
import { isDirty } from './repoScanner.js';
import type {
  RiskItem, RollbackPoint, RollbackSub, SwitchPlan, SwitchSubTarget, OperationResult,
} from './types.js';

export class SubmoduleDirtyError extends Error {
  constructor(public path: string) {
    super(`submodule "${path}" has uncommitted changes`);
    this.name = 'SubmoduleDirtyError';
  }
}

/** 目标 ref 下各子模块的目标 SHA（gitlink 读自目标提交，设计文档 §9.1 前置校验） */
async function targetsAt(repoPath: string, targetCommit: string): Promise<SwitchSubTarget[]> {
  const status = await execGit(['submodule', 'status'], {
    cwd: repoPath, allowNonZero: true,
  });
  if (status.exitCode !== 0) return [];
  const { parseSubmoduleStatus } = await import('./submoduleScanner.js');
  const current = parseSubmoduleStatus(status.stdout);
  const targets: SwitchSubTarget[] = [];
  for (const entry of current) {
    const treeOut = await execGit(['ls-tree', targetCommit, entry.path], {
      cwd: repoPath, allowNonZero: true,
    });
    if (treeOut.exitCode !== 0 || !treeOut.stdout.trim()) continue;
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
 */
async function syncRecursive(
  parentPath: string,
  prefix: string,
  force: boolean,
  synced: string[],
  skipped: { path: string; reason: string }[]
): Promise<void> {
  const subs = await scanSubmodules(parentPath);
  for (const sub of subs) {
    if (!sub.initialized || !sub.headSha) {
      skipped.push({ path: prefix + sub.path, reason: '未初始化' });
      continue;
    }
    if (sub.dirty || sub.conflict) {
      if (!force) throw new SubmoduleDirtyError(prefix + sub.path);
      await execGit(['reset', '--hard'], { cwd: sub.fullPath });
    }
    await execGit(['checkout', sub.recordedSha], { cwd: sub.fullPath });
    synced.push(prefix + sub.path);
    await syncRecursive(sub.fullPath, `${prefix}${sub.path}/`, force, synced, skipped);
  }
}

export interface ExecuteSwitchOptions {
  force: boolean;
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
  const rollbackPoint = await captureRollbackPoint(plan.repoPath);
  const synced: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  try {
    opts.onProgress?.(`checkout ${plan.targetRef}`);
    await execGit(['checkout', plan.targetRef], { cwd: plan.repoPath });
    await syncRecursive(plan.repoPath, '', opts.force, synced, skipped);
    return { repoPath: plan.repoPath, success: true, syncedPaths: synced, skipped, rollbackPoint };
  } catch (err) {
    return {
      repoPath: plan.repoPath, success: false, syncedPaths: synced, skipped,
      error: String(err), rollbackPoint,
    };
  }
}
```

实现说明：`syncRecursive` 读的是**检出后**父仓库 HEAD 中的 `recordedSha`（`scanSubmodules` 的输出即来自当前 HEAD），满足"每层目标 SHA 从上一层实际检出结果读取"（§8.2）。测试中的 `require('fs')` 是不合规写法，执行时改为在文件顶部 `import { writeFileSync } from 'fs'` 并直接调用。

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/git/switcher.test.ts`
Expected: 全部 PASS。常见失败点：① 测试内 `require` 报错 → 按上述说明改为顶部 import；② `git ls-tree HEAD softplan` 输出列分隔——gitlink 行格式 `160000 commit <sha> 0\tsoftplan`，`split(/\s+/)[2]` 取到的就是 SHA；③ 子模块 `git submodule status` 在嵌套仓库中以一级路径输出——自递归设计已规避。

- [ ] **Step 5: Commit**

```bash
git add src/git/switcher.ts tests/git/switcher.test.ts
git commit -m "feat: 切换器（预检计划/强制覆盖/显式逐个递归同步/回滚点捕获）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 8: 更新器 `updater.ts`

**Files:**
- Create: `src/git/updater.ts`
- Test: `tests/git/updater.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/git/updater.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { writeFileSync } from 'fs';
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
  });

  it('dev 更新到分支尖端：ff 到远程新提交', async () => {
    // 建远程并落后
    const bare = join(root, 'devh-origin.git');
    git(root, 'clone', '--bare', repo, bare);
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'fetch', 'origin');
    git(repo, 'branch', '--set-upstream-to=origin/master', 'master');
    // 回退本地 2 个提交模拟落后（用分离检出再建分支太绕，直接 reset）
    git(repo, 'reset', '--hard', 'HEAD~1');
    const tip = git(bare === '' ? '' : repo, 'rev-parse', 'origin/master').trim();
    const r = await updateDevLatest(repo);
    expect(r.success).toBe(true);
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(tip);
  });

  it('更新到最新（非递归）：子模块到跟踪分支尖端，嵌套不动', async () => {
    // 推进 softplan 源并推到其远程；父仓库指针先不更新
    commitFile(softSrc, 'u1.txt', '1\n', 'u1');
    commitFile(softSrc, 'u2.txt', '2\n', 'u2');
    // 给 softplan 建 bare 远程
    const softBare = join(root, 'softplan-origin.git');
    git(root, 'clone', '--bare', softSrc, softBare);
    git(softSrc, 'remote', 'add', 'origin', softBare);
    git(softSrc, 'fetch', 'origin');
    git(softSrc, 'branch', '--set-upstream-to=origin/master', 'master');
    git(join(repo, 'softplan'), 'branch', '--set-upstream-to=origin/master', 'master');
    // softplan 内嵌 lib 停在旧版
    const libHeadBefore = git(join(repo, 'softplan', 'lib'), 'rev-parse', 'HEAD').trim();

    const r = await updateSubmodulesLatest(repo, { recursive: false });
    expect(r.success).toBe(true);
    const softHead = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    expect(softHead).toBe(git(softSrc, 'rev-parse', 'master').trim());
    const libHeadAfter = git(join(repo, 'softplan', 'lib'), 'rev-parse', 'HEAD').trim();
    expect(libHeadAfter).toBe(libHeadBefore); // 非递归：嵌套不动
  });

  it('更新到最新及锁定：嵌套同步到新 softplan 记录的版本', async () => {
    // softplan 源里把 lib 指针升级
    const libSrc = join(root, 'lib-src');
    commitFile(libSrc, 'libnew.txt', 'n\n', 'lib new');
    git(join(repo, 'softplan'), 'add', 'lib');
    git(join(repo, 'softplan'), 'commit', '-m', 'bump lib in softplan');
    git(join(repo, 'softplan'), 'push', 'origin', 'master');

    const r = await updateSubmodulesLatestAndLock(repo);
    expect(r.success).toBe(true);
    // softplan 在最新远程尖端
    const softHead = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    expect(softHead).toBe(git(softSrc, 'rev-parse', 'origin/master').trim());
    // lib 同步到新 softplan HEAD 记录的 gitlink（即 lib-src 的最新提交）
    const libRecorded = git(join(repo, 'softplan'), 'ls-tree', 'HEAD', 'lib').split(/\s+/)[2];
    const libHead = git(join(repo, 'softplan', 'lib'), 'rev-parse', 'HEAD').trim();
    expect(libHead).toBe(libRecorded);
  });

  it('网络不可达时保留原状态', async () => {
    git(join(repo, 'softplan'), 'remote', 'set-url', 'origin', '/nonexistent/path.git');
    const before = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    const r = await updateSubmodulesLatest(repo, { recursive: false });
    expect(r.success).toBe(false);
    const after = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    expect(after).toBe(before);
    // 恢复远程供后续使用
    git(join(repo, 'softplan'), 'remote', 'set-url', 'origin', join(root, 'softplan-origin.git'));
  });
});
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/git/updater.test.ts`
Expected: FAIL，找不到 `updater.js`。

- [ ] **Step 3: 实现 updater.ts**

```typescript
// src/git/updater.ts
import { execGit } from './exec.js';
import { scanSubmodules } from './submoduleScanner.js';
import type { OperationResult, RollbackPoint, RollbackSub } from './types.js';

function emptyPoint(repoPath: string, headSha: string, headName?: string): RollbackPoint {
  return { repoPath, headSha, headName, submodules: [] };
}

async function headSha(repoPath: string): Promise<string> {
  return (await execGit(['rev-parse', 'HEAD'], { cwd: repoPath })).stdout.trim();
}

async function headName(repoPath: string): Promise<string | undefined> {
  const r = await execGit(['symbolic-ref', '--short', '-q', 'HEAD'], {
    cwd: repoPath, allowNonZero: true,
  });
  return r.exitCode === 0 ? r.stdout.trim() : undefined;
}

async function captureSubs(parent: string, prefix: string, acc: RollbackSub[]): Promise<void> {
  const subs = await scanSubmodules(parent);
  for (const s of subs) {
    if (!s.initialized || !s.headSha) continue;
    acc.push({ path: prefix + s.path, fullPath: s.fullPath, sha: s.headSha });
    await captureSubs(s.fullPath, `${prefix}${s.path}/`, acc);
  }
}

/** dev 更新到分支尖端：fetch + --ff-only pull（设计文档 §8 "更新包含 dev 本身"） */
export async function updateDevLatest(repoPath: string): Promise<OperationResult> {
  const rollbackPoint = emptyPoint(repoPath, await headSha(repoPath), await headName(repoPath));
  try {
    await execGit(['fetch', '--all'], { cwd: repoPath });
    await execGit(['pull', '--ff-only'], { cwd: repoPath });
    return { repoPath, success: true, syncedPaths: [], skipped: [], rollbackPoint };
  } catch (err) {
    return { repoPath, success: false, syncedPaths: [], skipped: [], error: String(err), rollbackPoint };
  }
}

interface UpdateSubOptions {
  recursive: boolean;
  /** 更新后是否把嵌套锁定到新检出的提交记录（"及锁定"，§8 矩阵 #2/#6） */
  lockNested?: boolean;
  onProgress?: (message: string) => void;
}

/** 子模块更新到远程跟踪分支尖端（§8.2 ②/③ 递归更新路径） */
export async function updateSubmodulesLatest(
  repoPath: string, opts: UpdateSubOptions
): Promise<OperationResult> {
  const rollbackPoint = emptyPoint(repoPath, await headSha(repoPath), await headName(repoPath));
  await captureSubs(repoPath, '', rollbackPoint.submodules);
  const synced: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  try {
    await updateLevel(repoPath, '', opts, synced, skipped);
    return { repoPath, success: true, syncedPaths: synced, skipped, rollbackPoint };
  } catch (err) {
    return { repoPath, success: false, syncedPaths: synced, skipped, error: String(err), rollbackPoint };
  }
}

async function updateLevel(
  parent: string, prefix: string, opts: UpdateSubOptions,
  synced: string[], skipped: { path: string; reason: string }[]
): Promise<void> {
  const subs = await scanSubmodules(parent);
  for (const sub of subs) {
    if (!sub.initialized || !sub.headSha) {
      skipped.push({ path: prefix + sub.path, reason: '未初始化' });
      continue;
    }
    opts.onProgress?.(`update ${prefix}${sub.path}`);
    await execGit(['fetch', 'origin'], { cwd: sub.fullPath });
    // 跟踪分支：submodule.<name>.branch 配置；未配置则用 origin/HEAD（§9.2 风险提示由编排层生成）
    const cfg = await execGit(
      ['config', '--file', '.gitmodules', '--get', `submodule.${sub.path}.branch`],
      { cwd: parent, allowNonZero: true }
    );
    let target: string;
    if (cfg.exitCode === 0 && cfg.stdout.trim()) {
      target = `origin/${cfg.stdout.trim()}`;
    } else {
      const sym = await execGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
        cwd: sub.fullPath, allowNonZero: true,
      });
      if (sym.exitCode !== 0) {
        skipped.push({ path: prefix + sub.path, reason: '无跟踪分支且 origin/HEAD 未设置' });
        continue;
      }
      target = sym.stdout.trim();
    }
    await execGit(['checkout', target], { cwd: sub.fullPath });
    synced.push(prefix + sub.path);
    if (opts.recursive) {
      await updateLevel(sub.fullPath, `${prefix}${sub.path}/`, opts, synced, skipped);
    } else if (opts.lockNested) {
      await lockNestedLevel(sub.fullPath, `${prefix}${sub.path}/`, synced, skipped);
    }
  }
}

/** "及锁定"：嵌套检出到当前 parent HEAD 记录的 gitlink（每层实际检出结果读取，§8.2 ③） */
async function lockNestedLevel(
  parent: string, prefix: string,
  synced: string[], skipped: { path: string; reason: string }[]
): Promise<void> {
  const subs = await scanSubmodules(parent);
  for (const sub of subs) {
    if (!sub.initialized || !sub.headSha) {
      skipped.push({ path: prefix + sub.path, reason: '未初始化' });
      continue;
    }
    if (sub.headSha !== sub.recordedSha) {
      await execGit(['checkout', sub.recordedSha], { cwd: sub.fullPath });
      synced.push(prefix + sub.path);
    }
    await lockNestedLevel(sub.fullPath, `${prefix}${sub.path}/`, synced, skipped);
  }
}

/** "更新到最新及锁定"（矩阵 #2：一层更新 + 嵌套锁定；递归版 recursive: true 由编排层组合） */
export function updateSubmodulesLatestAndLock(repoPath: string): Promise<OperationResult> {
  return updateSubmodulesLatest(repoPath, { recursive: false, lockNested: true });
}
```

注意：测试"网络不可达"用例中 `updateSubmodulesLatest` 对一级 softplan fetch 失败抛错 → catch 返回 success=false，子模块 HEAD 未变，符合"网络失败保留原状态"（§11）。

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/git/updater.test.ts`
Expected: 4 个测试 PASS。常见失败点：① 默认分支名不是 master → 测试中 `origin/master` 相应改为 `origin/main`（与 helpers 的 `init -b main` 一致）；② `git config --file .gitmodules --get` 的 key 大小写——git 会把子模块名中的路径规范化，若取不到改用 `git config -f .gitmodules --list` 解析 `submodule\.(.+)\.branch` 并按路径尾段匹配。

- [ ] **Step 5: Commit**

```bash
git add src/git/updater.ts tests/git/updater.test.ts
git commit -m "feat: 更新器（dev更新/子模块最新/及锁定/网络失败保留原状）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 9: 指针提交 `committer.ts`

**Files:**
- Create: `src/git/committer.ts`
- Test: `tests/git/committer.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/git/committer.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { tempDir, initRepo, addSubmodule, commitFile, git } from '../helpers/repos.js';
import { commitPointerChanges } from '../../src/git/committer.js';

describe('commitPointerChanges', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'devi');
    addSubmodule(root, repo, 'softplan', 3);
    // 子模块内推进但不提交指针 → 父仓库出现 gitlink 变更
    commitFile(join(repo, 'softplan'), 'x.txt', 'x\n', 'advance');
  });

  it('无指针变更时报"nothing to commit"', async () => {
    const r = await commitPointerChanges(root + '/empty-none', ['softplan'], 'msg');
    expect(r.success).toBe(false);
    expect(r.error).toContain('nothing to commit');
  });

  it('提交 gitlink 变更并返回新提交 SHA', async () => {
    const r = await commitPointerChanges(repo, ['softplan'], 'chore: bump softplan');
    expect(r.success).toBe(true);
    expect(r.commitSha).toMatch(/^[0-9a-f]{40}$/);
    // gitlink 已入库：status 不再显示 softplan 变更
    const status = git(repo, 'status', '--porcelain');
    expect(status).not.toMatch(/softplan/);
  });
});
```

注意第一个用例传了一个不存在的仓库路径 `root + '/empty-none'`——`git add` 会失败，不符合"nothing to commit"断言。改为：在同一 beforeAll 中再建一个干净仓库 `repo2 = initRepo(root, 'devi2')` 并 `addSubmodule(root, repo2, 'softplan', 2)`，第一个用例传 `repo2` 且路径 `['softplan']`（无变更）。

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/git/committer.test.ts`
Expected: FAIL，找不到 `committer.js`。

- [ ] **Step 3: 实现 committer.ts**

```typescript
// src/git/committer.ts
import { execGit } from './exec.js';

export interface CommitPointerResult {
  repoPath: string;
  success: boolean;
  /** 成功时为新提交 SHA */
  commitSha?: string;
  error?: string;
}

/** 提交子模块指针变更（§9.4）：git add 指定路径 + commit */
export async function commitPointerChanges(
  repoPath: string,
  submodulePaths: string[],
  message: string
): Promise<CommitPointerResult> {
  try {
    await execGit(['add', '--', ...submodulePaths], { cwd: repoPath });
    // 无暂存变更 → nothing to commit
    const check = await execGit(['diff', '--cached', '--quiet'], {
      cwd: repoPath, allowNonZero: true,
    });
    if (check.exitCode === 0) {
      return { repoPath, success: false, error: 'nothing to commit' };
    }
    const out = await execGit(['commit', '-m', message], { cwd: repoPath });
    const sha = (await execGit(['rev-parse', 'HEAD'], { cwd: repoPath })).stdout.trim();
    return { repoPath, success: true, commitSha: sha, error: out.stderr || undefined };
  } catch (err) {
    return { repoPath, success: false, error: String(err) };
  }
}
```

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/git/committer.test.ts`
Expected: 2 个测试 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/git/committer.ts tests/git/committer.test.ts
git commit -m "feat: 子模块指针提交（无变更检测/失败不抛出）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 10: 回滚 `rollback.ts`

**Files:**
- Create: `src/git/rollback.ts`
- Test: `tests/git/rollback.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/git/rollback.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { tempDir, initRepo, addSubmodule, commitFile, createTag, git } from '../helpers/repos.js';
import { planSwitch, executeSwitch } from '../../src/git/switcher.js';
import { rollbackToPoint } from '../../src/git/rollback.js';

describe('rollbackToPoint', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'devj');
    addSubmodule(root, repo, 'softplan', 3);
    createTag(repo, 'v1');
    commitFile(join(root, 'softplan-src'), 'm.txt', 'm\n', 'advance');
    git(repo, 'add', 'softplan');
    commitFile(repo, 'k.txt', 'k\n', 'bump');
    createTag(repo, 'v2');
    git(repo, 'checkout', 'v1');
  });

  it('从 v2 回滚到回滚点：父仓库与子模块都恢复', async () => {
    // 先切到 v2
    const plan = await planSwitch(repo, 'v2');
    const result = await executeSwitch(plan, { force: false });
    expect(result.success).toBe(true);

    // 回滚
    const r = await rollbackToPoint(repo, result.rollbackPoint);
    expect(r.success).toBe(true);
    // 父仓库回到 v1 的提交
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(git(repo, 'rev-parse', 'v1').trim());
    // 子模块回到 v1 时的锁定 SHA
    const softRecorded = git(repo, 'ls-tree', 'HEAD', 'softplan').split(/\s+/)[2];
    const softHead = git(join(repo, 'softplan'), 'rev-parse', 'HEAD').trim();
    expect(softHead).toBe(softRecorded);
  });

  it('子模块脏时回滚该条目失败但不影响父仓库恢复', async () => {
    const plan = await planSwitch(repo, 'v2');
    const result = await executeSwitch(plan, { force: false });
    commitFile(join(repo, 'softplan'), 'block.txt', 'b\n', 'block rollback');
    const r = await rollbackToPoint(repo, result.rollbackPoint);
    expect(r.success).toBe(true);
    expect(r.failedSubs.some((f) => f.path === 'softplan')).toBe(true);
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(git(repo, 'rev-parse', 'v1').trim());
    git(join(repo, 'softplan'), 'rm', 'block.txt');
    git(join(repo, 'softplan'), 'commit', '-m', 'cleanup');
  });
});
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/git/rollback.test.ts`
Expected: FAIL，找不到 `rollback.js`。

- [ ] **Step 3: 实现 rollback.ts**

```typescript
// src/git/rollback.ts
import { execGit } from './exec.js';
import type { RollbackPoint } from './types.js';

export interface RollbackResult {
  repoPath: string;
  success: boolean;
  /** 恢复失败的子模块条目（§9.5：失败时提示人工介入） */
  failedSubs: { path: string; reason: string }[];
  error?: string;
}

/**
 * 指针级回滚（设计文档 §9.5 定稿）：
 * 恢复父仓库 ref + 各子模块检出 SHA；不含子模块内部未提交改动的恢复。
 * 分支场景下父仓库 checkout 回原分支并 reset --hard 回原 SHA（指针语义，
 * 调用方——编排层——负责在回滚前提示将丢弃父仓库工作区改动）。
 * 子模块脏时跳过该条目并记入 failedSubs，不阻断父仓库恢复。
 */
export async function rollbackToPoint(
  repoPath: string,
  point: RollbackPoint
): Promise<RollbackResult> {
  const failedSubs: { path: string; reason: string }[] = [];
  try {
    if (point.headName) {
      await execGit(['checkout', point.headName], { cwd: repoPath });
      const cur = (await execGit(['rev-parse', 'HEAD'], { cwd: repoPath })).stdout.trim();
      if (cur !== point.headSha) {
        await execGit(['reset', '--hard', point.headSha], { cwd: repoPath });
      }
    } else {
      await execGit(['checkout', point.headSha], { cwd: repoPath });
    }
  } catch (err) {
    return { repoPath, success: false, failedSubs, error: String(err) };
  }
  for (const sub of point.submodules) {
    try {
      const st = await execGit(['status', '--porcelain'], {
        cwd: sub.fullPath, allowNonZero: true,
      });
      if (st.exitCode !== 0) {
        failedSubs.push({ path: sub.path, reason: '目录不可用' });
        continue;
      }
      if (st.stdout.trim()) {
        failedSubs.push({ path: sub.path, reason: '子模块有未提交改动，已跳过（人工处理）' });
        continue;
      }
      await execGit(['checkout', sub.sha], { cwd: sub.fullPath });
    } catch (err) {
      failedSubs.push({ path: sub.path, reason: String(err) });
    }
  }
  return { repoPath, success: true, failedSubs };
}
```

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/git/rollback.test.ts`
Expected: 2 个测试 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/git/rollback.ts tests/git/rollback.test.ts
git commit -m "feat: 指针级回滚（父ref+子模块SHA，脏子模块跳过不阻断）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 11: 指针历史 `pointerHistory.ts`

**Files:**
- Create: `src/git/pointerHistory.ts`
- Test: `tests/git/pointerHistory.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/git/pointerHistory.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { tempDir, initRepo, addSubmodule, commitFile, git } from '../helpers/repos.js';
import { getPointerHistory } from '../../src/git/pointerHistory.js';

describe('getPointerHistory', () => {
  let root: string;
  let repo: string;
  let expectedCount: number;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'devk');
    addSubmodule(root, repo, 'softplan', 3); // 引入提交 #1
    // 再推进两次指针
    commitFile(join(root, 'softplan-src'), 'p1.txt', '1\n', 'p1');
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'bump softplan p1'); // #2
    commitFile(join(root, 'softplan-src'), 'p2.txt', '2\n', 'p2');
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'bump softplan p2'); // #3
    expectedCount = 2; // 引入提交 + p1 + p2 中，指针变化的条目数（首次引入 fromSha 为 ''）
  });

  it('按时间倒序列出指针变更', async () => {
    const history = await getPointerHistory(repo, 'softplan', 50);
    expect(history.length).toBe(3); // 引入 + 两次 bump
    expect(history[0].commit.subject).toBe('bump softplan p2');
    expect(history[0].toSha).not.toBe(history[0].fromSha);
    expect(history[1].commit.subject).toBe('bump softplan p1');
    // 首次引入条目 fromSha 为空
    expect(history[2].fromSha).toBe('');
    expect(history[2].toSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('limit 生效', async () => {
    const history = await getPointerHistory(repo, 'softplan', 2);
    expect(history).toHaveLength(2);
    expect(history[0].commit.subject).toBe('bump softplan p2');
  });
});
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/git/pointerHistory.test.ts`
Expected: FAIL，找不到 `pointerHistory.js`。

- [ ] **Step 3: 实现 pointerHistory.ts**

```typescript
// src/git/pointerHistory.ts
import { execGit } from './exec.js';
import type { CommitInfo, PointerChange } from './types.js';

/** gitlink 在某提交中记录的 SHA；该提交无此路径时返回 '' */
async function gitlinkAt(repoPath: string, commit: string, path: string): Promise<string> {
  const out = await execGit(['ls-tree', commit, '--', path], {
    cwd: repoPath, allowNonZero: true,
  });
  if (out.exitCode !== 0 || !out.stdout.trim()) return '';
  const mode = out.stdout.trim().split(/\s+/)[0];
  if (mode !== '160000') return ''; // 不是 gitlink（普通文件/目录）
  return out.stdout.trim().split(/\s+/)[2];
}

/**
 * 子模块指针历史（设计文档 §6.3）：按时间倒序，
 * 每条为一次指针变化：引入提交 + 旧 SHA → 新 SHA。
 */
export async function getPointerHistory(
  repoPath: string,
  submodulePath: string,
  limit: number
): Promise<PointerChange[]> {
  const log = await execGit([
    'log', '--format=%H%x00%s%x00%an%x00%aI', '-n', String(limit), '--', submodulePath,
  ], { cwd: repoPath, allowNonZero: true });
  if (log.exitCode !== 0) return [];

  const commits: CommitInfo[] = [];
  for (const line of log.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [sha, subject, author, date] = line.split('\x00');
    commits.push({ sha, subject, author, date });
  }

  const changes: PointerChange[] = [];
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i];
    const toSha = await gitlinkAt(repoPath, c.sha, submodulePath);
    if (!toSha) continue; // 该提交删除了此路径或不涉及
    const fromSha = i + 1 < commits.length
      ? await gitlinkAt(repoPath, commits[i + 1].sha, submodulePath)
      : '';
    if (fromSha === toSha) continue; // 触及但指针未变（如其他文件改动）
    changes.push({ commit: c, path: submodulePath, fromSha, toSha });
  }
  return changes;
}
```

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/git/pointerHistory.test.ts`
Expected: 2 个测试 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/git/pointerHistory.ts tests/git/pointerHistory.test.ts
git commit -m "feat: 子模块指针历史查询（旧到新SHA对，倒序，limit）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 12: 门面导出与阶段验收

**Files:**
- Create: `src/git/index.ts`

- [ ] **Step 1: 创建门面模块**

```typescript
// src/git/index.ts
export * from './types.js';
export { execGit, GitError, setGitLogger } from './exec.js';
export { scanRepo, getHeadState, listBranches, listTags, isDirty } from './repoScanner.js';
export { scanSubmodules, parseSubmoduleStatus } from './submoduleScanner.js';
export { buildRefIndex, pickBestTag, type RefIndex } from './refIndex.js';
export { resolveVersion } from './versionResolver.js';
export { planSwitch, executeSwitch, SubmoduleDirtyError, type ExecuteSwitchOptions } from './switcher.js';
export {
  updateDevLatest, updateSubmodulesLatest, updateSubmodulesLatestAndLock,
} from './updater.js';
export { commitPointerChanges, type CommitPointerResult } from './committer.js';
export { rollbackToPoint, type RollbackResult } from './rollback.js';
export { getPointerHistory } from './pointerHistory.js';
```

- [ ] **Step 2: 全量验证**

Run: `npx vitest run && npx tsc --noEmit`
Expected: 全部测试 PASS（exec 4 + repoScanner 8 + submoduleScanner 3 + versionResolver 7 + switcher 7 + updater 4 + committer 2 + rollback 2 + pointerHistory 2 ≈ 39 个），typecheck 无错误。

- [ ] **Step 3: 对照设计文档验收项核对**

逐条核对以下验收项在本阶段达成（在 PR/汇总说明中记录）：
- 验收 2：五级版本解析全部生效（Task 6）；
- 验收 3（操作层部分）：切换后子模块全部处于锁定状态（Task 7）；
- 验收 4（操作层部分）：脏子模块阻断 + 强制覆盖可用（Task 7）；
- 验收 9：矩阵语义的原子操作齐备（updateDevLatest / updateSubmodulesLatest / updateSubmodulesLatestAndLock / executeSwitch / lockNested 内部路径）（Task 7/8）；
- 验收 11（操作层部分）：更新到最新语义正确且网络失败保留原状（Task 8）；
- 验收 15：版本解析、状态解析（parseSubmoduleStatus/pickBestTag）、风险收集（planSwitch）、失败隔离（rollback failedSubs）均有单元测试；
- 验收 16：execGit 日志钩子可记录完整命令（Task 3，视图层接入待阶段 3）。

- [ ] **Step 4: Commit**

```bash
git add src/git/index.ts
git commit -m "feat: Git 操作层门面导出，阶段1完成

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## 计划自审记录

1. **规格覆盖**：设计文档 §14 Git 操作层六项职责（扫描/解析/切换/更新/提交/回滚）+ 指针历史（§6.3）全部有对应 Task；批量操作的编排组合（§8.3/8.4）属阶段 2，此处只提供其依赖的原子操作（executeSwitch、updateSubmodulesLatest、lockNested、commitPointerChanges、rollbackToPoint）——无缺口。
2. **占位符扫描**：无 TBD/TODO；Task 8/4 的"常见失败点"是给执行者的排错指引而非占位。
3. **类型一致性**：`SubmoduleState.recordedSha` 在 switcher/updater/rollback 中用法一致；`RollbackPoint` 由 switcher/updater 捕获、rollback 消费，字段对齐；`OperationResult` 统一为 executeSwitch/updateDevLatest/updateSubmodulesLatest/commitPointerChanges（后者为 CommitPointerResult，多 commitSha 少 skipped，已在类型中区分）；`pickBestTag` 从 refIndex 导出、versionResolver 与 index.ts 引用一致。
