# 阶段 6：全自建变更管理 + 提交历史图 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 总览树完全承载变更管理（父+子模块对称的分支/标签/变更组），补齐 gutter 标记与提交输入框，自建提交历史图 Webview（DAG 图形+提交行展开详情+变更文件树+文件 diff+子模块指针标注），提供回退开关。功能等价原生（用户确认口径），不留像素对标。

**Architecture:** 四个模块。`uncommitted.ts`（Git 层）：统一变更读取（文件行 + gitlink 行），父/子仓库共用——总览内联变更组与独立 SCM（保留+开关）都消费它。`gutter.ts`：编辑器 decorations（未暂存红/已暂存绿条，基于 `git diff --<base>` 行号集合，防抖刷新）。`commitBox.ts`：总览仓库节点下内联提交输入（QuickPick/输入框流），提交走 `commitChanges`（新增：暂存全部+提交，或仅提交已暂存）。`graphView.ts` + `graphPanel.html`（Webview，localResourceRoots 加载 vscode-webview-ui-toolkit 不引入——纯 HTML+内联 JS 渲染 canvas DAG）：`getGraphData`（Git 层，`git log --all --format` + parent 解析 + 每提交的子模块 gitlink 快照 + 变更文件 name-status 懒加载），SVG 绘制泳道（lane 分配：紧邻 parent 的简单贪心），提交行点击展开行内详情（变更文件列表→点击 diff），HEAD/分支/标签徽标，子模块指针解析名显示。回退开关：`git-manager.scmMode: 'builtin' | 'extension'`（默认 extension 全自建；builtin 时本插件不创建任何 SourceControl、总览变更组保留但 SCM 面板交给原生）。

**Tech Stack:** Webview API + 内联 SVG（无图表库依赖，控制打包体积）、decorations API、既有 git 层。vitest 对纯逻辑单测（lane 分配、graphData 解析、变更行模型），图形与交互 F5 手动验收。

**规范约定：** 分支 `feature/phase3-views`；署名 `Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`；测试 `{ timeout: 60000 }`+；串行全量；每任务一 commit。

---

## 文件结构总览

| 文件 | 职责 |
|---|---|
| `src/git/uncommitted.ts` | 统一变更读取：文件行（porcelain-z）+ gitlink 行（父仓库专用），供总览/SCM/gutter |
| `src/git/graphData.ts` | 提交图数据：log+parents、每提交 gitlink、懒加载变更文件 |
| `src/extension/gutter.ts` | 编辑器 gutter 变更标记（decoration） |
| `src/extension/commitBox.ts` | 仓库/子模块提交流程（输入框 + 提交按钮语义） |
| `src/views/graphView.ts` | 提交历史图 Webview（面板管理+消息协议） |
| `media/graph/main.js` | Webview 内联脚本：SVG DAG 渲染、行展开、懒加载消息 |
| `src/extension/extension.ts` | 装配 gutter/commitBox/graphView/scmMode 开关 |
| `package.json` | 新命令（打开图表/提交）+ scmMode 配置 + 菜单 |
| `tests/git/graphData.test.ts`、`tests/git/uncommitted.test.ts` | 纯逻辑单测 |

任务依赖链：1→2→3→4→5→6→7。

---

### Task 1: 统一变更读取 `uncommitted.ts`（含 gitlink 行）

**Files:**
- Create: `src/git/uncommitted.ts`
- Test: `tests/git/uncommitted.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/git/uncommitted.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { writeFileSync, unlinkSync } from 'fs';
import { tempDir, initRepo, addSubmodule, commitFile, createTag, git } from '../helpers/repos.js';
import { getUncommittedChanges, type ChangeEntry } from '../../src/git/uncommitted.js';

describe('getUncommittedChanges（真实仓库）', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'uc-deva');
    addSubmodule(root, repo, 'softplan', 3);
    createTag(join(root, 'softplan-src'), 'v1.0.0');
    // 子模块内推进但不提交指针 → gitlink 行
    commitFile(join(root, 'softplan-src'), 'n.txt', 'n\n', 'advance');
    git(join(repo, 'softplan'), 'fetch', 'origin');
    git(join(repo, 'softplan'), 'checkout', git(join(root, 'softplan-src'), 'rev-parse', 'HEAD').trim());
    // 普通文件修改
    writeFileSync(join(repo, 'README.md'), '# uc-deva modified\n');
    // 新增未跟踪文件
    writeFileSync(join(repo, 'new.txt'), 'new\n');
  });

  it('返回文件行与 gitlink 行', { timeout: 60000 }, async () => {
    const changes = await getUncommittedChanges(repo);
    const fileChanges = changes.filter((c) => c.kind === 'file');
    const gitlinks = changes.filter((c) => c.kind === 'gitlink');
    expect(fileChanges.some((c) => c.path === 'README.md' && c.state === 'unstaged')).toBe(true);
    expect(fileChanges.some((c) => c.path === 'new.txt' && c.state === 'untracked')).toBe(true);
    const gl = gitlinks.find((c) => c.path === 'softplan')!;
    expect(gl).toBeTruthy();
    expect(gl.fromSha).toMatch(/^[0-9a-f]{40}$/);   // HEAD 中记录
    expect(gl.toSha).toMatch(/^[0-9a-f]{40}$/);     // 工作区实际检出
    expect(gl.fromSha).not.toBe(gl.toSha);
  });

  it('干净仓库返回空', { timeout: 60000 }, async () => {
    const repo2 = initRepo(root, 'uc-clean');
    expect(await getUncommittedChanges(repo2)).toHaveLength(0);
  });

  it('指针一致时无 gitlink 行', { timeout: 60000 }, async () => {
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'bump pointer');
    const changes = await getUncommittedChanges(repo);
    expect(changes.some((c) => c.kind === 'gitlink')).toBe(false);
    unlinkSync(join(repo, 'new.txt'));
  });
});
```

