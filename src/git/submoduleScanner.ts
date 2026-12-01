// src/git/submoduleScanner.ts
import { join } from 'path';
import { execGit } from './exec.js';
import type { SubmoduleState } from './types.js';

export interface ParsedStatusLine {
  marker: ' ' | '-' | '+' | 'U';
  sha: string;
  path: string;
}

/**
 * 解析 `git submodule status` 输出。
 * 行格式：<marker><40位sha> <path> (<describe>)
 * marker: ' ' 正常 / '-' 未初始化 / '+' 检出与记录不一致 / 'U' 合并冲突
 */
export function parseSubmoduleStatus(output: string): ParsedStatusLine[] {
  const result: ParsedStatusLine[] = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const marker = line[0] as ParsedStatusLine['marker'];
    const sha = line.slice(1, 41);
    const rest = line.slice(42).trim();
    const path = rest.split(/\s+/)[0] ?? '';
    if (!/^[0-9a-f]{40}$/.test(sha) || !path) continue;
    result.push({ marker, sha, path });
  }
  return result;
}

/**
 * 递归采集 repoPath 下直接子模块状态。
 * 自递归：对每个已初始化子模块目录再调一次本函数，避免依赖
 * `--recursive` 输出路径的歧义语义（设计文档 §12 显式逐个同步原则）。
 * `--cached`：行内 SHA 为父仓库记录的 gitlink SHA（漂移场景下
 * 不加 --cached 会输出检出 SHA，导致漂移检测失效）。
 */
export async function scanSubmodules(repoPath: string): Promise<SubmoduleState[]> {
  const out = await execGit(['submodule', 'status', '--cached'], {
    cwd: repoPath, allowNonZero: true,
  });
  if (out.exitCode !== 0) return [];
  const parsed = parseSubmoduleStatus(out.stdout);
  const states: SubmoduleState[] = [];
  for (const entry of parsed) {
    const fullPath = join(repoPath, entry.path);
    const state: SubmoduleState = {
      path: entry.path,
      fullPath,
      initialized: entry.marker !== '-',
      recordedSha: entry.sha,
      dirty: false,
      conflict: entry.marker === 'U',
      nested: [],
    };
    if (entry.marker !== '-') {
      const head = await execGit(['rev-parse', 'HEAD'], {
        cwd: fullPath, allowNonZero: true,
      });
      if (head.exitCode === 0) {
        state.headSha = head.stdout.trim();
        const dirty = await execGit(['status', '--porcelain'], {
          cwd: fullPath, allowNonZero: true,
        });
        state.dirty = dirty.exitCode === 0 && dirty.stdout.trim().length > 0;
        state.nested = await scanSubmodules(fullPath);
      } else {
        // 目录存在但不是可用仓库（如空目录），按未初始化对待
        state.initialized = false;
        state.headSha = undefined;
      }
    }
    states.push(state);
  }
  return states;
}
