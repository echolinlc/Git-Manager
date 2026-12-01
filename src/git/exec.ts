// src/git/exec.ts
import { spawn } from 'child_process';

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ExecOptions {
  cwd: string;
  /** 毫秒，默认 30000 */
  timeoutMs?: number;
  /** true 时不因非零退出码抛错 */
  allowNonZero?: boolean;
}

export class GitError extends Error {
  constructor(
    public command: string,
    public exitCode: number,
    public stderr: string
  ) {
    super(`git ${command} failed (exit ${exitCode}): ${stderr.trim()}`);
    this.name = 'GitError';
  }
}

export type GitLogger = (line: string) => void;
let logger: GitLogger | null = null;

/** 视图层接入输出通道时调用；传 null 关闭 */
export function setGitLogger(fn: GitLogger | null): void {
  logger = fn;
}

export function execGit(args: string[], opts: ExecOptions): Promise<GitResult> {
  const command = args.join(' ');
  const timeoutMs = opts.timeoutMs ?? 30_000;
  logger?.(`[${opts.cwd}] git ${command}`);
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: opts.cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new GitError(command, -1, `timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new GitError(command, -1, String(err)));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const result: GitResult = { stdout, stderr, exitCode: code ?? -1 };
      if (code !== 0 && !opts.allowNonZero) {
        logger?.(`[git] exit ${code}: ${stderr.trim().split('\n')[0] ?? ''}`);
        reject(new GitError(command, code ?? -1, stderr));
      } else {
        resolve(result);
      }
    });
  });
}