- [ ] **Step 2: 验证失败** — Run `npx vitest run tests/git/uncommitted.test.ts`，Expected: FAIL 找不到模块。

- [ ] **Step 3: 实现**

```typescript
// src/git/uncommitted.ts
import { execGit } from './exec.js';
import { scanSubmodules } from './submoduleScanner.js';

export interface ChangeEntry {
  kind: 'file' | 'gitlink';
  path: string;
  /** file: staged/unstaged/untracked；gitlink 恒为 'unstaged'（指针未提交） */
  state: 'staged' | 'unstaged' | 'untracked';
  renameFrom?: string;
  /** gitlink 行专用：HEAD 记录的 SHA / 工作区实际检出 SHA */
  fromSha?: string;
  toSha?: string;
}

/** 仓库（父或子模块均可）的未提交变更：文件行 + gitlink 行 */
export async function getUncommittedChanges(repoPath: string): Promise<ChangeEntry[]> {
  const { parseSubmoduleStatus } = await import('./submoduleScanner.js');
  const result: ChangeEntry[] = [];

  // 文件行（排除子模块目录——gitlink 单独呈现）
  const out = await execGit(['status', '--porcelain=v1', '-z'], { cwd: repoPath });
  const parts = out.stdout.split('\0').filter((p) => p.length > 0);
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
    if (path.includes('/.git/') || path.endsWith('/.git')) continue;
    const top = path.split('/')[0];
    // 子模块目录的变更由 gitlink 行表达
    const subs = result.length >= 0 ? undefined : undefined; // 占位，实际在下方判断
    void subs;
    const isSubmodule = await isGitlinkDir(repoPath, top);
    if (isSubmodule) {
      continue;
    }
    if (x === '?' && y === '?') {
      result.push({ kind: 'file', path, state: 'untracked', renameFrom });
      continue;
    }
    if (x !== ' ' && x !== '?') result.push({ kind: 'file', path, state: 'staged', renameFrom });
    if (y !== ' ' && y !== '?') result.push({ kind: 'file', path, state: 'unstaged', renameFrom });
  }

  // gitlink 行：遍历子模块，检出 != 记录 时输出
  const subs = await scanSubmodules(repoPath);
  for (const s of subs) {
    if (!s.initialized) continue;
    if (s.headSha && s.headSha !== s.recordedSha) {
      result.push({
        kind: 'gitlink', path: s.path, state: 'unstaged',
        fromSha: s.recordedSha, toSha: s.headSha,
      });
    }
  }
  return result;
}

async function isGitlinkDir(repoPath: string, top: string): Promise<boolean> {
  const r = await execGit(['ls-tree', 'HEAD', '--', top], {
    cwd: repoPath, allowNonZero: true,
  });
  if (r.exitCode !== 0 || !r.stdout.trim()) return false;
  return r.stdout.trim().split(/\s+/)[0] === '160000';
}
```

实现说明：`parseSubmoduleStatus` 导入未用则删（上方 `await import` 行删除，直接 import scanSubmodules 即可）；`isGitlinkDir` 每行一次 ls-tree，行数少可接受，但同目录多个文件会重复查询——优化：**在解析前先收集所有变更的 top 目录集合，批量 ls-tree 一次**（执行者实现：收集 `Set(top)` 后对每个 top 查一次，缓存到 Map）。

- [ ] **Step 4: 验证通过** — Run `npx vitest run tests/git/uncommitted.test.ts && npx tsc --noEmit`，Expected: 3 个 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/git/uncommitted.ts tests/git/uncommitted.test.ts
git commit -m "feat: 统一变更读取（文件行+gitlink行，父子仓库共用）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 2: 总览树对称结构（父+子分支/标签/变更组）

**Files:**
- Modify: `src/extension/store.ts`（子模块 branches/tags 采集）
- Modify: `src/git/types.ts`（SubmoduleState 增加 branches/tags）
- Modify: `src/views/overviewProvider.ts`（父变更组、子模块分支/标签/变更组、gitlink 行）
- Modify: `src/views/treeNodes.ts`（新节点类型）
- Modify: `package.json`（sub-change/gitlink 行菜单）
- Test: 更新 `tests/extension/treeNodes.test.ts`

- [ ] **Step 1: store 采集子模块分支标签**

`fillVersions` 内每个子模块追加（复用 `listBranches`/`listTags`）：

```typescript
    const [sBranches, sTags] = await Promise.all([
      listBranches(s.fullPath), listTags(s.fullPath),
    ]);
    s.branches = sBranches;
    s.tags = sTags;
```

types.ts `SubmoduleState` 增加：

```typescript
  branches?: RefInfo[];
  tags?: RefInfo[];
```

- [ ] **Step 2: overviewProvider 节点结构**

子模块 children（已有嵌套+指针历史基础上）插入分组，顺序：本地分支/远程分支/标签/变更/嵌套子模块/指针历史。变更组用 `getUncommittedChanges(s.fullPath)`（import 自 git 层）：

