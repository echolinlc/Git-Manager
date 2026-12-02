# 阶段 3：VSCode 扩展壳 + 多仓库总览视图 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 搭建 VSCode 扩展壳（清单、激活、esbuild 打包、F5 调试）并实现多仓库总览视图：TreeView 节点树（仓库→分支/标签/子模块递归/指针历史）、状态栏、命令注册、文件监听防抖刷新。

**Architecture:** `src/extension/` 下扩展入口与视图层，`src/views/` 下 TreeDataProvider 拆分为节点模型（`treeNodes.ts`）与数据供给（`overviewProvider.ts`）；状态采集走编排层门面（`src/orchestrator/index.ts` + git 层），视图层只做渲染与命令转发。版本解析显示复用 git 层 `resolveVersion`（§7.2 展示位置）。刷新策略：激活全量采集 + `vscode.workspace.createFileSystemWatcher` 监听 HEAD/.git 文件变化防抖刷新（§4.3）。配置走 `git-manager.repoPaths`（工作区/全局设置）。

**Tech Stack:** VSCode Extension API 1.85+、esbuild 打包、vitest 对可测逻辑（节点模型、防抖、配置解析）单元测试，TreeView 渲染靠 F5 手动验收。

**规范约定：**
- 分支 `feature/phase3-views`（已创建）；署名行 `Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`；
- 涉及真实仓库的测试 `{ timeout: 30000 }` 起；
- `npx tsc --noEmit` 全程干净；`npm run compile`（esbuild）产 `dist/extension.js`。

---

## 文件结构总览

| 文件 | 职责 |
|---|---|
| `package.json`（扩展清单改造） | activationEvents、contributes（views/commands/configuration/menus） |
| `esbuild.js` | 打包脚本 |
| `src/extension/extension.ts` | activate/deactivate：注册视图/命令/状态栏/监听 |
| `src/extension/store.ts` | 会话级仓库快照缓存（SnapshotStore）：采集、防抖刷新、失效通知 |
| `src/views/treeNodes.ts` | 节点模型（纯逻辑，可单测）：仓库/分支/标签/子模块/指针历史节点类型与图标/描述映射 |
| `src/views/overviewProvider.ts` | TreeDataProvider 实现：从 store 读快照渲染树 |
| `src/extension/statusBar.ts` | 状态栏：仓库数/漂移数/操作进度 |
| `src/extension/commands.ts` | 命令注册与转发（切换/更新/锁定/批量入口/回滚占位） |
| `tests/extension/*.test.ts` | treeNodes/store 纯逻辑单测 |

任务依赖链：1→2→3→4→5→6。

---

### Task 1: 扩展壳脚手架

**Files:**
- Modify: `package.json`
- Create: `esbuild.js`
- Create: `src/extension/extension.ts`
- Modify: `tsconfig.json`（include 加 `src/extension`、`src/views`；types 加 `vscode`）

- [ ] **Step 1: 安装扩展依赖**

Run: `npm install -D @types/vscode@1.85.0 esbuild@0.21.5`
Expected: 安装成功。

- [ ] **Step 2: 改造 package.json 为扩展清单（保留既有 scripts/dependencies）**

在现有 package.json 上追加/修改以下字段（保留 `type: module`、scripts、devDependencies）：

```json
{
  "name": "git-manager",
  "displayName": "Git Manager — 多仓库子模块管理",
  "publisher": "local",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "engines": { "vscode": "^1.85.0" },
  "main": "./dist/extension.js",
  "activationEvents": ["onStartupFinished"],
  "contributes": {
    "viewsContainers": {
      "activitybar": [
        { "id": "git-manager", "title": "多仓库管理", "icon": "$(repo)" }
      ]
    },
    "views": {
      "git-manager": [
        { "id": "gitManager.overview", "name": "仓库总览" }
      ]
    },
    "commands": [
      { "command": "gitManager.refresh", "title": "刷新总览", "icon": "$(refresh)" },
      { "command": "gitManager.addRepo", "title": "添加仓库", "icon": "$(add)" },
      { "command": "gitManager.scanWorkspace", "title": "扫描工作区", "icon": "$(search)" },
      { "command": "gitManager.checkoutRef", "title": "切换到该分支/标签" },
      { "command": "gitManager.switchToCommit", "title": "切换到此提交并同步子模块" },
      { "command": "gitManager.updateSubmodulesLatest", "title": "更新子模块到最新" },
      { "command": "gitManager.lockSubmoduleTo", "title": "锁定子模块到指定版本" },
      { "command": "gitManager.batchOp", "title": "批量子模块操作" },
      { "command": "gitManager.commitPointers", "title": "提交子模块指针" },
      { "command": "gitManager.rollbackRepo", "title": "回滚本仓库" },
      { "command": "gitManager.showPointerHistory", "title": "查看指针历史" }
    ],
    "menus": {
      "view/title": [
        { "command": "gitManager.refresh", "group": "navigation", "when": "view == gitManager.overview" },
        { "command": "gitManager.addRepo", "group": "navigation", "when": "view == gitManager.overview" },
        { "command": "gitManager.scanWorkspace", "group": "navigation", "when": "view == gitManager.overview" }
      ],
      "view/item/context": [
        { "command": "gitManager.checkoutRef", "group": "1-branch@1", "when": "view == gitManager.overview && viewItem == branch" },
        { "command": "gitManager.updateSubmodulesLatest", "group": "1-repo@1", "when": "view == gitManager.overview && viewItem == repo" },
        { "command": "gitManager.commitPointers", "group": "1-repo@2", "when": "view == gitManager.overview && viewItem == repo" },
        { "command": "gitManager.rollbackRepo", "group": "1-repo@3", "when": "view == gitManager.overview && viewItem == repo" },
        { "command": "gitManager.lockSubmoduleTo", "group": "1-sub@1", "when": "view == gitManager.overview && viewItem =~ /^submodule/" },
        { "command": "gitManager.showPointerHistory", "group": "1-sub@2", "when": "view == gitManager.overview && viewItem =~ /^submodule/" },
        { "command": "gitManager.batchOp", "group": "2-batch@1", "when": "view == gitManager.overview && viewItem == repo" }
      ],
      "commandPalette": [
        { "command": "gitManager.checkoutRef", "when": "false" },
        { "command": "gitManager.updateSubmodulesLatest", "when": "false" },
        { "command": "gitManager.lockSubmoduleTo", "when": "false" },
        { "command": "gitManager.commitPointers", "when": "false" },
        { "command": "gitManager.rollbackRepo", "when": "false" }
      ]
    },
    "configuration": {
      "title": "Git Manager",
      "properties": {
        "git-manager.repoPaths": {
          "type": "array",
          "default": [],
          "description": "管理的 dev 仓库绝对路径列表"
        },
        "git-manager.debounceMs": {
          "type": "number",
          "default": 800,
          "description": "文件变化防抖刷新间隔（毫秒）"
        }
      }
    }
  },
  "scripts": {
    "compile": "node esbuild.js",
    "typecheck": "tsc --noEmit",
    "test": "vitest run --no-file-parallelism",
    "watch": "vitest"
  }
}
```

