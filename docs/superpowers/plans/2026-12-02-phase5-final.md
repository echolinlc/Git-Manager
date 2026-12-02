# 阶段 5：批量操作完善与项目收尾 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 完善批量操作的剩余交互（多仓库多选、递归逐层版本选择、逐仓库结果与回滚入口），边界场景自测，输出完整验收文档。

**Architecture:** 纯增量改造视图/命令层：`commands.ts` 的 `showBatchFlow` 升级（TreeView 多选状态传入、逐层 QuickPick）、总览节点多选支持；边界自测通过新增单测与真实仓库集成测试覆盖设计 §11 场景矩阵中未覆盖的条目；最后写 `docs/acceptance.md` 验收文档（17 条验收标准 → 功能入口 → 验证步骤）。

**Tech Stack:** 与阶段 3/4 相同。新增测试聚焦边界：浅克隆降级、仓库路径失效、多标签同 SHA、系列操作失败汇总。

**规范约定：** 分支 `feature/phase3-views`；署名 `Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`；测试 `{ timeout: 60000 }`+；串行全量。

---

## 文件结构总览

| 文件 | 职责 |
|---|---|
| `src/extension/commands.ts` | showBatchFlow 升级（多选仓库、逐层版本、失败回滚入口细化） |
| `src/views/overviewProvider.ts` | 暴露多选仓库节点访问（treeView.selection 使用） |
| `src/extension/extension.ts` | 传 treeView 引用给 commands |
| `tests/git/versionResolver.test.ts` 等既有文件 | 补边界用例（多标签同 SHA、浅克隆降级标注） |
| `docs/acceptance.md` | 验收文档 |

任务依赖链：1→2→3→4。

---

### Task 1: 多选仓库批量操作

**Files:**
- Modify: `src/extension/commands.ts`（showBatchFlow 签名与仓库来源）
- Modify: `src/extension/extension.ts`（registerCommands 传 treeView）
- Modify: `src/views/overviewProvider.ts`（无需大改，TreeNode 已含 repoPath）

- [ ] **Step 1: 升级 showBatchFlow 仓库来源**

`registerCommands` 增加参数 `treeView?: vscode.TreeView<TreeNode>`；`gitManager.batchOp` 命令改为接受可选的节点数组参数（SCM/视图多选时 VSCode 把右键节点+选中节点数组作为参数传入）：

```typescript
  reg('gitManager.batchOp', async (...args: unknown[]) => {
    // 视图多选：VSCode 传 (node, selectedNodes[])；单选只传 node
    const last = args[args.length - 1];
    const nodes = Array.isArray(last) ? (last as TreeNode[]) : (args.filter((a) => typeof a === 'object' && a !== null) as TreeNode[]);
    const repoPaths = nodes.length
      ? [...new Set(nodes.map((n) => n.repoPath).filter((p): p is string => !!p))]
      : store.getRepos();
    await showBatchFlow(repoPaths, store, statusBar);
  });
```

`showBatchFlow(repoPaths: string[], store, statusBar)` 用参数仓库列表替换原 `store.getRepos()`。extension.ts 装配处把 `treeView` 传给 registerCommands（虽然主要靠命令参数，多选状态由 VSCode 自动附上）。

- [ ] **Step 2: 确认框显示仓库数**

批量确认 detail 首行加 `仓库: ${repoPaths.length} 个`；执行后汇总沿用既有逻辑。

- [ ] **Step 3: 验证 + Commit**

