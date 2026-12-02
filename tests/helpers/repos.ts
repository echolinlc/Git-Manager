// tests/helpers/repos.ts
import { spawnSync } from 'child_process';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/** 创建唯一临时目录 */
export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'gitmgr-'));
}

/** 在 cwd 执行 git 命令，失败即抛错，返回 stdout */
export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  }
  return r.stdout;
}

/** 初始化一个带首次提交的仓库，返回仓库路径 */
export function initRepo(parentDir: string, name: string): string {
  const dir = join(parentDir, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@test.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  commitFile(dir, 'README.md', `# ${name}\n`, 'init');
  return dir;
}

/** 写文件并提交（自动创建父目录） */
export function commitFile(cwd: string, file: string, content: string, msg: string): void {
  mkdirSync(join(cwd, file, '..'), { recursive: true });
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-m', msg);
}

/** 在 cwd 上创建标签（轻量标签，指向 HEAD） */
export function createTag(cwd: string, tag: string): void {
  git(cwd, 'tag', tag);
}

/**
 * 构建带子模块的仓库：创建独立源仓库 srcRepo（含 ncommits 个提交），
 * 以子模块形式加入 parentRepo（路径为 name，即 parentRepo/name）并提交 gitlink。
 * 返回源仓库路径（parentDir/name-src）。
 */
export function addSubmodule(
  parentDir: string,
  parentRepo: string,
  name: string,
  ncommits: number
): string {
  // 源仓库已存在时复用（同一 tempDir 下多个父仓库挂同一 <name>-src，
  // 多仓库编排 fixture 依赖此语义：各仓库的子模块指向同一源仓库），
  // ncommits 仅在新建时生效。
  const src = join(parentDir, `${name}-src`);
  if (!existsSync(src)) {
    const created = initRepo(parentDir, `${name}-src`);
    for (let i = 1; i < ncommits; i++) {
      commitFile(created, `f${i}.txt`, `content ${i}\n`, `commit ${i}`);
    }
  }
  git(parentRepo, '-c', 'protocol.file.allow=always', 'submodule', 'add', src, name);
  git(parentRepo, 'commit', '-m', `add submodule ${name}`);
  return src;
}

/** 在子模块源仓库追加提交；pushPointer=true 时同时推进父仓库指针 */
export function advanceSubmodule(
  parentDir: string,
  parentRepo: string,
  name: string,
  msg: string,
  pushPointer: boolean
): void {
  const src = join(parentDir, `${name}-src`);
  commitFile(src, `adv-${Date.now()}.txt`, 'x\n', msg);
  if (pushPointer) {
    git(parentRepo, 'add', name);
    git(parentRepo, 'commit', '-m', `bump ${name}: ${msg}`);
  }
}