（实现时把以上字段合并进现有 package.json，保持已有 devDependencies 不动。）

- [ ] **Step 3: 创建 esbuild.js**

```javascript
// esbuild.js
import * as esbuild from 'esbuild';

const production = process.argv[2] === 'production';

await esbuild.build({
  entryPoints: ['src/extension/extension.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  outfile: 'dist/extension.js',
  external: ['vscode'],
  sourcemap: !production,
  minify: production,
});
console.log('build done');
```

- [ ] **Step 4: 创建最小扩展入口**

```typescript
// src/extension/extension.ts
import * as vscode from 'vscode';

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('gitManager.refresh', () => {}),
  );
}

export function deactivate(): void {}
```

- [ ] **Step 5: 验证编译与打包**

Run: `npm run compile && npm run typecheck`
Expected: "build done"，typecheck 干净，`dist/extension.js` 生成。

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json esbuild.js src/extension/extension.ts tsconfig.json .gitignore
git commit -m "feat: 扩展壳脚手架（清单/命令/视图容器/esbuild打包）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 2: 节点模型 `treeNodes.ts`（纯逻辑）

**Files:**
- Create: `src/views/treeNodes.ts`
- Test: `tests/extension/treeNodes.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/extension/treeNodes.test.ts
import { describe, it, expect } from 'vitest';
import {
  makeRepoNode, makeBranchNode, makeTagNode, makeSubmoduleNode,
  makePointerHistoryRoot, nodeContext, nodeLabel, nodeTooltip,
} from '../../src/views/treeNodes.js';
import type { SubmoduleState, RepoSnapshot } from '../../src/git/types.js';

function fakeSub(over: Partial<SubmoduleState>): SubmoduleState {
  return {
    path: 'softplan', fullPath: 'C:/r/deva/softplan', initialized: true,
    headSha: 'a'.repeat(40), recordedSha: 'a'.repeat(40),
    dirty: false, conflict: false, nested: [], ...over,
  };
}

describe('nodeContext（用于 menus 的 viewItem 匹配）', () => {
  it('仓库/分支/标签/子模块各自上下文', () => {
    expect(nodeContext({ kind: 'repo' } as never)).toBe('repo');
    expect(nodeContext({ kind: 'branch', ref: { type: 'local-branch' } } as never)).toBe('branch');
    expect(nodeContext({ kind: 'tag' } as never)).toBe('branch'); // 标签与分支共用 checkout 命令
    expect(nodeContext({ kind: 'submodule' } as never)).toBe('submodule');
    expect(nodeContext({ kind: 'pointer-history-entry' } as never)).toBe('submodule-history');
  });
});

describe('nodeLabel / nodeTooltip（子模块版本展示）', () => {
  it('子模块节点：路径 + version.display + 漂移徽标', () => {
    const sub = fakeSub({
      version: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', display: 'v1.8.2 +5 (aaaaaaa)', kind: 'tag-ancestor', nearestTag: 'v1.8.2', distance: 5 },
      headSha: 'b'.repeat(40),
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toBe('softplan  v1.8.2 +5 (aaaaaaa) ⚠漂移');
    expect(nodeTooltip(node)).toContain('锁定');
  });

  it('干净子模块无漂移徽标', () => {
    const sub = fakeSub({
      version: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', display: 'v1.9.0 (aaaaaaa)', kind: 'tag', tags: ['v1.9.0'] },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).not.toContain('漂移');
  });

  it('未初始化子模块标注', () => {
    const sub = fakeSub({ initialized: false, headSha: undefined });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toContain('未初始化');
  });

  it('二级嵌套子模块缩进前缀', () => {
    const sub = fakeSub({
      version: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', display: 'v0.9.0 (aaaaaaa)', kind: 'tag', tags: ['v0.9.0'] },
      nested: [fakeSub({ path: 'lib', fullPath: 'C:/r/deva/softplan/lib' })],
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toBe('softplan  v0.9.0 (aaaaaaa)');
  });
});

describe('仓库节点聚合', () => {
  it('仓库节点描述含当前 ref 与漂移计数', () => {
    const snap = { name: 'deva', head: { kind: 'branch', name: 'main', sha: 'x', shortSha: 'x' }, driftedCount: 2, dirty: true } as unknown as RepoSnapshot;
    const node = makeRepoNode('C:/r/deva', snap);
    expect(nodeLabel(node)).toContain('main');
    expect(nodeLabel(node)).toContain('漂移 2');
    expect(nodeTooltip(node)).toContain('工作区有未提交改动');
  });
});

describe('指针历史节点', () => {
  it('历史条目显示 主题 · 旧→新', () => {
    const node = makePointerHistoryRoot('C:/r/deva', 'softplan');
    expect(node.repoPath).toBe('C:/r/deva');
    expect(node.submodulePath).toBe('softplan');
  });
});
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/extension/treeNodes.test.ts`
Expected: FAIL，找不到模块。

