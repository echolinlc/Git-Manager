// src/orchestrator/repoRegistry.ts
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'fs';
import { join, basename } from 'path';
import { execGit } from '../git/exec.js';
import type { RepoSnapshot } from '../git/types.js';
import { scanRepo } from '../git/repoScanner.js';

/**
 * 路径 p 是否位于任一 base 目录之下（含与 base 相等，归一化比较）。
 * 工作区作用域迁移/裁剪的基础判定（对齐原生 Git 扩展：管理列表以当前
 * 打开文件夹为准）。
 */
export function isUnderFolders(folders: string[], p: string): boolean {
  const np = normalizeRepoPath(p);
  return folders.some((f) => {
    const nf = normalizeRepoPath(f).replace(/\/+$/, '');
    return np === nf || np.startsWith(`${nf}/`);
  });
}

/**
 * 从旧 Global 列表中挑出属于当前工作区的路径（跨目录路径不迁移）。
 * 历史版本把 repoPaths 存在 Global 导致仓库列表泄漏到所有窗口；
 * 迁移时只把位于当前工作区目录下的路径带入工作区设置，Global 值保留
 * 不动（其他窗口各自完成同样迁移），此后不再读取。
 */
export function pickPathsUnderFolders(paths: string[], folders: string[]): string[] {
  if (!folders.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    if (!isUnderFolders(folders, p)) continue;
    const key = normalizeRepoPath(p);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/**
 * 裁剪管理列表：剔除「不在任何工作区目录下 且 磁盘已失效」的路径。
 * 工作区内的路径一律保留（失效行 ⚠ 用于提示）；工作区外但磁盘有效的
 * 路径保留（手动「添加仓库」加入的工作区外仓库，显式意图）。
 * isValid 注入磁盘校验（异步 IO），保持本函数纯（单测覆盖）。
 */
export function pruneOutsideInvalid(
  configured: string[],
  folders: string[],
  isValid: (p: string) => boolean,
): { kept: string[]; removed: string[] } {
  const kept: string[] = [];
  const removed: string[] = [];
  for (const p of configured) {
    if (!folders.length || isUnderFolders(folders, p) || isValid(p)) kept.push(p);
    else removed.push(p);
  }
  return { kept, removed };
}

/**
 * 合并已配置与扫描发现的仓库路径（去重保序），并剔除子模块目录
 * （subDirs 为 normalizeRepoPath 归一化的绝对路径集合，来自
 * collectSubmodulePaths）。自动扫描合并与迁移清理共用。
 */
export function mergeDiscovered(configured: string[], found: string[], subDirs: Set<string>): string[] {
  return [...new Set([...configured, ...found])].filter((p) => !subDirs.has(normalizeRepoPath(p)));
}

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

/** 路径归一化：正斜杠 + win32 小写（集合比较用） */
export function normalizeRepoPath(p: string): string {
  const n = p.replace(/\\/g, '/');
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

/**
 * 收集一组仓库的一级子模块绝对目录（解析 .gitmodules 的 submodule.*.path），
 * 归一化为正斜杠路径。扫描发现仓库后用于剔除"恰好是别的仓库子模块"的目录
 * （子模块目录本身是有效 git 仓库，会被 scanDirForRepos 误发现，§4.1）。
 */
export async function collectSubmodulePaths(repoPaths: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const repo of repoPaths) {
    const cfg = await execGit(['config', '-f', '.gitmodules', '--list'], {
      cwd: repo, allowNonZero: true,
    });
    for (const line of cfg.stdout.split('\n')) {
      // submodule.<name>.path=<path>（name 可能含点，从两端锚定解析）
      const m = line.match(/^submodule\.(.+)\.path=(.+)$/);
      if (m) out.add(normalizeRepoPath(join(repo, m[2].trim())));
    }
  }
  return out;
}

/**
 * 扫描目录发现 git 仓库：直接子目录 + 一层分组目录（如用户把
 * deva/devb/devc 收在一个 group 目录下），不更深递归（设计文档 §4.1）。
 * knownSubmodulePaths：已知子模块目录集合（normalizeRepoPath 归一化），
 * 命中的发现结果剔除（避免父仓库的子模块被注册为独立仓库）。
 */
export async function scanDirForRepos(
  dir: string,
  knownSubmodulePaths?: Set<string>,
): Promise<string[]> {
  const found: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir, { withFileTypes: true }).map((e) => e.name);
  } catch {
    return found;
  }
  const skip = knownSubmodulePaths;
  // 扫描跳过的目录名：IDE 配置目录等（不是仓库，也不该下探）
  const skipNames = new Set(['.vscode', '.idea', 'node_modules']);
  for (const name of entries) {
    if (skipNames.has(name) || name.startsWith('.')) continue;
    const full = join(dir, name);
    if (skip?.has(normalizeRepoPath(full))) continue;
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
      if (sub.startsWith('.')) continue;
      const subFull = join(full, sub);
      if (skip?.has(normalizeRepoPath(subFull))) continue;
      if (await isGitRepo(subFull)) found.push(subFull);
    }
  }
  return found;
}

async function isGitRepo(path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  // 必须是仓库根：`.git` 直接位于 path 内（目录或文件形式）。
  // 不能用 rev-parse --is-inside-work-tree：它对仓库内的任意子目录
  // （如 .vscode/）都返回 true，会把仓库内部的普通目录误判为仓库。
  return existsSync(join(path, '.git'));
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
