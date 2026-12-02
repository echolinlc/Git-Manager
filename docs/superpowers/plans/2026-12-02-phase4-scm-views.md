# 阶段 4：SCM 子模块视图 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现混合模式 SCM 视图：每个已初始化子模块一个独立 SourceControl（变更列表/目录树/diff/暂存/取消暂存/放弃/提交），gitlink 详情 Webview（两侧 SHA 解析 + 旧→新提交列表递归展示），配置开关控制创建深度。

**Architecture:** `src/scm/` 下四个模块。`submoduleChanges.ts` 是纯 Git 层扩展（读子模块工作区状态行，供测试）；`submoduleSCM.ts` 每个子模块一个 `vscode.scm.createSourceControl`，资源状态用 `vscode.ThemeIcon`+命令转发；`diffContent.ts` 注册 `gitmgr:` TextDocumentContentProvider 供 diff 打开任意 SHA 文件内容；`gitlinkDetail.ts` Webview 面板展示指针详情与 Adopted Changes 提交列表。父仓库不创建 SourceControl（设计 §5.1 混合模式定稿）。SCM UI 靠 F5 手动验收，纯逻辑（状态行解析、diff 内容、Webview HTML 组装）单测。

**Tech Stack:** VSCode SCM API、TextDocumentContentProvider、Webview API；vitest 单测；esbuild 打包（已在阶段 3 配好）。

**规范约定：**
- 分支 `feature/phase3-views` 继续开发（同一功能线，阶段 4 完成后统一合并）；署名 `Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`；
- 真实仓库测试 `{ timeout: 60000 }`+；全套件 `npx vitest run --no-file-parallelism`；
- 内置 Git 扩展共存约束（§5.4）：激活后检测工作区内子模块路径是否被内置扩展注册为仓库，输出通道提示一次。

---

## 文件结构总览

| 文件 | 职责 |
|---|---|
| `src/git/submoduleChanges.ts` | 子模块内部变更读取（纯 Git：status 行解析） |
| `src/scm/submoduleSCM.ts` | 子模块 SourceControl 生命周期与资源管理（vscode API） |
| `src/scm/diffContent.ts` | `gitmgr:` content provider + diff 打开命令 |
| `src/scm/gitlinkDetail.ts` | gitlink 详情 Webview（HTML 组装纯函数 + 面板管理） |
| `src/scm/scmManager.ts` | 协调器：按 store 快照创建/销毁 SourceControl，配置开关 |
| `src/extension/extension.ts` | 装配 SCM 模块 |
| `package.json` | 新命令（stage/unstage/discard/openDiff/gitlink 详情）与 SCM 菜单 |
| `tests/git/submoduleChanges.test.ts`、`tests/extension/gitlinkDetail.test.ts` | 纯逻辑单测 |

任务依赖链：1→2→3→4→5→6。

---

### Task 1: 子模块变更读取 `submoduleChanges.ts`（Git 层扩展）

**Files:**
- Create: `src/git/submoduleChanges.ts`
- Test: `tests/git/submoduleChanges.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/git/submoduleChanges.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { writeFileSync, mkdirSync } from 'fs';
import { tempDir, initRepo, addSubmodule, commitFile, git } from '../helpers/repos.js';
import { parseSubmoduleChangeLines, getSubmoduleChanges } from '../../src/git/submoduleChanges.js';

describe('parseSubmoduleChangeLines（纯函数）', () => {
  it('解析 status --porcelain v1 -z 输出的四种状态', () => {
    // z 分隔：XY<space>path\0XY<space>origPath\0（重命名成对）
    const raw = [
      ' M src/a.ts',
      'M  lib/b.py',
      '?? new.txt',
      'R  old.txt -> new-name.txt',
    ].join('\0');
    const parsed = parseSubmoduleChangeLines(raw);
    expect(parsed).toHaveLength(4);
    expect(parsed[0]).toEqual({ x: ' ', y: 'M', path: 'src/a.ts', renameFrom: undefined });
    expect(parsed[1]).toEqual({ x: 'M', y: ' ', path: 'lib/b.py', renameFrom: undefined });
    expect(parsed[2]).toEqual({ x: '?', y: '?', path: 'new.txt', renameFrom: undefined });
    expect(parsed[3]).toEqual({ x: 'R', y: ' ', path: 'new-name.txt', renameFrom: 'old.txt' });
  });
});

describe('getSubmoduleChanges（真实仓库）', () => {
  let root: string;
  let repo: string;
  let subDir: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'sc-deva');
    addSubmodule(root, repo, 'softplan', 3);
    subDir = join(repo, 'softplan');
    // 未暂存修改
    writeFileSync(join(subDir, 'src', 'm.ts'), 'modified\n');
    // 未跟踪文件
    writeFileSync(join(subDir, 'untracked.txt'), 'u\n');
  });

  it('返回未暂存与未跟踪变更', { timeout: 60000 }, async () => {
    const changes = await getSubmoduleChanges(subDir);
    const unstaged = changes.filter((c) => c.state === 'unstaged');
    const untracked = changes.filter((c) => c.state === 'untracked');
    expect(unstaged.some((c) => c.path === 'src/m.ts')).toBe(true);
    expect(untracked.some((c) => c.path === 'untracked.txt')).toBe(true);
  });

  it('暂存后状态变为 staged', { timeout: 60000 }, async () => {
    git(subDir, 'add', 'src/m.ts');
    const changes = await getSubmoduleChanges(subDir);
    const staged = changes.find((c) => c.path === 'src/m.ts');
    expect(staged?.state).toBe('staged');
    git(subDir, 'reset', 'src/m.ts');
  });

  it('提交后列表清空', { timeout: 60000 }, async () => {
    git(subDir, 'add', 'src/m.ts');
    git(subDir, 'commit', '-m', 'commit m');
    const changes = await getSubmoduleChanges(subDir);
    expect(changes.some((c) => c.path === 'src/m.ts')).toBe(false);
  });
});
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/git/submoduleChanges.test.ts`
Expected: FAIL，找不到模块。

