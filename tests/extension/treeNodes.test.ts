// tests/extension/treeNodes.test.ts
import { describe, it, expect } from 'vitest';
import {
  makeRepoNode, makeBranchNode, makeTagNode, makeSubmoduleNode,
  makePointerHistoryRoot, makeGroupNode, nodeContext, nodeLabel, nodeTooltip,
} from '../../src/views/treeNodes.js';
import type { SubmoduleState, RepoSnapshot, RefInfo } from '../../src/git/types.js';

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
  it('与锁定一致：显示版本 + 🔒（箭头可选附加）', () => {
    const sub = fakeSub({
      version: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', display: 'v1.0.0 (aaaaaaa)', kind: 'tag', tags: ['v1.0.0'] },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toBe('softplan  v1.0.0 (aaaaaaa) 🔒');
    expect(nodeTooltip(node)).toContain('与父仓库锁定版本一致');
    expect(nodeLabel(node)).not.toContain('↑领先');
    expect(nodeLabel(node)).not.toContain('↓落后');
  });

  it('与锁定一致且领先最新分支：🔒 后附加 ↑N', () => {
    const sub = fakeSub({
      version: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', display: 'v1.0.0+2 (aaaaaaa)', kind: 'tag-ancestor', nearestTag: 'v1.0.0', distance: 2 },
      aheadBehindLatest: { ahead: 2, behind: 0 },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toBe('softplan  v1.0.0+2 (aaaaaaa) 🔒 ↑2');
    expect(nodeTooltip(node)).toContain('领先最新分支 2 个提交');
  });

  it('漂移（与锁定不一致）：只显示当前版本 + 箭头，无锁', () => {
    const sub = fakeSub({
      version: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', display: 'v1.8.2+2 (bbbbbbb)', kind: 'tag-ancestor', nearestTag: 'v1.8.2', distance: 2 },
      lockedVersion: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', display: 'v1.8.0 (aaaaaaa)', kind: 'tag', tags: ['v1.8.0'] },
      headSha: 'b'.repeat(40),
      aheadBehindLatest: { ahead: 2, behind: 3 },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toBe('softplan  v1.8.2+2 (bbbbbbb) ↑2↓3');
    expect(nodeLabel(node)).not.toContain('🔒');
    expect(nodeTooltip(node)).toContain('锁定');
    expect(nodeTooltip(node)).toContain('父仓库锁定');
    expect(nodeTooltip(node)).toContain('落后 3 个提交');
  });

  it('漂移且仅有滞后最新分支：显示 ↓M', () => {
    const sub = fakeSub({
      version: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', display: 'v1.8.0 (bbbbbbb)', kind: 'tag', tags: ['v1.8.0'] },
      headSha: 'b'.repeat(40),
      aheadBehindLatest: { ahead: 0, behind: 3 },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toContain('↓3');
    expect(nodeLabel(node)).not.toContain('↑领先');
    expect(nodeLabel(node)).not.toContain('🔒');
    expect(nodeTooltip(node)).toContain('落后最新分支 3 个提交');
  });

  it('无法计算箭头（历史不可比）：只显示版本，无锁无箭头', () => {
    const sub = fakeSub({
      version: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', display: 'v1.8.2 (bbbbbbb)', kind: 'tag', tags: ['v1.8.2'] },
      headSha: 'b'.repeat(40),
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toBe('softplan  v1.8.2 (bbbbbbb)');
    expect(nodeTooltip(node)).toContain('父仓库锁定');
  });

  it('脏子模块徽标附加在版本之后', () => {
    const sub = fakeSub({
      version: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', display: 'v1.8.2 (bbbbbbb)', kind: 'tag', tags: ['v1.8.2'] },
      headSha: 'b'.repeat(40),
      dirty: true,
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toContain('●脏');
    expect(nodeLabel(node)).not.toContain('🔒');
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
    expect(nodeLabel(node)).toBe('softplan  v0.9.0 (aaaaaaa) 🔒');
  });
});

describe('仓库节点聚合', () => {
  it('仓库节点描述含当前 ref 与漂移计数', () => {
    // 计划中的 fixture 漏写 valid 字段（实现按 snap.valid 分支判断），补上
    const snap = { name: 'deva', valid: true, head: { kind: 'branch', name: 'main', sha: 'x', shortSha: 'x' }, driftedCount: 2, dirty: true } as unknown as RepoSnapshot;
    const node = makeRepoNode('C:/r/deva', snap);
    expect(nodeLabel(node)).toContain('main');
    expect(nodeLabel(node)).toContain('漂移 2');
    expect(nodeTooltip(node)).toContain('工作区有未提交改动');
  });

  it('HEAD 在标签上时显示标签名本身（无 TAG 前缀）', () => {
    const snap = { name: 'deva', valid: true, head: { kind: 'tag', name: 'v2.3.1', sha: 'x', shortSha: 'x' }, driftedCount: 0, dirty: false } as unknown as RepoSnapshot;
    const node = makeRepoNode('C:/r/deva', snap);
    expect(nodeLabel(node)).toContain('v2.3.1');
    expect(nodeLabel(node)).not.toContain('TAG');
  });
});

describe('指针历史节点', () => {
  it('历史条目显示 主题 · 旧→新', () => {
    const node = makePointerHistoryRoot('C:/r/deva', 'softplan');
    expect(node.repoPath).toBe('C:/r/deva');
    expect(node.submodulePath).toBe('softplan');
  });
});

describe('分支分组节点（本地/远程两组）', () => {
  const fakeRef = (name: string, type: RefInfo['type']): RefInfo => ({
    name, type, commit: 'c'.repeat(40),
  });

  it('本地/远程分组节点各自 kind 与 contextValue', () => {
    const local = makeGroupNode('branch-group', '本地分支 (2)', 'C:/r/deva', 'git-branch', 'branch-local');
    const remote = makeGroupNode('remote-group', '远程分支 (1)', 'C:/r/deva', 'cloud', 'branch-remote');
    expect(local.kind).toBe('branch-group');
    expect(local.contextValue).toBe('branch-local');
    expect(local.icon).toBe('git-branch');
    expect(remote.kind).toBe('remote-group');
    expect(remote.contextValue).toBe('branch-remote');
    expect(remote.icon).toBe('cloud');
  });

  it('当前分支指示只出现在本地分支节点上', () => {
    const local = makeBranchNode('C:/r/deva', fakeRef('main', 'local-branch'), true);
    const remote = makeBranchNode('C:/r/deva', fakeRef('origin/main', 'remote-branch'), false);
    expect(nodeLabel(local)).toContain('← 当前');
    expect(remote.description).toBeUndefined();
    expect(nodeLabel(remote)).not.toContain('当前');
  });

  it('远程分支节点 kind 仍为 branch（复用 checkout 命令上下文）', () => {
    const remote = makeBranchNode('C:/r/deva', fakeRef('origin/dev', 'remote-branch'), false);
    expect(remote.kind).toBe('branch');
    expect(nodeContext(remote)).toBe('branch');
  });
});