- 变更组节点：`kind: 'changes-group'`, label `变更 (N)`（N=0 时不渲染该组），collapsible=1，contextValue 'changes-group'，icon 'diff-multiple'。
- 文件行节点：`kind: 'sub-change'`，label=path，description=state 映射（staged→'已暂存'，unstaged→'已修改'，untracked→'未跟踪'，rename→`重命名自 X`），icon: staged→'git-staging-verified'? 用 'check-all'；统一用 'file'，描述列承载状态。TreeItem.command 点击打开 diff：staged→`gitManager.openSubmoduleFileDiff` args [fullPath, path, 'staged']；untracked→args [fullPath, path, 'untracked']；unstaged→[fullPath, path, 'unstaged']。TreeNode 携带 `subFullPath`/`filePath`/`changeState`。
- gitlink 行节点（父仓库变更组内）：`kind: 'gitlink-change'`，label=path，description=`指针变更 ${fromShort} → ${toShort}`（两侧各 resolveVersion 解析名，异步 getChildren 内做），icon 'arrow-both'。点击 command = `gitManager.showGitlinkDetail`（已有），args 构造 TreeNode。右键菜单 command：`gitManager.commitPointers`（已有，需适配接受该节点）。
- 父仓库 children：在现有 本地分支/远程分支/标签 组后插入 变更组（`getUncommittedChanges(repoPath)`），再 子模块组。

- [ ] **Step 3: package.json 菜单**

view/item/context 追加：

```json
{ "command": "gitManager.stageFile", "group": "inline@1", "when": "view == gitManager.overview && viewItem == sub-change" },
{ "command": "gitManager.unstageFile", "group": "inline@2", "when": "view == gitManager.overview && viewItem == sub-change" },
{ "command": "gitManager.discardFile", "group": "inline@3", "when": "view == gitManager.overview && viewItem == sub-change" },
{ "command": "gitManager.commitPointers", "group": "inline@1", "when": "view == gitManager.overview && viewItem == gitlink-change" }
```

commands.ts 的 stageFile/unstageFile/discardFile 需支持 TreeView TreeNode 参数：handler 里检测 `arg.kind === 'sub-change'`，取 `arg.subFullPath`/`arg.filePath`/`arg.changeState` 直接执行（绕过 SCM 资源反查）。discard 对 untracked 用 `git clean -f -- path`（已有逻辑复用）。commitPointers handler 支持 `arg.kind === 'gitlink-change'` 时直接提交该路径。

- [ ] **Step 4: treeNodes 单测更新**

新增用例：变更组节点构造（`makeChangesGroupNode(count)`）、文件行节点（state 映射描述）、gitlink 行节点（`makeGitlinkChangeNode(path, fromDisplay, toDisplay)`）。原 15 个用例不动。

- [ ] **Step 5: 验证 + Commit**

```bash
npx vitest run --no-file-parallelism && npx tsc --noEmit && npm run compile
git add -A
git commit -m "feat: 总览树对称结构（父/子分支标签变更组+gitlink行内联）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 3: gutter 标记 + 提交流程

**Files:**
- Create: `src/extension/gutter.ts`
- Create: `src/extension/commitBox.ts`
- Modify: `src/extension/extension.ts`、`package.json`

- [ ] **Step 1: gutter 实现**

```typescript
// src/extension/gutter.ts
import * as vscode from 'vscode';
import { execGit } from '../git/exec.js';
import { createDebouncer } from './store.js';