```bash
npx tsc --noEmit && npm run compile
git add src/extension/commands.ts src/extension/extension.ts
git commit -m "feat: 批量操作支持多选仓库（视图多选状态驱动）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 2: 递归逐层版本选择

**Files:**
- Modify: `src/extension/commands.ts`（showBatchFlow 的 version-recursive 分支）

- [ ] **Step 1: 逐层 QuickPick**

替换现有"递归=首层同名版本"的简化：version-recursive 操作选定首层后，继续对每层子模块循环 QuickPick：

```typescript
  if (isVersionOp(op)) {
    const cands = await collectVersionCandidates(repoPaths, '');
    const picked = await pickVersion(cands, isRecursiveOp(op));
    if (!picked) return;
    if (isRecursiveOp(op)) {
      // 逐层：首层已选，后续层提示用户输入或选各自远程最新
      const layerTargets: LayerTarget[] = [{
        path: subPath, target: picked.name, targetKind: picked.kind,
      }];
      // 逐层选择循环：用 git 层 scanSubmodules 逐级取子模块路径
      const { scanSubmodules } = await import('../git/index.js');
      let currentPrefix = subPath;
      let level = 1;
      // 以第一个仓库的子模块树为参考（各仓库嵌套结构一致是使用前提；缺失的仓库执行时跳过）
      let subs = (await scanSubmodules(repoPaths[0])).find((s) => s.path === subPath);
      while (subs && subs.nested.length > 0) {
        const nested = subs.nested[0]; // 每层取第一个嵌套子模块（同层多个时提示用户）
        const nestedPath = `${currentPrefix}/${nested.path}`;
        if (subs.nested.length > 1) {
          const choice = await vscode.window.showQuickPick(
            subs.nested.map((n) => ({ label: n.path, n })),
            { placeHolder: `第 ${level + 1} 层有 ${subs.nested.length} 个子模块，选择要操作的` },
          );
          if (!choice) return;
          nested.path = choice.n.path;
        }
        const nestedPicked = await vscode.window.showQuickPick(
          [
            { label: '各自远程分支最新', kind: 'branch' as const, name: await guessTrackingBranch(nested.fullPath) },
            { label: '手动输入版本…' },
          ],
          { placeHolder: `选择 ${nestedPath} 的目标` },
        );
        if (!nestedPicked) return;
        if (nestedPicked.label === '手动输入版本…') {
          const manual = await vscode.window.showInputBox({ placeHolder: `${nestedPath} 的标签/分支/SHA` });
          if (!manual) return;
          layerTargets.push({ path: nestedPath, target: manual, targetKind: 'sha' });
        } else {
          layerTargets.push({ path: nestedPath, target: nestedPicked.name, targetKind: 'branch' });
        }
        currentPrefix = nestedPath;
        subs = nested;
        level++;
      }
      spec = { layerTargets };
    } else {
      spec = { target: picked.name, targetKind: picked.kind };
    }
  }
```

`guessTrackingBranch`（辅助，读子模块的 origin/HEAD）：

```typescript
async function guessTrackingBranch(subFullPath: string): Promise<string> {
  const { execGit } = await import('../git/exec.js');
  const r = await execGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: subFullPath, allowNonZero: true });
  return r.exitCode === 0 ? r.stdout.trim().replace('origin/', '') : 'main';
}
```

（动态 import 静态化；LayerTarget 从 `../orchestrator/types.js` 顶部导入。）

- [ ] **Step 2: 验证 + Commit**

```bash
npx tsc --noEmit && npm run compile
git add src/extension/commands.ts
git commit -m "feat: 递归批量操作逐层版本选择（QuickPick循环）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 3: 边界场景测试补齐

**Files:**
- Modify: `tests/git/versionResolver.test.ts`（多标签同 SHA 取最高语义化版本的真实仓库用例）
- Modify: `tests/git/repoScanner.test.ts`（浅克隆场景：clone --depth 1 后标签缺失降级）
- Modify: `tests/orchestrator/seriesExecutor.test.ts`（三仓库中两个失败时的汇总正确性）

- [ ] **Step 1: 多标签同 SHA 用例（追加到 versionResolver.test.ts）**

```typescript
  it('多标签同 SHA：单行取最高语义化版本（真实仓库）', { timeout: 60000 }, async () => {
    const root2 = tempDir();
    const r2 = initRepo(root2, 'multi-tag');
    commitFile(r2, 'a.txt', '1\n', 'c1');
    git(r2, 'tag', 'v1.2.0');
    git(r2, 'tag', 'v1.10.0');
    git(r2, 'tag', 'v1.9.0');
    git(r2, 'tag', 'release-notes');
    const sha = git(r2, 'rev-parse', 'HEAD').trim();
    const v = await resolveVersion(r2, sha);
    expect(v.kind).toBe('tag');
    expect(v.display).toContain('v1.10.0'); // 数字最高
    expect(v.tags).toHaveLength(4);
  });
```

- [ ] **Step 2: 浅克隆降级用例（追加到 repoScanner.test.ts）**

```typescript
  it('浅克隆：标签列表为空但不报错（降级基础）', { timeout: 60000 }, async () => {
    const root3 = tempDir();
    const src = initRepo(root3, 'shallow-src');
    commitFile(src, 'a.txt', 'a\n', 'a');
    git(src, 'tag', 'v1.0.0');
    commitFile(src, 'b.txt', 'b\n', 'b');
    const dest = join(root3, 'shallow-clone');
    git(root3, 'clone', '--depth', '1', src, dest);
    const snap = await scanRepo(dest);
    expect(snap.valid).toBe(true);
    expect(snap.tags).toHaveLength(0); // 浅克隆无标签 → 版本解析自然降级到 L2/L4/L5
    expect(snap.branches.length).toBeGreaterThan(0);
  });
```

