// tests/extension/gutter.test.ts
import { describe, it, expect, vi } from 'vitest';

// vscode 模块在单测环境不可用（仅 build/运行时由 VSCode 提供）——mock 掉
vi.mock('vscode', () => ({}));

import { parseHunkLines } from '../../src/extension/gutter.js';

describe('parseHunkLines（gutter 行号解析纯函数）', () => {
  it('单行 hunk 解析起始行', () => {
    const diff = [
      'diff --git a/f.txt b/f.txt',
      '@@ -3,1 +3,1 @@',
      '-old',
      '+new',
    ].join('\n');
    expect(parseHunkLines(diff)).toEqual([3]);
  });

  it('多行新增 hunk 展开为行区间', () => {
    const diff = [
      '@@ -0,0 +1,3 @@',
      '+a',
      '+b',
      '+c',
    ].join('\n');
    expect(parseHunkLines(diff)).toEqual([1, 2, 3]);
  });

  it('无行数的 hunk 头默认 count=1', () => {
    expect(parseHunkLines('@@ -5 +5 @@')).toEqual([5]);
  });

  it('无 hunk 输出返回空数组', () => {
    expect(parseHunkLines('no hunks here')).toEqual([]);
  });

  it('多个 hunk 逐个解析', () => {
    const diff = '@@ -1 +10,2 @@\n@@ -20 +30 @@';
    expect(parseHunkLines(diff)).toEqual([10, 11, 30]);
  });
});