/** 行级变更标记：未暂存红条、已暂存绿条（对照原生 gutter 行为） */
export class GutterManager {
  private added = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('gitDecoration.addedResourceColor'),
    isWholeLine: true, overviewRulerColor: new vscode.ThemeColor('gitDecoration.addedResourceColor'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private modified = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('gitDecoration.modifiedResourceColor'),
    isWholeLine: true, overviewRulerColor: new vscode.ThemeColor('gitDecoration.modifiedResourceColor'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private debouncedRefresh = createDebouncer(500, () => void this.refreshActive());

  constructor(private output?: { appendLine(s: string): void }) {
    vscode.window.onDidChangeActiveTextEditor(() => void this.refreshActive());
    vscode.workspace.onDidSaveTextDocument(() => this.debouncedRefresh());
  }

  async refreshActive(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    await this.refreshEditor(editor);
  }

  async refreshEditor(editor: vscode.TextEditor): Promise<void> {
    const file = editor.document.uri;
    if (file.scheme !== 'file') return;
    const repoRoot = await findRepoRoot(file.fsPath);
    if (!repoRoot) return;
    const rel = file.fsPath.slice(repoRoot.length + 1).replace(/\\/g, '/');
    // 未暂存行：git diff -u0 -- rel 解析 @@ 行号；已暂存行：git diff -u0 --cached
    const unstaged = await changedLines(repoRoot, ['diff', '-u0', '--', rel]);
    const staged = await changedLines(repoRoot, ['diff', '-u0', '--cached', '--', rel]);
    // 已暂存且工作区无再修改的行 → 绿；仅工作区修改 → 红
    const modifiedRanges = unstaged.map((l) => new vscode.Range(l - 1, 0, l - 1, 0));
    const stagedRanges = staged.filter((l) => !unstaged.includes(l)).map((l) => new vscode.Range(l - 1, 0, l - 1, 0));
    editor.setDecorations(this.modified, modifiedRanges);
    editor.setDecorations(this.added, stagedRanges);
  }

  dispose(): void {
    this.added.dispose();
    this.modified.dispose();
  }
}

async function findRepoRoot(fileFsPath: string): Promise<string | undefined> {
  const r = await execGit(['rev-parse', '--show-toplevel'], { cwd: fileFsPath, allowNonZero: true });
  return r.exitCode === 0 ? r.stdout.trim() : undefined;
}

async function changedLines(repoRoot: string, args: string[]): Promise<number[]> {
  const r = await execGit([...args], { cwd: repoRoot, allowNonZero: true });
  if (r.exitCode !== 0) return [];
  const lines: number[] = [];
  for (const m of r.stdout.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/gm)) {
    const start = Number(m[1]);
    const count = 1; // -u0 时每 hunk 单行；多行 hunk 用 count 解析
    lines.push(start);
    void count;
  }
  return lines;
}
```

实现说明：hunk 行数解析要完整——正则捕获 `+(\d+)(?:,(\d+))?`，count>1 时 push start..start+count-1 全部行。删除行无法标记（文件中已无该行），与原生一致。gutter 只对已在某仓库内的文件生效；找不到 repoRoot（如 F5 主机里未接管的文件）静默跳过。

- [ ] **Step 2: 提交流程 commitBox**

```typescript
// src/extension/commitBox.ts
import * as vscode from 'vscode';
import { execGit } from '../git/exec.js';

/** 仓库提交：先确认变更摘要，输入信息，提交（全部暂存 or 仅已暂存） */
export async function commitRepoChanges(
  repoPath: string,
  repoName: string,
  mode: 'all' | 'staged',
): Promise<void> {
  const staged = await execGit(['diff', '--cached', '--name-status'], { cwd: repoPath, allowNonZero: true });
  const unstaged = await execGit(['diff', '--name-status'], { cwd: repoPath, allowNonZero: true });
  const summary = [
    mode === 'all' ? '将暂存并提交全部变更：' : '将提交已暂存变更：',
    ...staged.stdout.trim() ? staged.stdout.trim().split('\n').map((l) => `  已暂存 ${l}`) : [],
    ...(mode === 'all' && unstaged.stdout.trim() ? unstaged.stdout.trim().split('\n').map((l) => `  未暂存 ${l}`) : []),
  ].filter(Boolean).join('\n');
  const message = await vscode.window.showInputBox({
    prompt: `提交 ${repoName}（${mode === 'all' ? '全部变更' : '已暂存'}）`,
    placeHolder: '提交信息',
    ignoreFocusOut: true,
  });
  if (!message?.trim()) return;
  const detail = summary.length > 400 ? summary.slice(0, 400) + '…' : summary;
  const picked = await vscode.window.showInformationMessage(
    `确认提交？`, { modal: true, detail }, '提交',
  );
  if (picked !== '提交') return;
  if (mode === 'all') await execGit(['add', '-A'], { cwd: repoPath });
  const check = await execGit(['diff', '--cached', '--quiet'], { cwd: repoPath, allowNonZero: true });
  if (check.exitCode === 0) {
    void vscode.window.showInformationMessage('没有可提交的变更');
    return;
  }
  await execGit(['commit', '-m', message], { cwd: repoPath });
  void vscode.window.showInformationMessage(`已提交 ${repoName}`);
}
```

- [ ] **Step 3: 命令与装配**

package.json commands 增加两个公开命令：

```json
{ "command": "gitManager.commitRepo", "title": "提交仓库变更（全部）", "icon": "$(check-all)" },
{ "command": "gitManager.commitRepoStaged", "title": "提交仓库变更（仅已暂存）" }
```

menus.view/item/context：`viewItem == repo` → commitRepo (inline@4)；`viewItem == changes-group` → commitRepo (inline@1)、commitRepoStaged (inline@2)。

commands.ts 注册：

```typescript
  reg('gitManager.commitRepo', async (node: TreeNode) => {
    const repoPath = node.snapshot?.path ?? node.repoPath;
    if (!repoPath) return;
    await commitRepoChanges(repoPath, node.snapshot?.name ?? basename(repoPath), 'all');
    await store.refreshAll();
  });
  // commitRepoStaged 同构，mode 'staged'
```

extension.ts：`const gutter = new GutterManager(output); context.subscriptions.push(gutter);` + `onDidChangeTextDocument` 时 debouncedRefresh（构造里已挂 save；补 typing 事件：在 GutterManager 构造中加 `vscode.workspace.onDidChangeTextDocument((e) => { if (vscode.window.activeTextEditor?.document === e.document) this.debouncedRefresh(); })`）。

- [ ] **Step 4: 验证 + Commit**

```bash
npx tsc --noEmit && npm run compile
git add -A
git commit -m "feat: gutter变更标记与仓库提交流程（全部/仅暂存）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 4: 提交图数据层 `graphData.ts`

**Files:**
- Create: `src/git/graphData.ts`
- Test: `tests/git/graphData.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/git/graphData.test.ts
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'path';
import { tempDir, initRepo, addSubmodule, commitFile, createTag, git } from '../helpers/repos.js';
import { getGraphData, parseLogLine, assignLanes } from '../../src/git/graphData.js';

describe('parseLogLine（纯函数）', () => {
  it('解析 SHA/父/装饰/主题', () => {
    const p = parseLogLine('abc1234\x00def5678 ghi9012\x00HEAD -> main, tag: v1.0\x00提交主题\x00dev\x002026-12-01T10:00:00+08:00');
    expect(p.sha).toBe('abc1234');
    expect(p.parents).toEqual(['def5678', 'ghi9012']);
    expect(p.decorations).toContain('main');
    expect(p.subject).toBe('提交主题');
  });
  it('无父提交（根）', () => {
    const p = parseLogLine('abc1234\x00\x00\x00root\x00d\x002026-01-01');
    expect(p.parents).toEqual([]);
  });
});

describe('assignLanes（泳道分配纯函数）', () => {
  it('直线提交沿用同一泳道', () => {
    const lanes = assignLanes([
      { sha: 'a', parents: ['b'] },
      { sha: 'b', parents: ['c'] },
      { sha: 'c', parents: [] },
    ]);
    expect(lanes.get('a')).toBe(lanes.get('b'));
    expect(lanes.get('b')).toBe(lanes.get('c'));
  });
  it('分叉提交开新泳道', () => {
    const lanes = assignLanes([
      { sha: 'merge', parents: ['a', 'b'] },
      { sha: 'a', parents: [] },
      { sha: 'b', parents: [] },
    ]);
    expect(lanes.get('merge')).toBe(lanes.get('a'));
    expect(lanes.get('b')).not.toBe(lanes.get('a'));
  });
});

describe('getGraphData（真实仓库）', () => {
  let root: string;
  let repo: string;

  beforeAll(() => {
    root = tempDir();
    repo = initRepo(root, 'gd-deva');
    addSubmodule(root, repo, 'softplan', 3);
    createTag(repo, 'v1.0.0');
    commitFile(join(root, 'softplan-src'), 'x.txt', 'x\n', 'advance');
    git(repo, 'add', 'softplan');
    git(repo, 'commit', '-m', 'bump softplan');
    git(repo, 'branch', 'side');
    commitFile(repo, 'y.txt', 'y\n', 'on main');
  });

  it('返回提交列表含子模块指针与装饰', { timeout: 60000 }, async () => {
    const data = await getGraphData(repo, 50);
    expect(data.commits.length).toBeGreaterThanOrEqual(3);
    const bump = data.commits.find((c) => c.subject === 'bump softplan')!;
    expect(bump.submodules).toHaveLength(1);
    expect(bump.submodules[0].path).toBe('softplan');
    expect(bump.submodules[0].toSha).toMatch(/^[0-9a-f]{40}$/);
    const head = data.commits[0];
    expect(head.decorations).toContain('main');
    expect(data.headSha).toBe(git(repo, 'rev-parse', 'HEAD').trim());
  });

  it('变更文件懒加载', { timeout: 60000 }, async () => {
    const data = await getGraphData(repo, 50);
    const bump = data.commits.find((c) => c.subject === 'bump softplan')!;
    expect(bump.files).toBeUndefined(); // 未加载
    const files = await getCommitFiles(repo, bump.sha);
    expect(files.some((f) => f.path === 'softplan')).toBe(true);
  });
});
```

- [ ] **Step 2: 验证失败** — Run `npx vitest run tests/git/graphData.test.ts`，Expected: FAIL。

- [ ] **Step 3: 实现**

```typescript
// src/git/graphData.ts
import { execGit } from './exec.js';

export interface GraphCommit {
  sha: string;
  parents: string[];
  decorations: string[]; // HEAD -> main, tag: v1.0, origin/main → 归一化为名字
  subject: string;
  author: string;
  date: string;
  /** 该提交记录的子模块指针（相对路径 → SHA），含解析名时 UI 侧处理 */
  submodules: { path: string; fromSha: string; toSha: string }[];
  files?: { state: string; path: string }[]; // 懒加载
}

export interface GraphData {
  headSha: string;
  commits: GraphCommit[];
}

/** 解析一行 log 输出（NUL 分隔） */
export function parseLogLine(line: string): {
  sha: string; parents: string[]; decorations: string[]; subject: string; author: string; date: string;
} {
  const [sha, parentsRaw, decoRaw, subject, author, date] = line.split('\x00');
  return {
    sha,
    parents: parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [],
    decorations: decoRaw ? decoRaw.split(', ').map((d) => d.replace(/^HEAD -> /, '').replace(/^tag: /, '').trim()).filter(Boolean) : [],
    subject: subject ?? '',
    author: author ?? '',
    date: date ?? '',
  };
}

/** 泳道分配：贪心——沿用首个 parent 的泳道，其余 parent 开新泳道 */
export function assignLanes(commits: { sha: string; parents: string[] }[]): Map<string, number> {
  const lanes = new Map<string, number>();
  const freeLanes: number[] = [];
  let nextLane = 0;
  for (const c of commits) {
    const parentLane = c.parents.map((p) => lanes.get(p)).find((l) => l !== undefined);
    let lane: number;
    if (parentLane !== undefined) {
      lane = parentLane;
    } else if (freeLanes.length) {
      lane = freeLanes.pop()!;
    } else {
      lane = nextLane++;
    }
    lanes.set(c.sha, lane);
    // 非首 parent 释放后再分配（简化：合并提交的第二 parent 保留原泳道）
    for (const p of c.parents.slice(1)) {
      const pl = lanes.get(p);
      if (pl !== undefined && pl !== lane) freeLanes.push(pl);
    }
  }
  return lanes;
}

/** 读取提交图数据（含每提交的子模块 gitlink 快照） */
export async function getGraphData(repoPath: string, limit: number): Promise<GraphData> {
  const log = await execGit([
    'log', '--all', '--topo-order',
    '--format=%H%x00%P%x00%D%x00%s%x00%an%x00%aI',
    '-n', String(limit),
  ], { cwd: repoPath, allowNonZero: true });
  if (log.exitCode !== 0) return { headSha: '', commits: [] };

  const headSha = (await execGit(['rev-parse', 'HEAD'], { cwd: repoPath, allowNonZero: true })).stdout.trim();
  const commits: GraphCommit[] = [];
  for (const line of log.stdout.split('\n')) {
    if (!line.trim()) continue;
    const p = parseLogLine(line);
    commits.push({ ...p, submodules: [] });
  }
  // 每提交的子模块指针：对涉及 softplan 等目录的提交批量查询
  // 简化：查询仓库当前 .gitmodules 中的子模块路径集合，然后对每个提交 ls-tree
  const subPaths = await listSubmodulePaths(repoPath);
  for (const c of commits) {
    for (const sp of subPaths) {
      const to = await gitlinkAt(repoPath, c.sha, sp);
      if (!to) continue;
      // fromSha = 第一个 parent 的同路径值
      const from = c.parents.length ? await gitlinkAt(repoPath, c.parents[0], sp) : '';
      if (from === to && c.parents.length) continue;
      c.submodules.push({ path: sp, fromSha: from, toSha: to });
    }
  }
  return { headSha, commits };
}

async function listSubmodulePaths(repoPath: string): Promise<string[]> {
  const cfg = await execGit(['config', '-f', '.gitmodules', '--list'], { cwd: repoPath, allowNonZero: true });
  if (cfg.exitCode !== 0) return [];
  const paths: string[] = [];
  for (const m of cfg.stdout.matchAll(/submodule\.[^.]+\.path=(.+)/g)) {
    paths.push(m[1].trim());
  }
  return paths;
}

async function gitlinkAt(repoPath: string, commit: string, path: string): Promise<string> {
  const r = await execGit(['ls-tree', commit, '--', path], { cwd: repoPath, allowNonZero: true });
  if (r.exitCode !== 0 || !r.stdout.trim()) return '';
  if (r.stdout.trim().split(/\s+/)[0] !== '160000') return '';
  return r.stdout.trim().split(/\s+/)[2];
}

/** 懒加载：单提交的变更文件列表 */
export async function getCommitFiles(repoPath: string, sha: string): Promise<{ state: string; path: string }[]> {
  const r = await execGit(['show', '--name-status', '--format=', sha], { cwd: repoPath, allowNonZero: true });
  if (r.exitCode !== 0) return [];
  const stateMap: Record<string, string> = { A: '新增', M: '修改', D: '删除', R: '重命名' };
  return r.stdout.split('\n').filter((l) => l.trim()).map((l) => {
    const [st, ...rest] = l.split('\t');
    return { state: stateMap[st] ?? st, path: rest.join('\t') };
  });
}
```

实现说明：`gitlinkAt` 对每个提交×每个子模块查询一次——limit=50、2 个子模块 ≈ 100 次 ls-tree，本地仓库毫秒级，可接受；性能不足时再批量（`git ls-tree <sha> <path1> <path2>` 一次查多个路径，执行者可直接用这个优化：每提交一次 ls-tree 带全部路径）。

- [ ] **Step 4: 验证通过 + Commit**

```bash
npx vitest run tests/git/graphData.test.ts && npx tsc --noEmit
git add src/git/graphData.ts tests/git/graphData.test.ts
git commit -m "feat: 提交图数据层（log解析/泳道分配/子模块指针快照/懒加载文件）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 5: 提交图 Webview `graphView.ts` + `media/graph/main.js`

**Files:**
- Create: `src/views/graphView.ts`
- Create: `media/graph/main.js`
- Modify: `package.json`（命令+视图入口）
- Modify: `src/extension/extension.ts`

- [ ] **Step 1: 面板管理 graphView.ts**

```typescript
// src/views/graphView.ts
import * as vscode from 'vscode';
import { getGraphData, getCommitFiles, resolveVersion } from '../git/index.js';
import type { GraphCommit } from '../git/graphData.js';

export class GraphView {
  private panel: vscode.WebviewPanel | undefined;
  private currentRepo: string | undefined;
  private limit = 100;