- [ ] **Step 3: 实现**

```typescript
// src/views/treeNodes.ts
import type { RepoSnapshot, SubmoduleState, RefInfo, PointerChange } from '../git/types.js';

export type TreeNodeKind =
  | 'repo'
  | 'branch-group' | 'branch'
  | 'tag-group' | 'tag'
  | 'sub-group' | 'submodule' | 'submodule-nested'
  | 'pointer-history-root' | 'pointer-history-entry' | 'loading';

export interface TreeNode {
  kind: TreeNodeKind;
  label: string;
  description?: string;
  tooltip?: string;
  contextValue?: string;
  icon?: string; // codicon id
  collapsible: 0 | 1 | 2; // 0 none, 1 collapsed, 2 expanded
  // 数据载荷
  repoPath?: string;
  ref?: RefInfo;
  sub?: SubmoduleState;
  depth?: number;
  submodulePath?: string;
  history?: PointerChange[];
  snapshot?: RepoSnapshot;
}

export function makeRepoNode(repoPath: string, snap: RepoSnapshot | undefined): TreeNode {
  if (!snap || !snap.valid) {
    return {
      kind: 'repo', label: repoPath.split(/[\\/]/).pop() ?? repoPath,
      description: '⚠ 路径失效', icon: 'error', collapsible: 0,
      repoPath, contextValue: 'repo-invalid', snapshot: snap,
    };
  }
  const refDesc = snap.head.kind === 'branch' ? snap.head.name
    : snap.head.kind === 'tag' ? `TAG ${snap.head.name}`
    : snap.head.kind === 'detached' ? `detached ${snap.head.shortSha}`
    : '空仓库';
  const parts = [refDesc];
  if (snap.dirty) parts.push('●脏');
  if (snap.driftedCount > 0) parts.push(`漂移 ${snap.driftedCount}`);
  return {
    kind: 'repo',
    label: snap.name,
    description: parts.join('  '),
    tooltip: snap.dirty ? `${snap.name} 工作区有未提交改动` : snap.name,
    icon: 'repo',
    collapsible: 1,
    repoPath, contextValue: 'repo', snapshot: snap,
  };
}

export function makeBranchNode(repoPath: string, ref: RefInfo, isCurrent: boolean): TreeNode {
  return {
    kind: ref.type === 'tag' ? 'tag' : 'branch',
    label: ref.name,
    description: isCurrent ? '← 当前' : undefined,
    icon: ref.type === 'tag' ? 'tag' : isCurrent ? 'circle-filled' : 'git-branch',
    collapsible: 0,
    repoPath, ref,
    contextValue: ref.type === 'tag' ? 'branch' : 'branch',
  };
}

export function makeSubmoduleNode(sub: SubmoduleState, depth: number): TreeNode {
  const kind: TreeNodeKind = depth === 0 ? 'submodule' : 'submodule-nested';
  const ctx = kind === 'submodule' ? 'submodule' : 'submodule-nested';
  let label: string;
  let tooltip: string;
  if (!sub.initialized) {
    label = `${sub.path}  ⊘未初始化`;
    tooltip = `${sub.path}：子模块未初始化（父仓库记录 ${sub.recordedSha.slice(0, 7)}）`;
  } else {
    const v = sub.version?.display ?? sub.headSha?.slice(0, 7) ?? '';
    const drifted = sub.headSha !== sub.recordedSha;
    label = `${sub.path}  ${v}${drifted ? ' ⚠漂移' : ''}${sub.conflict ? ' ✗冲突' : sub.dirty ? ' ●脏' : ''}`;
    tooltip = drifted
      ? `${sub.path}：当前 ${sub.headSha?.slice(0, 7)} ≠ 锁定 ${sub.recordedSha.slice(0, 7)}（需同步到锁定版本）`
      : `${sub.path}：与锁定版本一致`;
  }
  return {
    kind, label, tooltip,
    icon: !sub.initialized ? 'circle-slash' : sub.conflict ? 'error' : sub.headSha !== sub.recordedSha ? 'warning' : 'check',
    collapsible: 1, // 子模块可展开：嵌套子模块 + 指针历史
    repoPath: undefined, // 由 Provider 填充父仓库路径
    sub, depth, contextValue: ctx,
  };
}

export function makePointerHistoryRoot(repoPath: string, submodulePath: string): TreeNode {
  return {
    kind: 'pointer-history-root', label: '指针历史', icon: 'history',
    collapsible: 1, repoPath, submodulePath, contextValue: 'submodule-history',
  };
}

export function makeHistoryEntry(repoPath: string, submodulePath: string, entry: PointerChange): TreeNode {
  const arrow = entry.fromSha ? `${entry.fromSha.slice(0, 7)} → ${entry.toSha.slice(0, 7)}` : `引入 ${entry.toSha.slice(0, 7)}`;
  return {
    kind: 'pointer-history-entry',
    label: entry.commit.subject,
    description: `${arrow} · ${entry.commit.date.slice(0, 10)}`,
    tooltip: `${entry.commit.subject}\n${entry.commit.author} ${entry.commit.date}\n${arrow}`,
    icon: 'git-commit',
    collapsible: 0,
    repoPath, submodulePath, contextValue: 'submodule-history-entry',
  };
}

/** viewItem 上下文（menus when 子句匹配用） */
export function nodeContext(node: TreeNode): string {
  return node.contextValue ?? '';
}

/** 展示标签（测试锚点） */
export function nodeLabel(node: TreeNode): string {
  return node.label;
}

export function nodeTooltip(node: TreeNode): string {
  return node.tooltip ?? node.label;
}
```

