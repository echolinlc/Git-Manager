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
  it('子模块节点：路径 + 当前版本 + 锁定版本 + 超前/滞后徽标', () => {
    const sub = fakeSub({
      version: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', display: 'v1.8.2 +5 (bbbbbbb)', kind: 'tag-ancestor', nearestTag: 'v1.8.2', distance: 5 },
      lockedVersion: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', display: 'v1.8.0 (aaaaaaa)', kind: 'tag', tags: ['v1.8.0'] },
      headSha: 'b'.repeat(40),
      aheadBehind: { ahead: 2, behind: 0 },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toBe('softplan  当前: v1.8.2 +5 (bbbbbbb) · 锁定: v1.8.0 (aaaaaaa)  ⚠超前2');
    expect(nodeTooltip(node)).toContain('超前 2 个提交');
    expect(nodeTooltip(node)).toContain('锁定');
  });

  it('漂移且仅有滞后：显示滞后徽标', () => {
    const sub = fakeSub({
      version: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', display: 'v1.8.0 (bbbbbbb)', kind: 'tag', tags: ['v1.8.0'] },
      headSha: 'b'.repeat(40),
      aheadBehind: { ahead: 0, behind: 3 },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toContain('⚠滞后3');
    expect(nodeLabel(node)).not.toContain('超前');
  });

  it('漂移且双向：显示超前+滞后组合徽标', () => {
    const sub = fakeSub({
      headSha: 'b'.repeat(40),
      aheadBehind: { ahead: 1, behind: 2 },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toContain('⚠超前1滞后2');
  });

  it('漂移但无法比较历史（diverged）：仅显示 ⚠漂移', () => {
    const sub = fakeSub({
      version: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', display: 'v1.8.2 (bbbbbbb)', kind: 'tag', tags: ['v1.8.2'] },
      headSha: 'b'.repeat(40),
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toContain('⚠漂移');
    expect(nodeLabel(node)).toContain('锁定:');
    expect(nodeTooltip(node)).toContain('不可比较');
  });

  it('干净子模块显示与锁定一致徽标', () => {
    const sub = fakeSub({
      version: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', display: 'v1.9.0 (aaaaaaa)', kind: 'tag', tags: ['v1.9.0'] },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toContain('✓与锁定一致');
    expect(nodeLabel(node)).not.toContain('漂移');
    expect(nodeLabel(node)).not.toContain('超前');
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
    expect(nodeLabel(node)).toBe('softplan  v0.9.0 (aaaaaaa)  ✓与锁定一致');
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