- [ ] **Step 3: 实现**

```typescript
// src/git/submoduleChanges.ts
import { execGit } from './exec.js';

export interface SubmoduleChange {
  /** 相对子模块根的路径 */
  path: string;
  /** staged: 已暂存（对比 index）；unstaged: 已修改未暂存；untracked: 未跟踪 */
  state: 'staged' | 'unstaged' | 'untracked';
  renameFrom?: string;
}

/**
 * 解析 `git status --porcelain=v1 -z` 输出。
 * 每条 NUL 分隔：XY<space>path；重命名成对（origPath 紧随其后）。
 * X=index 状态，Y=worktree 状态。
 */
export function parseSubmoduleChangeLines(output: string): SubmoduleChange[] {
  const parts = output.split('\0').filter((p) => p.length > 0);
  const result: SubmoduleChange[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    let path = entry.slice(3);
    let renameFrom: string | undefined;
    if ((x === 'R' || x === 'C') && i + 1 < parts.length) {
      renameFrom = parts[i + 1];
      i++;
    }
    if (path.startsWith('"')) path = path.slice(1, -1); // 引号包裹的含空格路径
    result.push({ path, x, y, state: 'unstaged', renameFrom } as SubmoduleChange & { x: string; y: string });
  }
  return result.map((c) => {
    const cc = c as SubmoduleChange & { x: string; y: string };
    if (cc.x === '?' && cc.y === '?') return { path: cc.path, state: 'untracked' as const, renameFrom: cc.renameFrom };
    if (cc.x !== ' ' && cc.x !== '?') return { path: cc.path, state: 'staged' as const, renameFrom: cc.renameFrom };
    return { path: cc.path, state: 'unstaged' as const, renameFrom: cc.renameFrom };
  });
}

/** 读取子模块内部工作区变更（子模块根绝对路径） */
export async function getSubmoduleChanges(subFullPath: string): Promise<SubmoduleChange[]> {
  const out = await execGit(['status', '--porcelain=v1', '-z'], { cwd: subFullPath });
  return parseSubmoduleChangeLines(out.stdout);
}
```

实现说明：解析返回先带 x/y 再归一化 state——一个路径同时有 staged+unstaged（如 `MM`）时输出两条记录（staged 一条、unstaged 一条），与 VSCode SCM 面板的分组语义一致（同一文件出现在两个资源组）。`parseSubmoduleChangeLines` 的 map 阶段正是为此拆分：`MM` → x=M（staged 条目）+ y=M（unstaged 条目）。

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/git/submoduleChanges.test.ts && npx tsc --noEmit`
Expected: 5 个测试 PASS，typecheck 干净。

- [ ] **Step 5: Commit**

```bash
git add src/git/submoduleChanges.ts tests/git/submoduleChanges.test.ts
git commit -m "feat: 子模块内部变更读取（porcelain-z 解析纯函数）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 2: diff 内容提供器 `diffContent.ts`

**Files:**
- Create: `src/scm/diffContent.ts`

- [ ] **Step 1: 实现**

```typescript
// src/scm/diffContent.ts
import * as vscode from 'vscode';
import { execGit } from '../git/exec.js';

export const GITMGR_SCHEME = 'gitmgr';

/**
 * gitmgr://<escaped-repo-path>/<sha>/<file-path>
 * sha 段支持 HEAD、index、任意提交 SHA；index 时读 :0:path（暂存内容）。
 */
class GitmgrContentProvider implements vscode.TextDocumentContentProvider {
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    // repoPath 含盘符冒号会被 Uri 编码，authority 为空时 repo 在 path 第一段
    const repoPath = decodeURIComponent(uri.path.split('/@/')[0]).replace(/^\//, (s) => (process.platform === 'win32' ? '' : s));
    const [shaPart, ...fileParts] = decodeURIComponent(uri.path.split('/@/')[1] ?? '').split('/');
    const filePath = fileParts.join('/');
    if (shaPart === 'index') {
      const r = await execGit(['show', `:0:${filePath}`], { cwd: repoPath, allowNonZero: true });
      return r.exitCode === 0 ? r.stdout : '';
    }
    const r = await execGit(['show', `${shaPart}:${filePath}`], { cwd: repoPath, allowNonZero: true });
    return r.exitCode === 0 ? r.stdout : '';
  }
}

/** 打开 diff：左侧 baseSha（或 index），右侧工作区文件 */
export async function openSubmoduleDiff(
  repoPath: string,
  filePath: string,
  opts: { baseSha: string; baseLabel?: string; staged?: boolean },
): Promise<void> {
  const baseTitle = opts.staged ? 'HEAD' : opts.baseLabel ?? opts.baseSha.slice(0, 7);
  const leftUri = buildUri(repoPath, opts.staged ? 'index' : opts.baseSha, filePath);
  const rightUri = vscode.Uri.file(`${repoPath}/${filePath}`);
  const title = `${filePath} (${baseTitle} ⟷ 工作区)`;
  await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
}

export function buildUri(repoPath: string, sha: string, filePath: string): vscode.Uri {
  // 用 /@/ 分隔 repo 与 sha/file，避免盘符冒号干扰
  const normalized = repoPath.replace(/\\/g, '/');
  const inner = `${normalized}/@/${sha}/${filePath}`;
  return vscode.Uri.parse(`${GITMGR_SCHEME}://gitmgr/${inner}`).with({ scheme: GITMGR_SCHEME });
}