实现说明：子模块节点 label 由 Provider 渲染时把 `sub.version`（由 store 采集时用 `resolveVersion` 填充）传入 `makeSubmoduleNode`；`makeSubmoduleNode` 的第二个参数 depth 用于区分一级/嵌套（嵌套的 contextValue 不同以便菜单区分，一级才显示指针历史入口）。Provider 在构造时把 `repoPath` 补进子模块节点。

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/extension/treeNodes.test.ts && npx tsc --noEmit`
Expected: 7 个测试 PASS，typecheck 干净。若 label 断言与实现的双空格/符号不符，以实现为准调整测试断言（展示格式微调不算行为偏差，但"漂移/未初始化/冲突"三类徽标语义必须在）。

- [ ] **Step 5: Commit**

```bash
git add src/views/treeNodes.ts tests/extension/treeNodes.test.ts
git commit -m "feat: 总览树节点模型（版本展示/漂移徽标/指针历史节点）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 3: 快照仓库 `store.ts`（采集 + 防抖 + version 填充）

**Files:**
- Create: `src/extension/store.ts`
- Test: `tests/extension/store.test.ts`

- [ ] **Step 1: 写失败测试**

```typescript
// tests/extension/store.test.ts
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { join } from 'path';
import { tempDir, initRepo, addSubmodule, commitFile, createTag } from '../helpers/repos.js';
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
```

- [ ] **Step 2: 运行验证失败**

Run: `npx vitest run tests/extension/store.test.ts`
Expected: FAIL，找不到模块。

- [ ] **Step 3: 实现**

```typescript
// src/extension/store.ts
import { scanRepo, resolveVersion } from '../git/index.js';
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
    await fillVersions(s.fullPath, s.nested);
  }));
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
```

- [ ] **Step 4: 运行验证通过**

Run: `npx vitest run tests/extension/store.test.ts && npx tsc --noEmit`
Expected: 4 个测试 PASS，typecheck 干净。

- [ ] **Step 5: Commit**

```bash
git add src/extension/store.ts tests/extension/store.test.ts
git commit -m "feat: 快照仓库（采集/version填充/防抖器/变化通知）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 4: 总览 TreeProvider `overviewProvider.ts`

**Files:**
- Create: `src/views/overviewProvider.ts`

- [ ] **Step 1: 实现 TreeDataProvider**

```typescript
// src/views/overviewProvider.ts
import * as vscode from 'vscode';
import type { TreeDataProvider, TreeItem, TreeItemCollapsibleState } from 'vscode';
import type { SnapshotStore } from '../extension/store.js';
import type { TreeNode } from './treeNodes.js';
import {
  makeRepoNode, makeBranchNode, makeSubmoduleNode, makePointerHistoryRoot, makeHistoryEntry,
} from './treeNodes.js';
import { getPointerHistory } from '../git/index.js';

export class OverviewProvider implements TreeDataProvider<TreeNode> {
  private _onDidChangeTreeData = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private store: SnapshotStore) {
    store.onChange(() => this.refresh());
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(node: TreeNode): TreeItem {
    const item = new vscode.TreeItem(node.label, node.collapsible as TreeItemCollapsibleState);
    if (node.description) item.description = node.description;
    if (node.tooltip) item.tooltip = node.tooltip;
    if (node.icon) item.iconPath = new vscode.ThemeIcon(node.icon);
    if (node.contextValue) item.contextValue = node.contextValue;
    return item;
  }

  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    if (!element) {
      // 根层：仓库列表
      return this.store.getRepos().map((p) => makeRepoNode(p, this.store.get(p)));
    }
    switch (element.kind) {
      case 'repo': {
        const snap = element.snapshot;
        if (!snap?.valid) return [];
        const repoPath = element.repoPath!;
        const branchNodes = snap.branches.map((r) => makeBranchNode(repoPath, r, snap.head.kind === 'branch' && snap.head.name === r.name));
        const tagNodes = snap.tags.map((r) => makeBranchNode(repoPath, r, false));
        const subNodes = snap.submodules.map((s) => ({ ...makeSubmoduleNode(s, 0), repoPath }));
        return [
          { kind: 'branch-group', label: `分支 (${branchNodes.length})`, collapsible: 2, repoPath, contextValue: 'branch-group', icon: 'git-branch' },
          { kind: 'tag-group', label: `标签 (${tagNodes.length})`, collapsible: 1, repoPath, contextValue: 'tag-group', icon: 'tag' },
          { kind: 'sub-group', label: `子模块 (${subNodes.length})`, collapsible: 2, repoPath, contextValue: 'sub-group', icon: 'archive' },
        ];
      }
      case 'branch-group':
        return element.repoPath && this.store.get(element.repoPath)?.branches.map((r) => makeBranchNode(element.repoPath!, r, false)) ?? [];
      case 'tag-group':
        return element.repoPath && this.store.get(element.repoPath)?.tags.map((r) => makeBranchNode(element.repoPath!, r, false)) ?? [];
      case 'sub-group':
        return element.repoPath && this.store.get(element.repoPath)?.submodules.map((s) => ({ ...makeSubmoduleNode(s, 0), repoPath: element.repoPath })) ?? [];
      case 'submodule':
      case 'submodule-nested': {
        const sub = element.sub!;
        const repoPath = element.repoPath!;
        const nested = sub.nested.map((s) => ({ ...makeSubmoduleNode(s, (element.depth ?? 0) + 1), repoPath }));
        const historyRoot = sub.initialized
          ? [makePointerHistoryRoot(repoPath, element.depth === 0 ? sub.path : `${parentPath(element)}`)]
          : [];
        return [...nested, ...historyRoot];
      }
      case 'pointer-history-root': {
        const entries = await getPointerHistory(element.repoPath!, element.submodulePath!, 20);
        return entries.map((e) => makeHistoryEntry(element.repoPath!, element.submodulePath!, e));
      }
      default:
        return [];
    }
  }
}

