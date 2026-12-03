// tests/extension/lockGuard.test.ts
import { describe, it, expect } from 'vitest';
import { evaluateHeadTip } from '../../src/extension/lockGuard.js';

describe('evaluateHeadTip（锁定前置检查纯函数）', () => {
  it('detached HEAD：拒绝', () => {
    const r = evaluateHeadTip(undefined, 'a'.repeat(40), 'b'.repeat(40));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('detached');
  });

  it('分支落后于远程尖端：拒绝', () => {
    const r = evaluateHeadTip('main', 'a'.repeat(40), 'b'.repeat(40));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('落后');
    expect(r.reason).toContain('main');
  });

  it('分支在远程尖端：允许', () => {
    const sha = 'a'.repeat(40);
    const r = evaluateHeadTip('main', sha, sha);
    expect(r.ok).toBe(true);
  });

  it('无远程跟踪分支的本地分支尖端：允许', () => {
    const sha = 'a'.repeat(40);
    const r = evaluateHeadTip('develop', sha, undefined);
    expect(r.ok).toBe(true);
  });
});