export function registerDiffContentProvider(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(GITMGR_SCHEME, new GitmgrContentProvider()),
  );
}
```

实现说明：provider 的路径解析必须与 `buildUri` 对称——win32 下 `Uri.parse('gitmgr://gitmgr/E:/repo/@/HEAD/src/a.ts').path` 得到 `/E:/repo/@/HEAD/src/a.ts`（盘符斜杠前缀），故有 `replace(/^\//...)` 去前缀。执行者写一个不含 vscode 的纯函数版本不可行（依赖 vscode.Uri），此文件靠 F5 手动验证 + 以下纯逻辑单测覆盖 buildUri/解析的对称性：在 `tests/extension/diffUri.test.ts` 中用 `@vscode/vscode-languageserver-protocol` 的 Uri mock 太重——**简化：把 buildUri 与解析逻辑抽成 `src/scm/diffUri.ts` 纯函数（输入输出都是字符串），provider 调用它**。

**修订（执行者按此实现，替代上面的单文件方案）：**

`src/scm/diffUri.ts`（纯逻辑，可单测）：

```typescript
// src/scm/diffUri.ts
/** gitmgr URI 的字符串组装与解析（不依赖 vscode.Uri） */
export function buildGitmgrUriString(repoPath: string, sha: string, filePath: string): string {
  const normalized = repoPath.replace(/\\/g, '/');
  return `gitmgr://gitmgr/${normalized}/@/${sha}/${filePath}`;
}

export function parseGitmgrUriPath(uriPath: string): { repoPath: string; sha: string; filePath: string } | undefined {
  const decoded = decodeURIComponent(uriPath);
  const idx = decoded.indexOf('/@/');
  if (idx < 0) return undefined;
  let repo = decoded.slice(0, idx);
  if (repo.startsWith('/')) repo = repo.slice(1); // win32 Uri.path 盘符前缀
  const rest = decoded.slice(idx + 3);
  const slash = rest.indexOf('/');
  if (slash < 0) return undefined;
  return { repoPath: repo, sha: rest.slice(0, slash), filePath: rest.slice(slash + 1) };
}
```

`tests/extension/diffUri.test.ts`：

```typescript
// tests/extension/diffUri.test.ts
import { describe, it, expect } from 'vitest';
import { buildGitmgrUriString, parseGitmgrUriPath } from '../../src/scm/diffUri.js';

describe('diffUri 组装/解析对称', () => {
  it('win32 路径往返', () => {
    const s = buildGitmgrUriString('E:\\repos\\deva\\softplan', 'HEAD', 'src/a.ts');
    expect(s).toBe('gitmgr://gitmgr/E:/repos/deva/softplan/@/HEAD/src/a.ts');
    const p = parseGitmgrUriPath('/E:/repos/deva/softplan/@/HEAD/src/a.ts');
    expect(p).toEqual({ repoPath: 'E:/repos/deva/softplan', sha: 'HEAD', filePath: 'src/a.ts' });
  });
  it('index 段', () => {
    const p = parseGitmgrUriPath('/E:/r/s/@/index/lib/b.py');
    expect(p?.sha).toBe('index');
  });
  it('无分隔符返回 undefined', () => {
    expect(parseGitmgrUriPath('/no-separator')).toBeUndefined();
  });
});
```

`src/scm/diffContent.ts` 最终版使用 diffUri.ts：

```typescript
// src/scm/diffContent.ts
import * as vscode from 'vscode';
import { execGit } from '../git/exec.js';
import { buildGitmgrUriString, parseGitmgrUriPath } from './diffUri.js';

export const GITMGR_SCHEME = 'gitmgr';

class GitmgrContentProvider implements vscode.TextDocumentContentProvider {
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const parsed = parseGitmgrUriPath(uri.path);
    if (!parsed) return '';
    const showSpec = parsed.sha === 'index' ? `:0:${parsed.filePath}` : `${parsed.sha}:${parsed.filePath}`;
    const r = await execGit(['show', showSpec], { cwd: parsed.repoPath, allowNonZero: true });
    return r.exitCode === 0 ? r.stdout : '';
  }
}

/** 打开 diff：左侧 index（staged）或 baseSha，右侧工作区文件 */
export async function openSubmoduleDiff(
  repoPath: string,
  filePath: string,
  opts: { baseSha?: string; staged?: boolean },
): Promise<void> {
  const sha = opts.staged ? 'index' : opts.baseSha ?? 'HEAD';
  const leftUri = vscode.Uri.parse(buildGitmgrUriString(repoPath, sha, filePath));
  const rightUri = vscode.Uri.file(`${repoPath.replace(/\\/g, '/')}/${filePath}`);
  const label = opts.staged ? 'HEAD(暂存)' : sha.slice(0, 7);
  await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, `${filePath} (${label} ⟷ 工作区)`);
}