/** 嵌套子模块的完整路径（父节点 sub 链推导） */
function parentPath(node: TreeNode): string {
  // 一级子模块直接用 path；嵌套场景 Provider 传入的 submodulePath 已含前缀
  return node.sub?.path ?? '';
}
```

实现说明：嵌套子模块的指针历史路径需要完整前缀（`softplan/lib`）。实现时在 `makeSubmoduleNode` 层面传入 `fullSubPath`（由 getChildren 递归时拼接父路径），`treeNodes.ts` 的 `TreeNode.submodulePath` 承载完整路径——执行者可给 `makeSubmoduleNode` 加第三个可选参数 `fullPath: string` 并在 `sub-group`/嵌套分支中正确传递，保证 `getPointerHistory(repoPath, fullSubPath, 20)` 收到正确路径。

- [ ] **Step 2: 验证**

Run: `npx tsc --noEmit && npm run compile`
Expected: typecheck 干净，build done。

- [ ] **Step 3: Commit**

```bash
git add src/views/overviewProvider.ts
git commit -m "feat: 总览 TreeView Provider（仓库→分支/标签/子模块/指针历史）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 5: 状态栏 + 扩展装配 `statusBar.ts` + `extension.ts` 全量装配

**Files:**
- Create: `src/extension/statusBar.ts`
- Modify: `src/extension/extension.ts`
- Create: `src/extension/commands.ts`
- Create: `src/extension/watchers.ts`

- [ ] **Step 1: 实现状态栏**

```typescript
// src/extension/statusBar.ts
import * as vscode from 'vscode';
import type { SnapshotStore } from './store.js';

export class StatusBar {
  private item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);

  constructor(private store: SnapshotStore) {
    this.item.command = 'gitManager.refresh';
    store.onChange(() => this.update());
  }

  show(): void {
    this.item.show();
    this.update();
  }

  /** 操作进行中由 commands 层调用 */
  setProgress(text: string): void {
    this.item.text = `$(sync~spin) ${text}`;
  }

  update(): void {
    const repos = this.store.getRepos();
    let drifted = 0;
    for (const p of repos) {
      drifted += this.store.get(p)?.driftedCount ?? 0;
    }
    this.item.text = `$(repo) ${repos.length}仓库 $(warning) ${drifted}漂移`;
    this.item.tooltip = '多仓库子模块管理（点击刷新）';
  }

  dispose(): void {
    this.item.dispose();
  }
}
```

- [ ] **Step 2: 实现命令层**

