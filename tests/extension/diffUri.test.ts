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
