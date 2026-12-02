// src/git/submoduleChanges.ts
import { execGit } from './exec.js';

export interface SubmoduleChange {
  /** 相对子模块根的路径 */
  path: string;
  /** staged: 已暂存（对比 index）；unstaged: 已修改未暂存；untracked: 未跟踪 */
  state: 'staged' | 'unstaged' | 'untracked';
  renameFrom?: string;
}

/** 中间态：带 x/y 原始状态位（归一化前） */
interface RawChange {
  path: string;
  x: string;
  y: string;
  renameFrom?: string;
}

/**
 * 解析 `git status --porcelain=v1 -z` 输出。
 * 每条 NUL 分隔：XY<space>path；重命名成对（origPath 紧随其后）。
 * X=index 状态，Y=worktree 状态。
 * 一个路径同时有 staged+unstaged（如 `MM`）时输出两条记录，
 * 与 VSCode SCM 面板的分组语义一致（同一文件出现在两个资源组）。
 */
export function parseSubmoduleChangeLines(output: string): SubmoduleChange[] {
  const parts = output.split('\0').filter((p) => p.length > 0);
  const raws: RawChange[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    let path = entry.slice(3);
    let renameFrom: string | undefined;
    if ((x === 'R' || x === 'C') && i + 1 < parts.length) {
      renameFrom = parts[i + 1];
      i++;
    }
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1); // 引号包裹的含空格路径
    raws.push({ path, x, y, renameFrom });
  }
  const result: SubmoduleChange[] = [];
  for (const r of raws) {
    if (r.x === '?' && r.y === '?') {
      result.push({ path: r.path, state: 'untracked', renameFrom: r.renameFrom });
      continue;
    }
    // staged 条目：X 非 ' ' 非 '?'（index 与 HEAD/index 有差异）
    if (r.x !== ' ' && r.x !== '?') {
      result.push({ path: r.path, state: 'staged', renameFrom: r.renameFrom });
    }
    // unstaged 条目：Y 非 ' ' 非 '?'（worktree 与 index 有差异）
    if (r.y !== ' ' && r.y !== '?') {
      result.push({ path: r.path, state: 'unstaged', renameFrom: r.renameFrom });
    }
  }
  return result;
}

/** 读取子模块内部工作区变更（子模块根绝对路径） */
export async function getSubmoduleChanges(subFullPath: string): Promise<SubmoduleChange[]> {
  const out = await execGit(['status', '--porcelain=v1', '-z'], { cwd: subFullPath });
  return parseSubmoduleChangeLines(out.stdout);
}