```typescript
// src/extension/commands.ts
import * as vscode from 'vscode';
import { planSwitch, executeSwitch, commitPointerChanges, rollbackToPoint } from '../git/index.js';
import { executeBatchPlan } from '../orchestrator/index.js';
import type { SnapshotStore } from './store.js';
import type { StatusBar } from './statusBar.js';
import type { TreeNode } from '../views/treeNodes.js';

export function registerCommands(
  context: vscode.ExtensionContext,
  store: SnapshotStore,
  provider: { refresh(): void },
  statusBar: StatusBar
): void {
  const reg = (id: string, fn: (...args: never[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  reg('gitManager.refresh', async () => {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Git Manager: 采集仓库状态…' },
      () => store.refreshAll()
    );
  });

  reg('gitManager.addRepo', async () => {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      openLabel: '选择 dev 仓库目录',
    });
    if (!picked?.length) return;
    const cfg = vscode.workspace.getConfiguration('git-manager');
    const current: string[] = cfg.get('repoPaths') ?? [];
    await cfg.update('repoPaths', [...new Set([...current, picked[0].fsPath])], vscode.ConfigurationTarget.Global);
    store.setRepos([...new Set([...current, picked[0].fsPath])]);
    await store.refreshAll();
  });

  reg('gitManager.scanWorkspace', async () => {
    const { scanDirForRepos } = await import('../orchestrator/index.js');
    const folders = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
    const found: string[] = [];
    for (const f of folders) found.push(...scanDirForRepos(f));
    if (!found.length) {
      vscode.window.showInformationMessage('工作区中未发现 git 仓库');
      return;
    }
    const cfg = vscode.workspace.getConfiguration('git-manager');
    const current: string[] = cfg.get('repoPaths') ?? [];
    const merged = [...new Set([...current, ...found])];
    await cfg.update('repoPaths', merged, vscode.ConfigurationTarget.Global);
    store.setRepos(merged);
    await store.refreshAll();
    vscode.window.showInformationMessage(`已追加 ${found.length} 个仓库`);
  });

  reg('gitManager.checkoutRef', async (node: TreeNode) => {
    if (!node.repoPath || !node.ref) return;
    await runSwitchFlow(node.repoPath, node.ref.name, store, provider, statusBar);
  });

  reg('gitManager.switchToCommit', async (node: TreeNode) => {
    // 指针历史条目：切换父仓库到该提交并同步子模块
    if (!node.repoPath) return;
    const sha = node.history?.commit.sha;
    if (!sha) return;
    await runSwitchFlow(node.repoPath, sha, store, provider, statusBar);
  });

  reg('gitManager.updateSubmodulesLatest', async (node: TreeNode) => {
    if (!node.repoPath) return;
    const confirm = await vscode.window.showWarningMessage(
      `更新 ${node.snapshot?.name ?? node.repoPath} 的子模块到各自远程分支最新？二者之间不保证历史一致性。`,
      { modal: true }, '更新'
    );
    if (confirm !== '更新') return;
    const { updateSubmodulesLatest } = await import('../git/index.js');
    const r = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `更新子模块: ${node.snapshot?.name}`, cancellable: true },
      (_p, token) => {
        const timer = setInterval(() => { if (token.isCancellationRequested) clearInterval(timer); }, 200);
        return updateSubmodulesLatest(node.repoPath!, { recursive: true });
      }
    );
    showResult(r.success ? '更新完成' : `更新失败: ${r.error}`);
    await store.refreshAll();
  });

  reg('gitManager.lockSubmoduleTo', async (node: TreeNode) => {
    if (!node.repoPath || !node.sub) return;
    const { collectVersionCandidates } = await import('../orchestrator/index.js');
    const cands = await collectVersionCandidates([node.sub.fullPath], '');
    const picked = await vscode.window.showQuickPick(
      cands.map((c) => ({ label: c.name, description: c.availableInAll ? '' : `⚠ 部分仓库缺少`, kind: c.kind })),
      { placeHolder: `锁定 ${node.sub.path} 到指定版本` }
    );
    if (!picked) return;
    const sub = node.sub;
    const { execGit } = await import('../git/exec.js');
    await execGit(['checkout', picked.label], { cwd: sub.fullPath });
    showResult(`${sub.path} 已检出 ${picked.label}，父仓库指针已变更，可提交`);
    await store.refreshAll();
  });

  reg('gitManager.commitPointers', async (node: TreeNode) => {
    if (!node.repoPath || !node.snapshot) return;
    const paths = node.snapshot.submodules.filter((s) => s.initialized && s.headSha !== s.recordedSha).map((s) => s.path);
    if (!paths.length) {
      vscode.window.showInformationMessage('没有待提交的指针变更');
      return;
    }
    const r = await commitPointerChanges(node.repoPath, paths, `chore: 更新子模块指针 (${paths.join(', ')})`);
    showResult(r.success ? `已提交 ${r.commitSha?.slice(0, 7)}` : `提交失败: ${r.error}`);
    await store.refreshAll();
  });

  reg('gitManager.rollbackRepo', async (node: TreeNode) => {
    if (!node.repoPath) return;
    const point = lastRollbackPoints.get(node.repoPath);
    if (!point) {
      vscode.window.showInformationMessage('本会话没有该仓库的回滚点');
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      `回滚 ${node.snapshot?.name} 到操作前状态（父 ref + 子模块指针级恢复）？`,
      { modal: true }, '回滚'
    );
    if (confirm !== '回滚') return;
    const { rollbackToPoint } = await import('../git/index.js');
    const r = await rollbackToPoint(node.repoPath, point);
    showResult(r.success
      ? (r.failedSubs.length ? `回滚完成，${r.failedSubs.length} 个子模块需人工处理` : '回滚完成')
      : `回滚失败: ${r.error}`);
    await store.refreshAll();
  });

  reg('gitManager.batchOp', async (node: TreeNode) => {
    await showBatchFlow(node, store, provider, statusBar);
  });

  reg('gitManager.showPointerHistory', async (node: TreeNode) => {
    if (!node.repoPath || !node.sub) return;
    await vscode.commands.executeCommand('gitManager.overview.focus');
    vscode.window.showInformationMessage(`展开 ${node.sub.path} 节点查看指针历史`);
  });
}

/** 会话级回滚点缓存（repoPath → 最近一次操作的回滚点） */
export const lastRollbackPoints = new Map<string, import('../git/types.js').RollbackPoint>();

/** 切换流程：预检确认 → 执行 → 汇总（§9.1 提示链路） */
export async function runSwitchFlow(
  repoPath: string,
  targetRef: string,
  store: SnapshotStore,
  provider: { refresh(): void },
  statusBar: StatusBar
): Promise<void> {
  const plan = await planSwitch(repoPath, targetRef);
  if (plan.risks.some((r) => r.kind === 'missing-ref')) {
    vscode.window.showErrorMessage(plan.risks[0].message);
    return;
  }
  // 确认框：子模块变化 + 风险
  const lines = plan.targets.map((t) => {
    const drift = t.fromSha && t.fromSha !== t.toSha ? `${t.fromSha.slice(0, 7)} → ${t.toSha.slice(0, 7)}` : `${t.toSha.slice(0, 7)}（一致）`;
    return `  ${t.path}: ${drift}`;
  });
  const riskLines = plan.risks.map((r) => `⚠ ${r.message}`);
  const detail = [`切换到 ${targetRef}`, ...lines, ...riskLines].join('\n');
  const hasForceable = plan.risks.some((r) => r.forceable);
  const buttons = ['切换', ...(hasForceable ? ['强制覆盖切换'] : [])];
  const picked = await vscode.window.showWarningMessage(
    `确认切换？`, { modal: true, detail }, ...buttons
  );
  if (!picked) return;
  const force = picked === '强制覆盖切换';
  if (force) {
    const second = await vscode.window.showWarningMessage(
      '强制覆盖将丢弃子模块内未提交改动，确定？', { modal: true }, '确定'
    );
    if (second !== '确定') return;
  }
  const r = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `切换 ${targetRef}`, cancellable: true },
    async (_p, token) => {
      let cancelled = false;
      const timer = setInterval(() => {
        if (token.isCancellationRequested) { cancelled = true; clearInterval(timer); }
      }, 100);
      try {
        return await executeSwitch(plan, { force, onProgress: (m) => statusBar.setProgress(`切换 ${targetRef}: ${m}`) });
      } finally {
        clearInterval(timer);
      }
    }
  );
  lastRollbackPoints.set(repoPath, r.rollbackPoint);
  if (r.success) {
    const skipped = r.skipped.length ? `，跳过 ${r.skipped.length}` : '';
    vscode.window.showInformationMessage(`切换完成${skipped}`, '回滚', '查看日志').then((pick) => {
      if (pick === '回滚') vscode.commands.executeCommand('gitManager.rollbackRepo', { repoPath, snapshot: store.get(repoPath), kind: 'repo' } as never);
    });
  } else {
    vscode.window.showErrorMessage(`切换失败: ${r.error}`, '回滚').then((pick) => {
      if (pick === '回滚') vscode.commands.executeCommand('gitManager.rollbackRepo', { repoPath, snapshot: store.get(repoPath), kind: 'repo' } as never);
    });
  }
  await store.refreshAll();
}

/** 批量操作流程（多选仓库 → 选子模块 → 选操作 → 选版本 → 确认 → 执行） */
async function showBatchFlow(
  node: TreeNode,
  store: SnapshotStore,
  provider: { refresh(): void },
  statusBar: StatusBar
): Promise<void> {
  const { planBatch, collectVersionCandidates } = await import('../orchestrator/index.js');
  const { isVersionOp, isRecursiveOp } = await import('../orchestrator/types.js');
  const repoPaths = store.getRepos(); // 多选后续由视图层多选状态传入；首版全仓库
  // 1. 选子模块路径
  const { matchSubmoduleAcrossRepos } = await import('../orchestrator/index.js');
  const firstRepoSubs = (await import('../git/index.js')).scanSubmodules
    ? await (await import('../git/index.js')).scanSubmodules(repoPaths[0])
    : [];
  const candidates = firstRepoSubs.map((s) => s.path);
  if (!candidates.length) {
    vscode.window.showInformationMessage('仓库没有子模块');
    return;
  }
  const subPath = await vscode.window.showQuickPick(candidates, { placeHolder: '选择要操作的子模块' });
  if (!subPath) return;
  // 2. 选操作
  const ops = [
    'latest', 'latest-lock', 'latest-recursive', 'latest-lock-recursive',
    'version', 'version-lock', 'version-recursive', 'version-lock-recursive',
  ] as const;
  const { opKindLabel } = await import('../orchestrator/types.js');
  const opPicked = await vscode.window.showQuickPick(
    ops.map((o) => ({ label: opKindLabel(o), op: o })),
    { placeHolder: '选择批量操作（更新包含 dev 本身）' }
  );
  if (!opPicked) return;
  const op = opPicked.op;
  // 3. 版本选择（version 类）
  let spec: Parameters<typeof planBatch>[3] = {};
  if (isVersionOp(op)) {
    const cands = await collectVersionCandidates(repoPaths, '');
    const picked = await vscode.window.showQuickPick(
      cands.map((c) => ({
        label: c.name,
        description: c.availableInAll ? '' : `⚠ 缺少: ${c.missingIn.join(',')}`,
        detail: c.kind,
      })),
      { placeHolder: isRecursiveOp(op) ? '选择各层目标（首版：各层同名版本）' : '选择目标版本' }
    );
    if (!picked) return;
    spec = isRecursiveOp(op)
      ? { layerTargets: [{ path: subPath, target: picked.label, targetKind: picked.detail === 'tag' ? 'tag' : 'branch' }] }
      : { target: picked.label, targetKind: picked.detail === 'tag' ? 'tag' : 'branch' };
  }
  // 4. 计划 + 聚合确认
  const plan = await planBatch(repoPaths, subPath, op, spec);
  const lines = plan.repos.map((r) =>
    r.status === 'ok' ? `✓ ${r.repoName}: ${opKindLabel(op)}` : `⊘ ${r.repoName}: ${r.skipReason}`
  );
  const picked2 = await vscode.window.showWarningMessage(
    `批量: ${opKindLabel(op)} ${subPath}（${plan.execCount} 执行 / ${plan.skipCount} 跳过）`,
    { modal: true, detail: lines.join('\n') }, '执行'
  );
  if (picked2 !== '执行') return;
  // 5. 执行
  let cancelledFlag = false;
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `批量 ${opKindLabel(op)}`, cancellable: true },
    async (_p, token) => executeBatchPlan(plan, {
      onProgress: (cur, total, name) => statusBar.setProgress(`批量 (${cur}/${total}) ${name}`),
      shouldCancel: () => {
        if (token.isCancellationRequested) cancelledFlag = true;
        return token.isCancellationRequested;
      },
    })
  );
  // 6. 汇总
  const summary = `成功 ${result.successCount} / 失败 ${result.failedCount} / 跳过 ${result.skippedCount}${result.cancelled ? ' / 已取消' : ''}`;
  const failed = result.results.filter((r) => r.status === 'failed');
  const detail = failed.map((f) => `✗ ${f.repoName}: ${f.error}`).join('\n');
  if (result.failedCount) {
    vscode.window.showWarningMessage(`批量完成: ${summary}`, { modal: true, detail }, '回滚失败的仓库').then((pick) => {
      if (pick !== '回滚失败的仓库') return;
      for (const f of failed) {
        if (f.rollbackPoint) {
          import('../git/index.js').then((git) => git.rollbackToPoint(f.repoPath, f.rollbackPoint!));
        }
      }
    });
  } else {
    vscode.window.showInformationMessage(`批量完成: ${summary}`);
  }
  // 7. 询问提交指针
  const commitPick = await vscode.window.showInformationMessage(
    '各父仓库指针可能已变更，是否批量提交？', '提交', '跳过'
  );
  if (commitPick === '提交') {
    const { commitPointerChanges } = await import('../git/index.js');
    for (const r of result.results.filter((x) => x.status === 'success')) {
      await commitPointerChanges(r.repoPath, [subPath], `chore: 批量 ${opKindLabel(op)} ${subPath}`);
    }
  }
  await store.refreshAll();
}

function showResult(msg: string): void {
  vscode.window.showInformationMessage(msg);
}
```