  constructor(
    private getRepos: () => { path: string; name: string }[],
    private output: vscode.OutputChannel,
  ) {}

  async show(initialRepo?: string): Promise<void> {
    const repos = this.getRepos();
    if (!repos.length) {
      void vscode.window.showInformationMessage('请先添加仓库');
      return;
    }
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(
        'gitmgr-graph', '提交历史图', vscode.ViewColumn.Active,
        { enableScripts: true, localResourceRoots: [vscode.Uri.file(join(context.extensionPath ?? '', 'media'))] },
      );
      this.panel.webview.html = this.html();
      this.panel.webview.onDidReceiveMessage((m) => void this.onMessage(m));
      this.panel.onDidDispose(() => (this.panel = undefined));
    }
    this.panel.reveal();
    await this.load(initialRepo ?? repos[0].path);
  }

  private async load(repoPath: string): Promise<void> {
    this.currentRepo = repoPath;
    const data = await getGraphData(repoPath, this.limit);
    const lanes = assignLanes(data.commits);
    // 子模块指针解析名：对出现过的 toSha 批量解析（前端懒加载第二阶段也可）
    this.panel?.webview.postMessage({
      type: 'data',
      repoName: basename(repoPath),
      headSha: data.headSha,
      commits: data.commits.map((c) => ({ ...c, lane: lanes.get(c.sha) ?? 0 })),
    });
  }