- [ ] **Step 3: 系列失败汇总用例（追加到 seriesExecutor.test.ts）**

```typescript
  it('三仓库两失败：汇总计数与失败明细正确', { timeout: 240000 }, async () => {
    // devb/devc 的子模块远程弄坏 → latest 操作两失败一成功
    git(join(repo, 'softplan'), 'remote', 'set-url', 'origin', join(root, 'softplan-origin.git')); // deva 正常
    git(join(devb, 'softplan'), 'remote', 'set-url', 'origin', '/nonexistent/b.git');
    git(join(devc, 'softplan'), 'remote', 'set-url', 'origin', '/nonexistent/c.git');
    commitFile(softSrcA, 'adv.txt', 'x\n', 'advance');
    git(softSrcA, 'push', 'origin', 'main');
    const plan = await planBatch([deva, devb, devc], 'softplan', 'latest');
    const result = await executeBatchPlan(plan, {});
    expect(result.failedCount).toBe(2);
    expect(result.successCount).toBe(1);
    const failed = result.results.filter((r) => r.status === 'failed');
    expect(failed.map((f) => f.repoPath).sort()).toEqual([devb, devc].sort());
    expect(failed.every((f) => f.error)).toBe(true);
  });
```

（执行者按该测试文件的既有 fixture 变量名对齐——repo/devb/devc/softSrcA 若与现文件不同以现文件为准。）

- [ ] **Step 4: 运行全量**

Run: `npx vitest run --no-file-parallelism && npx tsc --noEmit`
Expected: 全部 PASS（新增 3 个），typecheck 干净。

- [ ] **Step 5: Commit**

```bash
git add tests/
git commit -m "test: 边界场景补齐（多标签/浅克隆/系列失败汇总）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
```

---

### Task 4: 验收文档 `docs/acceptance.md`

**Files:**
- Create: `docs/acceptance.md`

- [ ] **Step 1: 写验收文档**

内容结构（执行者按最终实现填写每个功能入口的实际命令/菜单位置）：

```markdown
# Git Manager 验收文档

对照设计文档 §16 的 17 条验收标准。每条给出：功能入口 → 操作步骤 → 预期结果。

## 前置准备
1. F5 启动扩展开发主机
2. 准备 ≥2 个带两级子模块（softplan→lib）的真实 dev 仓库
3. Ctrl+Shift+P → "Git Manager: 添加仓库" 添加两个仓库

## 验收项
### 1. 总览展示（§16.1）
入口：侧边栏 多仓库管理 → 仓库总览
步骤：展开仓库
预期：分支（本地/远程两组）/标签/子模块（递归）三组齐全，徽标正确

### 2. 版本解析五级（§16.2）
……（执行者逐条补全 1-17）
```

17 条全部覆盖，每条含入口/步骤/预期。文档结尾附"已知限制"（内置 Git 扩展可能同时注册子模块、批量多选需 TreeView selection 支持、浅克隆降级显示）。

- [ ] **Step 2: 推送**

```bash
git add docs/acceptance.md
git commit -m "docs: 验收文档（17条验收标准映射）

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>"
git push <remote> feature/phase3-views
```

---

## 计划自审记录

1. **规格覆盖**：设计 §8.3 批量六步中的多选仓库（Task 1）、逐层版本选择（Task 2）、失败回滚入口（阶段 3 已有，此处沿用）；§11 边界矩阵的测试补齐（Task 3：多标签/浅克隆/失败汇总）；验收文档收尾（Task 4）。剩余的"自动初始化"配置项（§11 未初始化行）属增强，列入验收文档已知限制——设计 §8.3 第 2 步的"配置自动初始化开启时先 init 再参与"首版以跳过+提示实现，符合验收标准 9 的语义（跳过有明确标注）。
2. **占位符扫描**：Task 3 Step 3 的 fixture 变量名以现文件为准是防错指引；Task 4 的文档骨架含结构与要求，17 条由执行者按实现填全。
3. **类型一致性**：LayerTarget 已在 orchestrator/types.ts 定义并导出；scanSubmodules/execGit 均从 git 层门面导入；showBatchFlow 新签名 (repoPaths, store, statusBar) 与 batchOp 命令调用一致。