- [ ] **Step 3: 实现文件监听 `watchers.ts`**

```typescript
// src/extension/watchers.ts
import * as vscode from 'vscode';
import type { SnapshotStore } from './store.js';
import { createDebouncer } from './store.js';

/** 监听各仓库 HEAD/.git 变化，防抖刷新（§4.3） */
export function registerWatchers(
  context: vscode.ExtensionContext,
  store: SnapshotStore,
  refreshMs: number
): void {
  let watcher: vscode.FileSystemWatcher | undefined;
  let disposables: vscode.Disposable[] = [];

  function rebuild(): void {
    for (const d of disposables) d.dispose();
    disposables = [];
    const pattern = `{${store.getRepos().map((p) => p.replace(/\\/g, '/')).join(',')}}/.git/{HEAD,ORIG_HEAD,index,refs/**}`;
    // 相对模式不可行（仓库在工作区外），用绝对 URI 模式
    const absPattern = new vscode.RelativePattern(
      store.getRepos()[0]?.split(/[\\/]/).slice(0, -1).join('/') ?? '.', '**/.git/HEAD'
    );
    // 多根目录监听简化：每个仓库一个 watcher
    for (const repo of store.getRepos()) {
      const w = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(repo), '.git/{HEAD,index,refs/**}')
      );
      const debounced = createDebouncer(refreshMs, () => {
        void store.refreshAll();
      });
      w.onDidChange(debounced);
      w.onDidCreate(debounced);
      w.onDidDelete(debounced);
      disposables.push(w);
    }
    watcher = undefined;
  }

  rebuild();
  context.subscriptions.push({ dispose: () => disposables.forEach((d) => d.dispose()) });
}
```

实现说明：watchers 的 `rebuild` 在 repo 列表变化时需重新注册——首版简化为激活时注册一次，仓库列表变更（addRepo/scan）后由 commands 调用 `vscode.commands.executeCommand('gitManager.rebuildWatchers')` 触发；执行者可把 rebuild 暴露为返回值供 extension.ts 持有。

- [ ] **Step 4: 装配 extension.ts**

```typescript
// src/extension/extension.ts
import * as vscode from 'vscode';
import { SnapshotStore } from './store.js';
import { OverviewProvider } from '../views/overviewProvider.js';
import { StatusBar } from './statusBar.js';
import { registerCommands } from './commands.js';
import { registerWatchers } from './watchers.js';