  private async onMessage(m: { type: string; sha?: string; repo?: string }): Promise<void> {
    if (m.type === 'loadFiles' && m.sha && this.currentRepo) {
      const files = await getCommitFiles(this.currentRepo, m.sha);
      this.panel?.webview.postMessage({ type: 'files', sha: m.sha, files });
    }
    if (m.type === 'switchTo' && m.sha && this.currentRepo) {
      // 复用切换流程（动态导入避免循环依赖）
      const { runSwitchFlow } = await import('../extension/commands.js');
      const { SnapshotStore } = await import('../extension/store.js');
      // store 由构造传入更佳——执行者改为构造参数注入 store 与 scmManager
      void runSwitchFlow(this.currentRepo, m.sha, this.store, this.statusBar);
    }
    if (m.type === 'switchRepo' && m.repo) {
      await this.load(m.repo);
    }
  }

  private html(): string {
    const scriptUri = this.panel!.webview.asWebviewUri(
      vscode.Uri.file(join(context.extensionPath ?? '', 'media', 'graph', 'main.js')),
    );
    return `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body><div id="repoBar"></div><div id="graph"></div>
<script src="${scriptUri}"></script></body></html>`;
  }

  // 执行者注入：constructor 增加 store: SnapshotStore, statusBar: StatusBar 参数
  constructor(
    private getRepos: () => { path: string; name: string }[],
    private output: vscode.OutputChannel,
    private store: SnapshotStore,
    private statusBar: StatusBar,
  ) {}
}
```

（执行者按注释整理：构造参数注入 store/statusBar；`join` 从 path 导入；`basename` 同；`assignLanes` 从 git 层 import；`context.extensionPath` 从 show() 参数或 vscode.window 拿不到——WebviewPanel 创建处用 `vscode.extensions.getExtension('local.git-manager')?.extensionPath` 或把 extensionPath 作为构造参数传入。）

- [ ] **Step 2: media/graph/main.js（Webview 内联脚本）**

```javascript
// media/graph/main.js — 提交历史图渲染（SVG DAG + 行展开 + 懒加载）
/* global acquireVsCodeApi */
const vscode = acquireVsCodeApi();
const ROW_H = 28;
const LANE_W = 18;
let state = { commits: [], headSha: '', repoName: '' };
const expanded = new Set();