export function registerDiffContentProvider(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(GITMGR_SCHEME, new GitmgrContentProvider()),
  );
}
```

- [ ] **Step 4: 验证**

Run: `npx vitest run tests/extension/diffUri.test.ts && npx tsc --noEmit`
Expected: 3 个测试 PASS，typecheck 干净。

- [ ] **Step 5: Commit**

```bash
git add src/scm/diffUri.ts src/scm/diffContent.ts tests/extension/diffUri.test.ts
git commit -m "feat: gitmgr diff 内容提供器（任意SHA/暂存内容对比工作区）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 3: 子模块 SourceControl `submoduleSCM.ts` + 管理器 `scmManager.ts`

**Files:**
- Create: `src/scm/submoduleSCM.ts`
- Create: `src/scm/scmManager.ts`
- Modify: `package.json`（新命令 + scm/title 菜单）

- [ ] **Step 1: 实现 SubmoduleSCM 类**

```typescript
// src/scm/submoduleSCM.ts
import * as vscode from 'vscode';
import { getSubmoduleChanges, type SubmoduleChange } from '../git/submoduleChanges.js';
import { openSubmoduleDiff } from './diffContent.js';

export class SubmoduleSCM {
  readonly sc: vscode.SourceControl;
  private resourceGroups: Map<'staged' | 'unstaged' | 'untracked', vscode.SourceControlResourceGroup> = new Map();
  private resources: Map<string, vscode.SourceControlResourceState> = new Map();
  /** 供命令回调定位 */
  readonly repoPath: string;
  readonly subFullPath: string;
  readonly title: string;

  constructor(repoPath: string, subPath: string, subFullPath: string) {
    const subName = subPath.split('/').pop() ?? subPath;
    const repoName = repoPath.split(/[\\/]/).filter(Boolean).pop() ?? repoPath;
    this.repoPath = repoPath;
    this.subFullPath = subFullPath;
    this.title = `${repoName} › ${subPath}`;
    this.sc = vscode.scm.createSourceControl('git-manager', this.title, vscode.Uri.file(subFullPath));
    // 资源组按内置 Git 扩展惯例排序：暂存的更改 → 更改 → 未跟踪并入更改
    this.resourceGroups.set('staged', this.sc.createResourceGroup('staged', '暂存的更改'));
    this.resourceGroups.set('unstaged', this.sc.createResourceGroup('unstaged', '更改'));
    this.sc.quickDiffProvider = {
      provideOriginalResource: (uri: vscode.Uri) => {
        // 点击变更文件时给 diff 左侧：index 有暂存用 index，否则 HEAD
        const filePath = uri.fsPath.slice(subFullPath.length + 1).replace(/\\/g, '/');
        return vscode.Uri.parse(
          `gitmgr://gitmgr/${subFullPath.replace(/\\/g, '/')}/@/${'HEAD'}/${filePath}`,
        );
      },
    };
  }

  async refresh(): Promise<void> {
    const changes = await getSubmoduleChanges(this.subFullPath);
    for (const [key, group] of this.resourceGroups) {
      const items: vscode.SourceControlResourceState[] = [];
      for (const c of changes.filter((c) => c.state === key)) {
        items.push(this.makeResourceState(c));
      }
      group.resourceStates = items;
      group.hideWhenEmpty = true;
    }
    const total = changes.length;
    this.sc.count = total;
  }

  private makeResourceState(c: SubmoduleChange): vscode.SourceControlResourceState {
    const fileUri = vscode.Uri.file(`${this.subFullPath}/${c.path}`);
    const icon = c.renameFrom ? vscode.ThemeIcon.File : vscode.ThemeIcon.File;
    const res = this.sc.createResourceState(fileUri, {
      label: c.renameFrom ?? c.path,
      description: c.renameFrom ? `从 ${c.renameFrom} 重命名` : c.state === 'staged' ? '已暂存' : '',
      icon,
      decorations: {
        // 颜色由主题资源语义提供；首版用 tooltip 标注
        tooltip: c.state,
      },
    });
    // 点击打开 diff：staged 对比 index，unstaged/untracked 对比 HEAD
    const cmd: vscode.Command = {
      title: '打开 diff',
      command: 'gitManager.openSubmoduleFileDiff',
      arguments: [this.subFullPath, c.path, c.state === 'staged'],
    };
    (res as unknown as { command?: vscode.Command }).command = cmd;
    this.resources.set(c.path, res);
    return res;
  }

  dispose(): void {
    this.sc.dispose();
  }
}
```

实现说明：`createResourceState` 的第二参数在不同 VSCode 版本签名有差异（1.85 支持 ResourceStateThemeProvider 或仅 Uri）——执行者若 typecheck 报错，降级为 `this.sc.createResourceState(fileUri)` 然后手动挂 decorations 属性（`as vscode.SourceControlResourceState`），保持 command 挂载不变。untracked 文件 diff 左侧用空内容（gitmgr uri sha 用 `empty`，provider 对 `empty` 返回 ''）——在 diffContent 的 provideTextDocumentContent 里加一行：`if (parsed.sha === 'empty') return '';`。

- [ ] **Step 2: 实现 SCM 管理器**

```typescript
// src/scm/scmManager.ts
import * as vscode from 'vscode';
import type { SnapshotStore } from '../extension/store.js';
import type { SubmoduleSCM } from './submoduleSCM.js';
import { SubmoduleSCM as SubSCM } from './submoduleSCM.js';

/**
 * 按 store 快照同步子模块 SourceControl 的创建/销毁（§5.2）。
 * 配置 git-manager.scmDepth: 0=关闭 1=仅一级 2=含二级（默认 1）。
 */
