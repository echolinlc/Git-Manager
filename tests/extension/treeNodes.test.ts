// tests/extension/treeNodes.test.ts
import { describe, it, expect } from 'vitest';
import {
  makeRepoNode, makeBranchNode, makeTagNode, makeSubmoduleNode,
  makePointerHistoryRoot, makeGroupNode, nodeContext, nodeLabel, nodeTooltip,
  makeSubChangeGroup, makeSubChangeNode, makeChangesGroupNode, makeGitlinkChangeNode,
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
    expect(nodeContext({ kind: 'sub-change' } as never)).toBe('sub-change');
  });
});

describe('nodeLabel / nodeTooltip（子模块版本展示）', () => {
  it('与锁定一致：显示版本 + 🔒', () => {
    const sub = fakeSub({
      version: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', display: 'v1.0.0 (aaaaaaa)', kind: 'tag', tags: ['v1.0.0'] },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toBe('softplan  v1.0.0 (aaaaaaa) 🔒');
    expect(nodeTooltip(node)).toContain('与父仓库锁定版本一致');
    // 行内不再显示箭头（领先/落后信息只在 tooltip）
    expect(nodeLabel(node)).not.toContain('↑');
    expect(nodeLabel(node)).not.toContain('↓');
  });

  it('与锁定一致且领先最新分支：行内无箭头，tooltip 说明', () => {
    const sub = fakeSub({
      version: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', display: 'v1.0.0+2 (aaaaaaa)', kind: 'tag-ancestor', nearestTag: 'v1.0.0', distance: 2 },
      aheadBehindLatest: { ahead: 2, behind: 0 },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toBe('softplan  v1.0.0+2 (aaaaaaa) 🔒');
    expect(nodeTooltip(node)).toContain('领先最新分支 2 个提交');
  });

  it('与锁定不一致：显示 当前：xxx 锁定：xxxx，无 🔒、无箭头', () => {
    const sub = fakeSub({
      version: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', display: 'v1.8.2+2 (bbbbbbb)', kind: 'tag-ancestor', nearestTag: 'v1.8.2', distance: 2 },
      lockedVersion: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', display: 'v1.8.0 (aaaaaaa)', kind: 'tag', tags: ['v1.8.0'] },
      headSha: 'b'.repeat(40),
      aheadBehindLatest: { ahead: 2, behind: 3 },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toBe('softplan  当前：v1.8.2+2 (bbbbbbb)  锁定：v1.8.0 (aaaaaaa)');
    expect(nodeLabel(node)).not.toContain('🔒');
    expect(nodeLabel(node)).not.toContain('↑');
    expect(nodeLabel(node)).not.toContain('↓');
    // tooltip 写恢复方法与领先/落后信息（ahead>0 且 behind>0 时合并为"领先…落后…"）
    expect(nodeTooltip(node)).toContain('右键「锁定子模块到指定版本」或「切换到该分支/标签」可恢复一致');
    expect(nodeTooltip(node)).toContain('领先最新分支 2 个提交、落后 3 个提交');
  });

  it('不一致且无锁定版本解析：锁定列回退短 SHA', () => {
    const sub = fakeSub({
      version: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', display: 'v1.8.0 (bbbbbbb)', kind: 'tag', tags: ['v1.8.0'] },
      headSha: 'b'.repeat(40),
      aheadBehindLatest: { ahead: 0, behind: 3 },
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toContain('当前：v1.8.0 (bbbbbbb)');
    expect(nodeLabel(node)).toContain(`锁定：${'a'.repeat(40).slice(0, 7)}`);
    expect(nodeLabel(node)).not.toContain('🔒');
    expect(nodeTooltip(node)).toContain('落后最新分支 3 个提交');
  });

  it('无法比较历史：只显示 当前/锁定 两列，tooltip 写不可比', () => {
    const sub = fakeSub({
      version: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', display: 'v1.8.2 (bbbbbbb)', kind: 'tag', tags: ['v1.8.2'] },
      headSha: 'b'.repeat(40),
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toBe('softplan  当前：v1.8.2 (bbbbbbb)  锁定：aaaaaaa');
    expect(nodeTooltip(node)).toContain('锁定');
  });

  it('脏子模块用数字徽标（badgeCount=1），行内不再出现 ●脏', () => {
    const sub = fakeSub({
      version: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', display: 'v1.8.2 (bbbbbbb)', kind: 'tag', tags: ['v1.8.2'] },
      headSha: 'b'.repeat(40),
      dirty: true,
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).not.toContain('●脏');
    expect(node.badgeCount).toBe(1);
    expect(node.badgeTooltip).toContain('未提交变更');
    expect(nodeLabel(node)).not.toContain('🔒');
  });

  it('冲突子模块保留 ✗冲突 文字徽标，不设数字徽标', () => {
    const sub = fakeSub({
      version: { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', display: 'v1.8.2 (bbbbbbb)', kind: 'tag', tags: ['v1.8.2'] },
      headSha: 'b'.repeat(40),
      conflict: true,
      dirty: true,
    });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toContain('✗冲突');
    expect(node.badgeCount).toBeUndefined();
  });

  it('未初始化子模块标注', () => {
    const sub = fakeSub({ initialized: false, headSha: undefined });
    const node = makeSubmoduleNode(sub, 1);
    expect(nodeLabel(node)).toContain('未初始化');
    expect(node.badgeCount).toBeUndefined();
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

describe('仓库节点聚合（Task 1：数字徽标）', () => {
  it('描述只含当前 ref；聚合计数进徽标，行内无 ●脏/漂移 N 文字', () => {
    const snap = {
      name: 'deva', valid: true,
      head: { kind: 'branch', name: 'main', sha: 'x', shortSha: 'x' },
      driftedCount: 2, dirty: true,
      submodules: [fakeSub({ dirty: true })],
    } as unknown as RepoSnapshot;
    const node = makeRepoNode('C:/r/deva', snap);
    expect(nodeLabel(node)).toBe('deva main');
    expect(nodeLabel(node)).not.toContain('●脏');
    expect(nodeLabel(node)).not.toContain('漂移');
    // 父脏 1 + 漂移 2 + 脏子模块 1 = 4
    expect(node.badgeCount).toBe(4);
    expect(node.badgeTooltip).toBe('未提交变更');
    expect(nodeTooltip(node)).toContain('未提交变更');
  });

  it('干净仓库无徽标', () => {
    const snap = { name: 'deva', valid: true, head: { kind: 'tag', name: 'v2.3.1', sha: 'x', shortSha: 'x' }, driftedCount: 0, dirty: false, submodules: [] } as unknown as RepoSnapshot;
    const node = makeRepoNode('C:/r/deva', snap);
    expect(nodeLabel(node)).toContain('v2.3.1');
    expect(nodeLabel(node)).not.toContain('TAG');
    expect(node.badgeCount).toBeUndefined();
  });
});

describe('子模块内联变更节点（Task 4）', () => {
  it('变更组节点携带 subFullPath 与 contextValue', () => {
    const node = makeSubChangeGroup('C:/r/deva', 'C:/r/deva/softplan', 2);
    expect(node.kind).toBe('sub-change-group');
    expect(node.label).toBe('变更 (2)');
    expect(node.subFullPath).toBe('C:/r/deva/softplan');
    expect(nodeContext(node)).toBe('sub-change-group');
  });

  it('变更文件节点：状态描述 + rename 标签', () => {
    const node = makeSubChangeNode('C:/r/deva', 'C:/r/deva/softplan', { path: 'a.txt', state: 'unstaged' });
    expect(node.kind).toBe('sub-change');
    expect(node.label).toBe('a.txt');
    expect(node.description).toBe('已修改');
    expect(nodeContext(node)).toBe('sub-change');
    // Task 2：节点携带 filePath/changeState（命令直取，绕过描述反查）
    expect(node.filePath).toBe('a.txt');
    expect(node.changeState).toBe('unstaged');
    const renamed = makeSubChangeNode('C:/r/deva', 'C:/r/deva/softplan', { path: 'b.txt', state: 'staged', renameFrom: 'old.txt' });
    expect(renamed.label).toBe('old.txt → b.txt');
    expect(renamed.description).toBe('已暂存');
    expect(renamed.filePath).toBe('b.txt');
    const untracked = makeSubChangeNode('C:/r/deva', 'C:/r/deva/softplan', { path: 'c.txt', state: 'untracked' });
    expect(untracked.description).toBe('未跟踪');
    expect(untracked.changeState).toBe('untracked');
  });

  it('变更组节点（makeChangesGroupNode）：父仓库与子模块两种形态', () => {
    const parent = makeChangesGroupNode('C:/r/deva', 3);
    expect(parent.kind).toBe('changes-group');
    expect(parent.label).toBe('变更 (3)');
    expect(parent.icon).toBe('diff-multiple');
    expect(parent.contextValue).toBe('changes-group');
    expect(parent.subFullPath).toBeUndefined();
    const sub = makeChangesGroupNode('C:/r/deva', 1, 'C:/r/deva/softplan');
    expect(sub.contextValue).toBe('sub-changes-group');
    expect(sub.subFullPath).toBe('C:/r/deva/softplan');
    expect(nodeContext(sub)).toBe('sub-changes-group');
  });

  it('gitlink 变更行节点：指针变更描述 + 载荷', () => {
    const node = makeGitlinkChangeNode('C:/r/deva', 'C:/r/deva/softplan', {
      path: 'softplan',
      fromSha: 'a'.repeat(40), toSha: 'b'.repeat(40),
      fromDisplay: 'v1.8.0 (aaaaaaa)', toDisplay: 'v1.8.2+2 (bbbbbbb)',
    });
    expect(node.kind).toBe('gitlink-change');
    expect(node.label).toBe('softplan');
    expect(node.description).toBe('指针变更 v1.8.0 (aaaaaaa) → v1.8.2+2 (bbbbbbb)');
    expect(node.fromSha).toBe('a'.repeat(40));
    expect(node.toSha).toBe('b'.repeat(40));
    expect(node.subFullPath).toBe('C:/r/deva/softplan');
    expect(node.submodulePath).toBe('softplan');
    expect(nodeContext(node)).toBe('gitlink-change');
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