window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'data') {
    state = m;
    expanded.clear();
    render();
  }
  if (m.type === 'files') {
    renderFiles(m.sha, m.files);
  }
});

function render() {
  const { commits, headSha, repoName } = state;
  const maxLane = Math.max(...commits.map((c) => c.lane), 0);
  const width = 900;
  const height = commits.length * ROW_H + 40;
  const svg = [];
  // 泳道连线：从每个提交到其 parent 画贝塞尔
  const laneX = (lane) => 20 + lane * LANE_W;
  const rowY = (i) => 20 + i * ROW_H;
  const indexBySha = new Map(commits.map((c, i) => [c.sha, i]));
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i];
    for (const p of c.parents) {
      const pi = indexBySha.get(p);
      if (pi === undefined) continue;
      const x1 = laneX(c.lane), y1 = rowY(i);
      const x2 = laneX(commits[pi].lane), y2 = rowY(pi);
      svg.push(`<path d="M${x1},${y1} C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}" stroke="var(--vscode-charts-blue)" fill="none" stroke-width="1.5"/>`);
    }
  }
  // 提交行
  const rows = commits.map((c, i) => {
    const isHead = c.sha === headSha;
    const y = rowY(i);
    const dotColor = isHead ? 'var(--vscode-charts-green)' : 'var(--vscode-charts-blue)';
    const decoBadges = (c.decorations || []).map((d) =>
      `<span class="badge${d === 'main' || isHead ? ' head' : ''}">${esc(d)}</span>`).join(' ');
    const subInfo = (c.submodules || []).map((s) =>
      `<span class="sub">↓${esc(s.path)}</span>`).join(' ');
    return `<g class="row" data-sha="${c.sha}" data-i="${i}">
      <circle cx="${laneX(c.lane)}" cy="${y}" r="5" fill="${dotColor}"/>
      <rect x="0" y="${y - ROW_H / 2}" width="100%" height="${ROW_H}" fill="transparent"/>
      <text x="${laneX(maxLane + 1)}" y="${y + 4}" class="subject">${esc(c.subject)} ${decoBadges} ${subInfo}</text>
      <text x="${width - 160}" y="${y + 4}" class="meta">${esc(c.author)} · ${esc(c.date.slice(0, 10))}</text>
    </g>`;
  }).join('');
  document.getElementById('repoBar').innerHTML =
    `<b>${esc(repoName)}</b> <span class="meta">HEAD: ${esc(headSha.slice(0, 7))}</span>
     <button id="switchCommit">切换到此提交并同步子模块</button>`;
  document.getElementById('graph').innerHTML =
    `<svg width="100%" height="${height}" style="font-family:var(--vscode-font-family)">${svg}${rows.join('')}</svg>`;

  // 点击行：展开详情（提交信息 + 变更文件树懒加载）
  document.querySelectorAll('.row').forEach((el) => {
    el.addEventListener('click', () => {
      const sha = el.dataset.sha;
      if (expanded.has(sha)) { expanded.delete(sha); collapseDetail(sha); return; }
      expanded.add(sha);
      vscode.postMessage({ type: 'loadFiles', sha });
      highlightRow(el);
    });
  });
  document.getElementById('switchCommit').addEventListener('click', () => {
    const first = expanded.values().next().value;
    if (first) vscode.postMessage({ type: 'switchTo', sha: first });
  });
}