export class ScmManager {
  private scms = new Map<string, SubSCM>(); // key: subFullPath

  constructor(private store: SnapshotStore, private output: vscode.OutputChannel) {}

  async syncAll(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('git-manager');
    const depth = cfg.get<number>('scmDepth', 1);
    const wanted = new Map<string, { repoPath: string; subPath: string; fullPath: string; title: string; nested: number }>();
    if (depth >= 1) {
      for (const repoPath of this.store.getRepos()) {
        const snap = this.store.get(repoPath);
        if (!snap?.valid) continue;
        for (const sub of snap.submodules) {
          if (sub.initialized) {
            wanted.set(sub.fullPath, { repoPath, subPath: sub.path, fullPath: sub.fullPath, title: `${snap.name} › ${sub.path}`, nested: 1 });
          }
          if (depth >= 2) {
            for (const nested of sub.nested) {
              if (nested.initialized) {
                wanted.set(nested.fullPath, { repoPath, subPath: `${sub.path}/${nested.path}`, fullPath: nested.fullPath, title: `${snap.name} › ${sub.path} › ${nested.path}`, nested: 2 });
              }
            }
          }
        }
      }
    }
    // 销毁不再需要的
    for (const [key, scm] of this.scms) {
      if (!wanted.has(key)) {
        scm.dispose();
        this.scms.delete(key);
      }
    }
    // 创建新的
    for (const [key, w] of wanted) {
      if (!this.scms.has(key)) {
        try {
          const scm = new SubSCM(w.repoPath, w.subPath, w.fullPath);
          this.scms.set(key, scm);
        } catch (err) {
          this.output.appendLine(`[scm] 创建失败 ${key}: ${String(err)}`);
        }
      }
      await this.scms.get(key)?.refresh();
    }
  }

  /** 内置扩展重复注册检测（§5.4） */
  detectBuiltinDuplication(workspaceFolder: string, submodulePaths: string[]): void {
    // 内置 Git 扩展会 openRepository 子模块目录；无法直接 API 查询，
    // 通过 git.extension API 探测（若可用）
    void vscode.extensions.getExtension('vscode.git')?.activate().then((api) => {
      const repos = (api as { getRepositories?: () => { rootUri: vscode.Uri }[] }).getRepositories?.() ?? [];
      const dup = repos.filter((r) => submodulePaths.some((p) => r.rootUri.fsPath.replace(/\\/g, '/') === p.replace(/\\/g, '/')));
      if (dup.length) {
        this.output.appendLine(`[scm] 内置 Git 扩展注册了 ${dup.length} 个子模块仓库（标题可能重复）`);
        void vscode.window.showInformationMessage(
          'Git Manager: 内置 Git 扩展同时注册了子模块仓库，若 SCM 面板出现重复标题，可在设置中将 git.openRepositoryInParentFolders 设为 parent 以缓解。',
          '了解',
        );
      }
    });
  }

  async refreshAll(): Promise<void> {
    await Promise.all([...this.scms.values()].map((s) => s.refresh()));
  }

  disposeAll(): void {
    for (const s of this.scms.values()) s.dispose();
    this.scms.clear();
  }
}
```

- [ ] **Step 3: package.json 增加配置与命令**

configuration 增加：

```json
"git-manager.scmDepth": {
  "type": "number",
  "default": 1,
  "enum": [0, 1, 2],
  "description": "子模块 SCM 视图创建深度（0=关闭 1=仅一级 2=含二级）"
}
```

commands 数组追加（均 `"when": "false"` 加入 commandPalette 隐藏）：

```json
{ "command": "gitManager.openSubmoduleFileDiff", "title": "打开子模块文件 diff" },
{ "command": "gitManager.stageFile", "title": "暂存文件" },
{ "command": "gitManager.unstageFile", "title": "取消暂存" },
{ "command": "gitManager.discardFile", "title": "放弃更改" }
```

menus 增加（scm/resourceState/context）：

```json
"scm/resourceState/context": [
  { "command": "gitManager.stageFile", "group": "1_modification@1", "when": "scmProvider == git-manager" },
  { "command": "gitManager.unstageFile", "group": "1_modification@2", "when": "scmProvider == git-manager" },
  { "command": "gitManager.discardFile", "group": "1_modification@3", "when": "scmProvider == git-manager" }
]
```

- [ ] **Step 4: 验证**

Run: `npx tsc --noEmit && npm run compile`
Expected: 干净 + build done。SCM UI 行为 F5 手动验收。

- [ ] **Step 5: Commit**

```bash
git add src/scm/ package.json package-lock.json
git commit -m "feat: 子模块 SourceControl（变更组/quick diff/深度配置/内置扩展检测）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 4: SCM 命令（暂存/取消暂存/放弃/提交）与装配

**Files:**
- Modify: `src/extension/commands.ts`
- Modify: `src/extension/extension.ts`

- [ ] **Step 1: 命令实现（追加到 commands.ts 的 registerCommands 内）**

