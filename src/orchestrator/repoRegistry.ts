// src/orchestrator/repoRegistry.ts
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'fs';
import { join, basename } from 'path';
import { execGit } from '../git/exec.js';
import type { RepoSnapshot } from '../git/types.js';
import { scanRepo } from '../git/repoScanner.js';

/** 仓库列表存取：JSON 文件，字符串数组（绝对路径），去重保序 */
export function loadRepoList(configPath: string): string[] {
  try {
    const raw = readFileSync(configPath, 'utf8');
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return [...new Set(arr.filter((x): x is string => typeof x === 'string'))];
  } catch {
    return [];
  }
}

export function saveRepoList(configPath: string, paths: string[]): void {
  writeFileSync(configPath, JSON.stringify([...new Set(paths)], null, 2));
}

/**
 * 扫描目录发现 git 仓库：直接子目录 + 一层分组目录（如用户把
 * deva/devb/devc 收在一个 group 目录下），不更深递归（设计文档 §4.1）。
 */
export async function scanDirForRepos(dir: string): Promise<string[]> {
  const found: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir, { withFileTypes: true }).map((e) => e.name);
  } catch {
    return found;
  }
  for (const name of entries) {
    const full = join(dir, name);
    if (await isGitRepo(full)) {
      found.push(full);
      continue;
    }
    // 一层分组：非仓库目录才下探一层
    if (!existsSync(full)) continue;
    let subEntries: string[];
    try {
      subEntries = readdirSync(full, { withFileTypes: true }).map((e) => e.name);
    } catch {
      continue; // 普通文件等，跳过
    }
    for (const sub of subEntries) {
      const subFull = join(full, sub);
      if (await isGitRepo(subFull)) found.push(subFull);
    }
  }
  return found;
}

async function isGitRepo(path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  try {
    const r = await execGit(['rev-parse', '--is-inside-work-tree'], { cwd: path, allowNonZero: true });
    return r.exitCode === 0 && r.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

/** 校验仓库列表：标记失效路径（设计文档 §11 仓库路径失效行） */
export async function validateRepos(paths: string[]): Promise<{ path: string; name: string; valid: boolean; snapshot?: RepoSnapshot; error?: string }[]> {
  return Promise.all(paths.map(async (p) => {
    const snapshot = await scanRepo(p);
    return {
      path: p,
      name: basename(p),
      valid: snapshot.valid,
      snapshot: snapshot.valid ? snapshot : undefined,
      error: snapshot.error,
    };
  }));
}
