// src/git/graphData.ts
import { execGit } from './exec.js';

export interface GraphCommit {
  sha: string;
  parents: string[];
  decorations: string[]; // HEAD -> main, tag: v1.0, origin/main → 归一化为名字
  subject: string;
  author: string;
  date: string;
  /** 该提交变更的子模块指针（相对路径；仅 from !== to 的提交记录） */
  submodules: { path: string; fromSha: string; toSha: string }[];
  /** 懒加载：提交的变更文件（getCommitFiles 填充） */
  files?: { state: string; path: string }[];
}

export interface GraphData {
  headSha: string;
  commits: GraphCommit[];
}

/** 解析一行 log 输出（NUL 分隔：sha\0parents\0decorations\0subject\0author\0date） */
export function parseLogLine(line: string): {
  sha: string; parents: string[]; decorations: string[]; subject: string; author: string; date: string;
} {
  const [sha, parentsRaw, decoRaw, subject, author, date] = line.split('\x00');
  return {
    sha,
    parents: parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [],
    decorations: decoRaw
      ? decoRaw.split(', ').map((d) => d.replace(/^HEAD -> /, '').replace(/^tag: /, '').trim()).filter(Boolean)
      : [],
    subject: subject ?? '',
    author: author ?? '',
    date: date ?? '',
  };
}

/** 泳道分配：贪心——提交沿用已有泳道；未定位的 parent 预分配（首个沿用、其余开新泳道） */
export function assignLanes(commits: { sha: string; parents: string[] }[]): Map<string, number> {
  const lanes = new Map<string, number>();
  let nextLane = 0;
  for (const c of commits) {
    // 已被更早提交作为 parent 预分配泳道的沿用；否则开新泳道
    let lane = lanes.get(c.sha);
    if (lane === undefined) {
      lane = nextLane++;
    }
    lanes.set(c.sha, lane);
    // parents：首个未定位的沿用本提交泳道（直线不换道），其余各开新泳道（分叉）
    for (const p of c.parents) {
      if (!lanes.has(p)) {
        lanes.set(p, lane);
        lane = nextLane++;
      }
    }
  }
  return lanes;
}

/** 读取提交图数据（含每提交变更的子模块 gitlink 快照） */
export async function getGraphData(repoPath: string, limit: number): Promise<GraphData> {
  const log = await execGit([
    'log', '--all', '--topo-order',
    '--format=%H%x00%P%x00%D%x00%s%x00%an%x00%aI',
    '-n', String(limit),
  ], { cwd: repoPath, allowNonZero: true });
  if (log.exitCode !== 0) return { headSha: '', commits: [] };

  const head = await execGit(['rev-parse', 'HEAD'], { cwd: repoPath, allowNonZero: true });
  const headSha = head.exitCode === 0 ? head.stdout.trim() : '';
  const commits: GraphCommit[] = [];
  for (const line of log.stdout.split('\n')) {
    if (!line.trim()) continue;
    const p = parseLogLine(line);
    commits.push({ ...p, submodules: [] });
  }
  // 每提交的子模块指针：查询 .gitmodules 的路径集合，逐提交一次 ls-tree（多路径一次查）
  const subPaths = await listSubmodulePaths(repoPath);
  if (subPaths.length) {
    for (const c of commits) {
      if (!c.parents.length) continue; // 根提交无 parent 无法对比，跳过
      const [cur, prev] = await Promise.all([
        gitlinksAt(repoPath, c.sha, subPaths),
        gitlinksAt(repoPath, c.parents[0], subPaths),
      ]);
      for (const sp of subPaths) {
        const to = cur.get(sp);
        const from = prev.get(sp) ?? '';
        // 路径在本提交不存在（新建前）或两侧一致时不记
        if (!to || from === to) continue;
        c.submodules.push({ path: sp, fromSha: from, toSha: to });
      }
    }
  }
  return { headSha, commits };
}

async function listSubmodulePaths(repoPath: string): Promise<string[]> {
  const cfg = await execGit(['config', '-f', '.gitmodules', '--list'], { cwd: repoPath, allowNonZero: true });
  if (cfg.exitCode !== 0) return [];
  const paths: string[] = [];
  for (const m of cfg.stdout.matchAll(/submodule\.[^.]+\.path=(.+)/g)) {
    paths.push(m[1].trim());
  }
  return paths;
}

/** 一次 ls-tree 查询多个子模块路径的 gitlink SHA（非 gitlink 路径不出现） */
async function gitlinksAt(repoPath: string, commit: string, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!paths.length) return out;
  const r = await execGit(['ls-tree', commit, '--', ...paths], { cwd: repoPath, allowNonZero: true });
  if (r.exitCode !== 0) return out;
  for (const line of r.stdout.split('\n')) {
    const cols = line.trim().split(/\s+/);
    // <mode> <type> <sha>\t<path>
    if (cols.length < 4 || cols[0] !== '160000') continue;
    const path = cols.slice(3).join(' ');
    out.set(path, cols[2]);
  }
  return out;
}

/** 懒加载：单提交的变更文件列表（name-status） */
export async function getCommitFiles(repoPath: string, sha: string): Promise<{ state: string; path: string }[]> {
  const r = await execGit(['show', '--name-status', '--format=', sha], { cwd: repoPath, allowNonZero: true });
  if (r.exitCode !== 0) return [];
  const stateMap: Record<string, string> = { A: '新增', M: '修改', D: '删除', R: '重命名' };
  return r.stdout.split('\n').filter((l) => l.trim()).map((l) => {
    const [st, ...rest] = l.split('\t');
    return { state: stateMap[st] ?? st, path: rest.join('\t') };
  });
}