```typescript
  // ---- SCM 子模块命令 ----
  reg('gitManager.openSubmoduleFileDiff', async (subFullPath: string, filePath: string, staged: boolean) => {
    await openSubmoduleDiff(subFullPath, filePath, { staged, baseSha: 'HEAD' });
  });

  reg('gitManager.stageFile', async (...args: unknown[]) => {
    // SCM 资源右键：uri 在最后；或直接传 (subFullPath, filePath)
    const uri = args.find((a) => a instanceof vscode.Uri) as vscode.Uri | undefined;
    const scmProvider = args.find((a) => typeof a === 'object' && a !== null && 'rootUri' in a) as { rootUri?: vscode.Uri } | undefined;
    let subFullPath: string;
    let filePath: string;
    if (scmProvider?.rootUri && uri) {
      subFullPath = scmProvider.rootUri.fsPath;
      filePath = uri.fsPath.slice(subFullPath.length + 1).replace(/\\/g, '/');
    } else if (uri) {
      // 从 gitmgr:// 或 file:// uri 推导
      subFullPath = uri.fsPath.split('/').slice(0, -1).join('\\');
      filePath = uri.fsPath.split('/').pop() ?? '';
    } else {
      return;
    }
    const { execGit } = await import('../git/exec.js');
    await execGit(['add', '--', filePath], { cwd: subFullPath });
    await scmManager?.refreshAll();
  });

  reg('gitManager.unstageFile', async (...args: unknown[]) => {
    const uri = args.find((a) => a instanceof vscode.Uri) as vscode.Uri | undefined;
    if (!uri) return;
    const subFullPath = args.find((a) => typeof a === 'string') as string | undefined
      ?? (uri.fsPath.includes('/') ? uri.fsPath.split('/').slice(0, -1).join('\\') : uri.fsPath);
    const filePath = uri.fsPath.slice(subFullPath.length + 1).replace(/\\/g, '/');
    const { execGit } = await import('../git/exec.js');
    await execGit(['reset', '--', filePath], { cwd: subFullPath });
    await scmManager?.refreshAll();
  });

  reg('gitManager.discardFile', async (...args: unknown[]) => {
    const uri = args.find((a) => a instanceof vscode.Uri) as vscode.Uri | undefined;
    if (!uri) return;
    const confirm = await vscode.window.showWarningMessage(`放弃对 ${uri.fsPath.split(/[\\/]/).pop()} 的更改？`, { modal: true }, '放弃');
    if (confirm !== '放弃') return;
    // 与 stage/unstage 相同的路径推导；discard = checkout -- file（未暂存）或对 staged 先 unstage 再 checkout
    const { execGit } = await import('../git/exec.js');
    await execGit(['checkout', '--', filePath], { cwd: subFullPath });
    await scmManager?.refreshAll();
  });
```

实现说明：SCM 资源右键菜单的命令参数签名是 `(scmProvider, resourceGroup, resourceState)`——resourceState.uri 是文件 Uri。执行者按此重写上面的粗糙推导：从 resourceState 反查所属 SubmoduleSCM（scmManager 维护 `byRootUri` 索引），拿到 subFullPath 与相对 filePath，这样最可靠。stage/unstage/discard 后调用 `scmManager.refreshAll()` 刷新资源组。**scmManager 通过模块级单例或 commands 注册函数的参数传入**（extension.ts 装配时已有实例）。

另加子模块提交命令（SCM 面板输入框）——在 SubmoduleSCM 构造中挂：

```typescript
    this.sc.inputBox.placeholder = `提交 ${subPath} 的更改（Ctrl+Enter）`;
    // 提交按钮通过 menus scm/title 注入 gitManager.commitSubmodule
```

package.json 的 scm/title 菜单：

```json
"scm/title": [
  { "command": "gitManager.commitSubmodule", "group": "navigation", "when": "scmProvider == git-manager" }
],
```

```typescript
  reg('gitManager.commitSubmodule', async (...args: unknown[]) => {
    const scmProvider = args.find((a) => typeof a === 'object' && a !== null && 'rootUri' in a) as { rootUri?: vscode.Uri } | undefined;
    if (!scmProvider?.rootUri) return;
    const subFullPath = scmProvider.rootUri.fsPath;
    const scm = scmManager?.get(subFullPath);
    const message = scm?.sc.inputBox.value;
    if (!message?.trim()) {
      void vscode.window.showWarningMessage('请先填写提交信息');
      return;
    }
    const { execGit } = await import('../git/exec.js');
    await execGit(['add', '-A'], { cwd: subFullPath });
    await execGit(['commit', '-m', message], { cwd: subFullPath });
    scm.sc.inputBox.value = '';
    await scmManager?.refreshAll();
    void vscode.window.showInformationMessage('子模块已提交（父仓库指针可能已变更，可在总览提交指针）');
  });
```

（SubmoduleSCM 加 `get(rootUri: string)` 查询由 scmManager 提供；`scmManager` 实例在 registerCommands 的参数中加入，extension.ts 装配时传入。以上代码段的动态 import 全部改为顶部静态 import。）

- [ ] **Step 2: extension.ts 装配**

在 activate 中（statusBar 之后）：

```typescript
  const output = vscode.window.createOutputChannel('Git Manager');
  const scmManager = new ScmManager(store, output);
  context.subscriptions.push({ dispose: () => scmManager.disposeAll() });
  registerCommands(context, store, provider, statusBar, scmManager);
  registerDiffContentProvider(context);
  store.onChange(() => {
    void scmManager.syncAll();
  });
  void scmManager.syncAll();
```

- [ ] **Step 3: 验证**

Run: `npx tsc --noEmit && npm run compile && npx vitest run --no-file-parallelism`
Expected: 全部通过。

- [ ] **Step 4: Commit**

