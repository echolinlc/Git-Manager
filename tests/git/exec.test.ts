// tests/git/exec.test.ts
import { describe, it, expect } from 'vitest';
import { execGit, GitError, setGitLogger } from '../../src/git/exec.js';

describe('execGit', () => {
  it('执行成功命令并返回 stdout', async () => {
    const r = await execGit(['--version'], { cwd: process.cwd() });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/^git version/);
  });

  it('非零退出时抛出 GitError，含命令与 stderr', async () => {
    await expect(
      execGit(['rev-parse', ' definitely-not-a-ref'], { cwd: process.cwd() })
    ).rejects.toThrow(GitError);
  });

  it('allowNonZero 时不抛错并返回退出码', async () => {
    const r = await execGit(['rev-parse', 'no-such-ref'], {
      cwd: process.cwd(),
      allowNonZero: true,
    });
    expect(r.exitCode).not.toBe(0);
  });

  it('日志钩子收到完整命令行', async () => {
    const lines: string[] = [];
    setGitLogger((l) => lines.push(l));
    await execGit(['--version'], { cwd: process.cwd() });
    setGitLogger(null);
    expect(lines.some((l) => l.includes('git --version'))).toBe(true);
  });
});
