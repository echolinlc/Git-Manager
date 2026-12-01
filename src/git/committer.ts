// src/git/committer.ts
import { execGit } from './exec.js';

export interface CommitPointerResult {
  repoPath: string;
  success: boolean;
  /** 成功时为新提交 SHA */
  commitSha?: string;
  error?: string;
}

/** 提交子模块指针变更（设计文档 §9.4）：git add 指定路径 + commit */
export async function commitPointerChanges(
  repoPath: string,
  submodulePaths: string[],
  message: string
): Promise<CommitPointerResult> {
  try {
    await execGit(['add', '--', ...submodulePaths], { cwd: repoPath });
    // 无暂存变更 → nothing to commit（范围限定到请求路径，不把无关暂存卷入）
    const check = await execGit(['diff', '--cached', '--quiet', '--', ...submodulePaths], {
      cwd: repoPath, allowNonZero: true,
    });
    if (check.exitCode === 0) {
      return { repoPath, success: false, error: 'nothing to commit' };
    }
    // pathspec 限定提交：只提交这些路径的暂存变更
    const out = await execGit(['commit', '-m', message, '--', ...submodulePaths], { cwd: repoPath });
    const sha = (await execGit(['rev-parse', 'HEAD'], { cwd: repoPath })).stdout.trim();
    return { repoPath, success: true, commitSha: sha, error: out.stderr || undefined };
  } catch (err) {
    return { repoPath, success: false, error: String(err) };
  }
}