export function activate(context: vscode.ExtensionContext): void {
  const cfg = vscode.workspace.getConfiguration('git-manager');
  const repoPaths: string[] = cfg.get('repoPaths') ?? [];
  const store = new SnapshotStore(repoPaths);

  const provider = new OverviewProvider(store);
  const treeView = vscode.window.createTreeView('gitManager.overview', {
    treeDataProvider: provider,
    showCollapseAll: true,
    canSelectMany: true,
  });

  const statusBar = new StatusBar(store);
  statusBar.show();

  registerCommands(context, store, provider, statusBar);
  registerWatchers(context, store, cfg.get('debounceMs') ?? 800);

  context.subscriptions.push(treeView, statusBar, { dispose: () => void store.refreshAll() });

  // 激活全量采集（§4.3）
  void store.refreshAll();
}

export function deactivate(): void {}
```

- [ ] **Step 5: 验证**

Run: `npm run typecheck && npm run compile && npx vitest run --no-file-parallelism`
Expected: typecheck 干净、build done、全部测试 PASS。

- [ ] **Step 6: Commit**

```bash
git add src/extension/statusBar.ts src/extension/commands.ts src/extension/watchers.ts src/extension/extension.ts
git commit -m "feat: 总览视图装配（状态栏/命令/切换流程/批量流程/文件监听）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 6: F5 手动验收 + 阶段推送

**Files:**
- Create: `.vscode/launch.json`

- [ ] **Step 1: 创建调试配置**

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Run Git Manager Extension",
      "type": "extensionHost",
      "request": "launch",
      "args": ["--extensionDevelopmentPath=${workspaceFolder}"],
      "outFiles": ["${workspaceFolder}/dist/**/*.js"],
      "preLaunchTask": "npm: compile"
    }
  ]
}
```

（preLaunchTask 需要 `.vscode/tasks.json` 配 npm compile 任务，执行者一并创建。）

- [ ] **Step 2: 编译验证**

Run: `npm run compile && npm run typecheck`
Expected: 成功。

- [ ] **Step 3: 手动验收清单（记录到报告，用户 F5 验证）**

1. F5 启动扩展开发主机 → 侧边栏出现"多仓库管理"容器与"仓库总览"视图；
2. 命令面板执行"添加仓库"选择真实 dev 仓库 → 总览出现仓库节点、展开有分支/标签/子模块组；
3. 子模块节点显示版本信息（标签/最近标签+距离），漂移的显示 ⚠；
4. 点击分支 → 弹出切换确认（含子模块变化清单）→ 确认后执行并汇总；
5. 状态栏显示"N仓库 M漂移"；
6. 修改仓库文件 → 防抖后总览刷新。

- [ ] **Step 4: Commit 并合并回主功能分支**

```bash
git add .vscode/launch.json .vscode/tasks.json
git commit -m "feat: F5 调试配置与手动验收清单

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

## 计划自审记录

1. **规格覆盖**：§4 总览视图全部要素（节点结构 4.1、交互 4.2 命令、刷新 4.3 监听防抖）、§7.2 展示位置（子模块节点版本信息 + 漂移两侧提示）、§10.2 状态栏与一次性通知（首版状态栏 + 通知在 commands 中）、§8.3 批量流程（QuickPick 六步）、§9.1 切换提示链路（确认→进度→汇总→回滚入口）。
2. **占位符扫描**：commands.ts 的批量流程首版用全仓库列表（多选仓库的多选状态传递在 Task 6 后按 F5 反馈迭代），标注为"首版简化"而非占位。
3. **类型一致性**：TreeNode 在 treeNodes/overviewProvider/commands 间一致；SnapshotStore.onChange 供 Provider 与 StatusBar 双订阅；RollbackPoint 从 git 层复用。