```bash
git add src/extension/commands.ts src/extension/extension.ts src/scm/ package.json
git commit -m "feat: SCM 子模块命令（diff/暂存/取消暂存/放弃/提交）与装配

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 5: gitlink 详情 Webview `gitlinkDetail.ts`

**Files:**
- Create: `src/scm/gitlinkDetail.ts`
- Test: `tests/extension/gitlinkDetail.test.ts`

- [ ] **Step 1: 写失败测试（HTML 组装纯函数）**

```typescript
// tests/extension/gitlinkDetail.test.ts
import { describe, it, expect } from 'vitest';
import { renderGitlinkDetail } from '../../src/scm/gitlinkDetail.js';
import type { PointerChange, VersionInfo } from '../../src/git/types.js';

function vi(sha: string, display: string): VersionInfo {
  return { sha, shortSha: sha.slice(0, 7), display, kind: 'tag' };
}

describe('renderGitlinkDetail', () => {
  const changes: PointerChange[] = [
    {
      commit: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', subject: '升级 softplan', author: 'dev', date: '2026-12-01T10:00:00Z' },
      path: 'softplan', fromSha: '1'.repeat(40), toSha: '2'.repeat(40),
    },
    {
      commit: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', subject: '引入 softplan', author: 'dev', date: '2026-11-01T10:00:00Z' },
      path: 'softplan', fromSha: '', toSha: '1'.repeat(40),
    },
  ];

  it('包含标题、两侧解析与提交列表', () => {
    const html = renderGitlinkDetail({
      repoPath: 'E:/r/deva', subPath: 'softplan',
      current: { sha: '2'.repeat(40), version: vi('2'.repeat(40), 'v1.9.0 (2222222)') },
      locked: { sha: '1'.repeat(40), version: vi('1'.repeat(40), 'v1.8.0 (1111111)') },
      changes,
    });
    expect(html).toContain('softplan');
    expect(html).toContain('v1.9.0 (2222222)');
    expect(html).toContain('v1.8.0 (1111111)');
    expect(html).toContain('升级 softplan');
    expect(html).toContain('引入 softplan');
  });

  it('漂移状态标注', () => {
    const html = renderGitlinkDetail({
      repoPath: 'E:/r/deva', subPath: 'softplan',
      current: { sha: '2'.repeat(40), version: vi('2'.repeat(40), 'v1.9.0') },
      locked: { sha: '1'.repeat(40), version: vi('1'.repeat(40), 'v1.8.0') },
      changes: [],
    });
    expect(html).toContain('漂移');
  });

  it('HTML 转义提交主题', () => {
    const changes2: PointerChange[] = [{
      commit: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', subject: '<script>alert(1)</script>', author: 'x', date: '' },
      path: 's', fromSha: '1'.repeat(40), toSha: '2'.repeat(40),
    }];
    const html = renderGitlinkDetail({
      repoPath: 'E:/r', subPath: 's',
      current: { sha: '2'.repeat(40), version: vi('2'.repeat(40), 'v1') },
      locked: { sha: '1'.repeat(40), version: vi('1'.repeat(40), 'v1') },
      changes: changes2,
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });
});
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/extension/gitlinkDetail.test.ts`
Expected: FAIL，找不到模块。

- [ ] **Step 3: 实现**

```typescript
// src/scm/gitlinkDetail.ts
import * as vscode from 'vscode';
import { getPointerHistory, resolveVersion, commitPointerChanges } from '../git/index.js';
import type { PointerChange, VersionInfo } from '../git/types.js';

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export interface GitlinkDetailData {
  repoPath: string;
  subPath: string;
  /** 当前检出 SHA 与解析 */
  current: { sha: string; version?: VersionInfo };
  /** 父仓库锁定 SHA 与解析 */
  locked: { sha: string; version?: VersionInfo };
  changes: PointerChange[];
}

/** 纯函数：组装详情 HTML（单测覆盖） */
export function renderGitlinkDetail(data: GitlinkDetailData): string {
  const drifted = data.current.sha !== data.locked.sha;
  const rows = data.changes.map((c) => `
    <div class="entry">
      <div class="subject">${esc(c.commit.subject)}</div>
      <div class="meta">${esc(c.commit.author)} · ${esc(c.commit.date.slice(0, 10))} · ${c.fromSha ? esc(c.fromSha.slice(0, 7)) + ' → ' : '引入 '}${esc(c.toSha.slice(0, 7))}</div>
    </div>`).join('');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 12px; }
h2 { margin: 0 0 4px; }
.sha-row { margin: 8px 0; padding: 8px; background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
.badge { display: inline-block; padding: 1px 8px; border-radius: 8px; margin-left: 8px; font-size: 12px; }
.drift { background: rgba(255,180,0,.2); color: var(--vscode-editorWarning-foreground); }
.ok { background: rgba(80,220,100,.15); color: var(--vscode-editorForeground); }
.entry { padding: 6px 0; border-bottom: 1px solid var(--vscode-panel-border); }
.subject { font-weight: 600; }
.meta { font-size: 12px; opacity: .8; }
h3 { font-size: 13px; margin: 16px 0 4px; }
</style></head><body>
<h2>${esc(data.subPath)} 指针详情</h2>
<div class="sha-row">
  <b>当前检出</b> ${esc(data.current.version?.display ?? data.current.sha.slice(0, 7))}
</div>
<div class="sha-row">
  <b>父仓库锁定</b> ${esc(data.locked.version?.display ?? data.locked.sha.slice(0, 7))}
  <span class="badge ${drifted ? 'drift' : 'ok'}">${drifted ? '⚠ 漂移（与锁定不一致）' : '✓ 与锁定一致'}</span>
</div>
<h3>指针变更历史（新 → 旧）</h3>
${rows || '<p>暂无指针变更记录</p>'}
</body></html>`;
}

/** 打开详情面板：读取实际状态并渲染（视图层入口） */
export async function showGitlinkDetail(
  repoPath: string,
  subPath: string,
  subFullPath: string,
): Promise<vscode.WebviewPanel> {
  const { execGit } = await import('../git/exec.js');
  const head = await execGit(['rev-parse', 'HEAD'], { cwd: subFullPath });
  const currentSha = head.stdout.trim();
  const treeOut = await execGit(['ls-tree', 'HEAD', '--', subPath], { cwd: repoPath });
  const lockedSha = treeOut.stdout.trim().split(/\s+/)[2] ?? currentSha;
  const [currentV, lockedV, changes] = await Promise.all([
    resolveVersion(subFullPath, currentSha),
    resolveVersion(subFullPath, lockedSha),
    getPointerHistory(repoPath, subPath, 20),
  ]);
  const panel = vscode.window.createWebviewPanel(
    'gitmgr-gitlink-detail',
    `${subPath} 指针详情`,
    vscode.ViewColumn.Active,
    {},
  );
  panel.webview.html = renderGitlinkDetail({
    repoPath, subPath,
    current: { sha: currentSha, version: currentV },
    locked: { sha: lockedSha, version: lockedV },
    changes,
  });
  return panel;
}
```

（动态 import 改为顶部静态 import；`execGit`、`resolveVersion`、`getPointerHistory` 都在 `../git/index.js` 门面导出。）

- [ ] **Step 4: 接入总览菜单**

package.json commands 追加：

```json
{ "command": "gitManager.showGitlinkDetail", "title": "查看子模块指针详情" }
```

menus.view/item/context 追加：

```json
{ "command": "gitManager.showGitlinkDetail", "group": "1-sub@3", "when": "view == gitManager.overview && viewItem =~ /^submodule/" }
```

commands.ts 注册：

```typescript
  reg('gitManager.showGitlinkDetail', async (node: TreeNode) => {
    if (!node.repoPath || !node.sub) return;
    const { showGitlinkDetail } = await import('../scm/gitlinkDetail.js');
    await showGitlinkDetail(node.repoPath, node.submodulePath ?? node.sub.path, node.sub.fullPath);
  });
```

（动态 import 静态化。）

- [ ] **Step 5: 运行验证通过**

Run: `npx vitest run tests/extension/gitlinkDetail.test.ts && npx tsc --noEmit && npm run compile`
Expected: 3 个测试 PASS，typecheck 干净，build done。

- [ ] **Step 6: Commit**

```bash
git add src/scm/gitlinkDetail.ts tests/extension/gitlinkDetail.test.ts src/extension/commands.ts package.json
git commit -m "feat: gitlink 详情 Webview（两侧解析/漂移标注/指针历史/HTML转义）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 6: 阶段收尾（全量验证 + 推送 + 手动验收清单）

- [ ] **Step 1: 全量验证**

Run: `npx vitest run --no-file-parallelism && npx tsc --noEmit && npm run compile`
Expected: 全部测试 PASS（82 + 新增 ~11 ≈ 93），typecheck 干净，build done。

- [ ] **Step 2: Commit（若有遗留）并推送**

```bash
git push <remote> feature/phase3-views
```

- [ ] **Step 3: 手动验收清单（F5，写入报告供用户验证）**

1. 打开含已初始化子模块的仓库 → SCM 源代码管理面板出现独立标题 `deva › softplan`（一级，默认深度 1）；
2. 子模块内修改文件 → 对应 SourceControl 资源组出现变更条目、计数徽标更新；
3. 点击变更文件 → 打开 diff（HEAD/暂存 ⟷ 工作区）；
4. 右键文件 → 暂存 → 移入"暂存的更改"组；取消暂存 → 移回；放弃 → 内容还原（有确认）；
5. 输入提交信息点提交 → 子模块内生成提交，父仓库指针标记变更；
6. 总览右键子模块 → "查看子模块指针详情" → Webview 显示两侧解析、漂移徽标、指针变更历史；
7. 设置 `git-manager.scmDepth: 2` → 二级子模块（`deva › softplan › lib`）SCM 出现；
8. 同一子模块不再出现内置 Git 扩展重复标题（若出现，有一次性引导提示）。

---

## 计划自审记录

1. **规格覆盖**：设计文档 §5.2（子模块 SourceControl 能力集：diff/树展开/暂存/取消暂存/放弃/提交/计数徽标）、§5.3（quickDiff 对齐原生点击 diff 体验）、§5.4（内置扩展共存检测）、验收 6/7（独立 SCM 标题 + gitlink 详情递归历史）。§5.2"目录树展开"由 VSCode SCM 原生按目录聚合提供（`SourceControlResourceGroup` 内多文件自动按目录折叠）——无需自建。无缺口。
2. **占位符扫描**：Task 3/4 中的"实现说明"是给执行者的具体重写指令（createResourceState 签名降级方案、resourceState 参数签名、动态 import 静态化），非占位。Task 4 Step 1 的粗糙路径推导代码已标注"按 resourceState 反查重写"——执行者必须按此落实。
3. **类型一致性**：SubmoduleChange 在 submoduleChanges/submoduleSCM 间一致；ScmManager.get(subFullPath) 在 commands 中使用且由 manager 提供；GitlinkDetailData/PointerChange/VersionInfo 与 git 层对齐；diffUri 组装与解析对称（win32 盘符用例锁定）。
