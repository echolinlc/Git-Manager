// tests/git/facade.test.ts
import { describe, it, expect } from 'vitest';
import * as facade from '../../src/git/index.js';

describe('facade exports', () => {
  it('导出全部函数型 API 且为函数', () => {
    const fns = [
      'execGit', 'setGitLogger',
      'scanRepo', 'getHeadState', 'listBranches', 'listTags', 'isDirty',
      'scanSubmodules', 'parseSubmoduleStatus',
      'buildRefIndex', 'pickBestTag',
      'resolveVersion',
      'planSwitch', 'executeSwitch',
      'updateDevLatest', 'updateSubmodulesLatest', 'updateSubmodulesLatestAndLock',
      'commitPointerChanges',
      'rollbackToPoint',
      'getPointerHistory',
    ];
    for (const name of fns) {
      expect(typeof (facade as Record<string, unknown>)[name], `export ${name}`).toBe('function');
    }
  });

  it('导出类与错误类型', () => {
    expect(typeof facade.GitError).toBe('function');
    expect(typeof facade.SubmoduleDirtyError).toBe('function');
    expect(new facade.SubmoduleDirtyError('x') instanceof Error).toBe(true);
  });
});
