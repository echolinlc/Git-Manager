// tests/extension/gitlinkDetail.test.ts
import { describe, it, expect, vi } from 'vitest';

// vscode 模块在单测环境不可用（仅 build/运行时由 VSCode 提供）——mock 掉
vi.mock('vscode', () => ({}));

import { renderGitlinkDetail } from '../../src/scm/gitlinkDetail.js';
import type { PointerChange, VersionInfo } from '../../src/git/types.js';

function mkVersion(sha: string, display: string): VersionInfo {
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
      current: { sha: '2'.repeat(40), version: mkVersion('2'.repeat(40), 'v1.9.0 (2222222)') },
      locked: { sha: '1'.repeat(40), version: mkVersion('1'.repeat(40), 'v1.8.0 (1111111)') },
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
      current: { sha: '2'.repeat(40), version: mkVersion('2'.repeat(40), 'v1.9.0') },
      locked: { sha: '1'.repeat(40), version: mkVersion('1'.repeat(40), 'v1.8.0') },
      changes: [],
    });
    expect(html).toContain('漂移');
  });

  it('一致状态不标注漂移', () => {
    const html = renderGitlinkDetail({
      repoPath: 'E:/r/deva', subPath: 'softplan',
      current: { sha: '1'.repeat(40), version: mkVersion('1'.repeat(40), 'v1.8.0') },
      locked: { sha: '1'.repeat(40), version: mkVersion('1'.repeat(40), 'v1.8.0') },
      changes: [],
    });
    expect(html).not.toContain('漂移');
    expect(html).toContain('与锁定一致');
  });

  it('HTML 转义提交主题', () => {
    const changes2: PointerChange[] = [{
      commit: { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', subject: '<script>alert(1)</script>', author: 'x', date: '' },
      path: 's', fromSha: '1'.repeat(40), toSha: '2'.repeat(40),
    }];
    const html = renderGitlinkDetail({
      repoPath: 'E:/r', subPath: 's',
      current: { sha: '2'.repeat(40), version: mkVersion('2'.repeat(40), 'v1') },
      locked: { sha: '1'.repeat(40), version: mkVersion('1'.repeat(40), 'v1') },
      changes: changes2,
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });
});