function renderFiles(sha, files) {
  let div = document.getElementById(`detail-${sha}`);
  if (!div) {
    const row = document.querySelector(`.row[data-sha="${sha}"]`);
    div = document.createElement('div');
    div.id = `detail-${sha}`;
    div.className = 'detail';
    row.after(div);
  }
  div.innerHTML = `<div class="files">${files.map((f) =>
    `<div class="file" data-state="${f.state}"><span class="st">${f.state}</span> ${esc(f.path)}</div>`).join('')}</div>`;
  div.querySelectorAll('.file').forEach((el) => {
    el.addEventListener('click', () => {
      vscode.postMessage({ type: 'openFileDiff', sha, path: el.textContent.trim(), state: el.dataset.state });
    });
  });
}
function collapseDetail(sha) {
  document.getElementById(`detail-${sha}`)?.remove();
}
function highlightRow(el) {
  document.querySelectorAll('.row').forEach((r) => (r.style.background = 'transparent'));
  el.style.background = 'var(--vscode-list-hoverBackground)';
}
function esc(s) { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML; }
```

- [ ] **Step 3: package.json + extension.ts 接线**

commands 增加：

```json
{ "command": "gitManager.showGraph", "title": "提交历史图", "icon": "$(graph)" }
```

menus.view/title（总览标题栏）：`{ "command": "gitManager.showGraph", "group": "navigation@2" }`；commandPalette 保留可调。

extension.ts：

```typescript
  const graphView = new GraphView(
    () => store.getRepos().map((p) => ({ path: p, name: store.get(p)?.name ?? basename(p) })),
    output, store, statusBar, context.extensionPath,
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('gitManager.showGraph', () => graphView.show()),
  );
```

（GraphView 构造加 extensionPath 参数；openFileDiff 消息处理：staged/untracked/unstaged 复用 `openSubmoduleDiff`——历史提交的 diff 左侧是 `parent sha`：`getCommitFiles` 需同时返回 parent sha 或 graphView 消息携带，执行者在 getCommitFiles 返回里加 `parentSha` 或在 onMessage 里 `git rev-parse sha^` 解析后调 `vscode.commands.executeCommand('vscode.diff', buildGitmgrUriString(repo, parentSha, path) → Uri, 工作区?不对——历史文件 diff 右侧也是历史内容`。**历史提交文件 diff 的正确形态：左 parent 内容、右该提交内容**，都用 gitmgr:// sha URI——onMessage 处理：left = buildGitmgrUriString(repo, parentSha, path)，right = buildGitmgrUriString(repo, sha, path)，执行 `vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title)`。）

- [ ] **Step 4: 验证 + Commit**

```bash
npx tsc --noEmit && npm run compile
git add -A
git commit -m "feat: 自建提交历史图 Webview（DAG泳道/行展开详情/文件diff/切换入口）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 6: 回退开关 scmMode

**Files:**
- Modify: `package.json`、`src/extension/extension.ts`、`src/scm/scmManager.ts`

- [ ] **Step 1: 配置项**

```json
"git-manager.scmMode": {
  "type": "string",
  "enum": ["extension", "builtin"],
  "default": "extension",
  "description": "SCM 模式：extension=本插件管理全部变更视图；builtin=变更视图回退到原生 Git 扩展（本插件仅保留总览）"
}
```

- [ ] **Step 2: 装配判断**

extension.ts：

```typescript
  const scmMode = vscode.workspace.getConfiguration('git-manager').get<string>('scmMode', 'extension');
  if (scmMode === 'extension') {
    // SCM SourceControl 创建（现有逻辑）
    const scmManager = new ScmManager(store, output);
    ...
    registerCommands(context, store, provider, statusBar, scmManager);
  } else {
    registerCommands(context, store, provider, statusBar, undefined); // scmManager 参数可空
  }
```

（commands.ts 已有的 `scmManager?` 可选处理检查一遍：所有 `scmManager?.x()` 调用都安全跳过。）config change 监听 scmMode 变更时 disposeAll 或重建。总览树的变更组（Task 2）在 builtin 模式下保留（它是总览的一部分，与 SCM 面板并存不冲突）。

- [ ] **Step 3: 验证 + Commit**

```bash
npx tsc --noEmit && npm run compile && npx vitest run --no-file-parallelism
git add -A
git commit -m "feat: scmMode 回退开关（builtin 模式交还原生变更视图）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 7: 阶段收尾（验收文档更新 + 推送）

- [ ] **Step 1: 更新 docs/acceptance.md**：新增"全自建变更管理"与"提交历史图"两节（入口/步骤/预期），更新已知限制（Webview 图为自建实现，非原生图表像素复刻；功能对齐清单）。
- [ ] **Step 2: 全量验证** `npx vitest run --no-file-parallelism && npx tsc --noEmit && npm run compile`。
- [ ] **Step 3: 推送** `git push <remote> feature/phase3-views`。

---

## 计划自审记录

1. **规格覆盖**：用户要求"原生更改/diff/缓存(暂存)/图表功能等价+回退开关"——Task 1-3 覆盖变更/diff/暂存/gutter/提交，Task 4-5 覆盖图表，Task 6 覆盖回退开关。总览对称树（Task 2）是上一轮已确认的结构。"缓存"=暂存（用户用语），已在 Task 1/2/3 的 staged 语义中。无缺口。
2. **占位符扫描**：Task 5 代码中的执行者整理注（构造参数注入、extensionPath、历史 diff 双 sha URI 形态）均为明确指令。Task 1 的占位行 `const subs = result.length >= 0 ? undefined : undefined;` 是待删占位——执行者按其后的说明实现批量 ls-tree 优化并删除该行。
3. **类型一致性**：ChangeEntry 在 uncommitted/overviewProvider/commands 间一致；GraphCommit/GraphData/parseLogLine/assignLanes 在 graphData/graphView/测试间一致；TreeNode 新增字段（subFullPath/filePath/changeState）与菜单命令参数对齐。
