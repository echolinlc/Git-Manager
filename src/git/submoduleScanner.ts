// src/git/submoduleScanner.ts — Task 5 将完整实现，本文件先提供 scanSubmodules 桩
import { join } from 'path';
import { execGit } from './exec.js';
import type { SubmoduleState } from './types.js';

/** 递归采集 repoPath 下直接子模块状态（本任务先实现核心逻辑，Task 5 补解析纯函数与嵌套测试） */
export async function scanSubmodules(repoPath: string): Promise<SubmoduleState[]> {
  const out = await execGit(['submodule', 'status', '--cached'], {
    cwd: repoPath, allowNonZero: true,
  });
  if (out.exitCode !== 0) return [];
  const states: SubmoduleState[] = [];
  for (const line of out.stdout.split('\n')) {
    if (!line.trim()) continue;
    const marker = line[0];
    const sha = line.slice(1, 41);
    const rest = line.slice(42).trim();
    const path = rest.split(/\s+/)[0] ?? '';
    if (!/^[0-9a-f]{40}$/.test(sha) || !path) continue;
    const fullPath = join(repoPath, path);
    const state: SubmoduleState = {
      path, fullPath,
      initialized: marker !== '-',
      recordedSha: sha,
      dirty: false,
      conflict: marker === 'U',
      nested: [],
    };
    if (marker !== '-') {
      const head = await execGit(['rev-parse', 'HEAD'], {
        cwd: fullPath, allowNonZero: true,
      });
      if (head.exitCode === 0) {
        state.headSha = head.stdout.trim();
        const st = await execGit(['status', '--porcelain'], {
          cwd: fullPath, allowNonZero: true,
        });
        state.dirty = st.exitCode === 0 && st.stdout.trim().length > 0;
        state.nested = await scanSubmodules(fullPath);
      } else {
        state.initialized = false;
      }
    }
    states.push(state);
  }
  return states;
}
