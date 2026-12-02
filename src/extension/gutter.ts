// src/extension/gutter.ts
import * as vscode from 'vscode';
import { execGit } from '../git/exec.js';
import { createDebouncer } from './store.js';

/** 行级变更标记：未暂存红条、已暂存绿条（对照原生 gutter 行为） */
export class GutterManager {
  private added = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('gitDecoration.addedResourceColor'),
    isWholeLine: true,
    overviewRulerColor: new vscode.ThemeColor('gitDecoration.addedResourceColor'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private modified = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('gitDecoration.modifiedResourceColor'),
    isWholeLine: true,
    overviewRulerColor: new vscode.ThemeColor('gitDecoration.modifiedResourceColor'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private debouncedRefresh = createDebouncer(500, () => void this.refreshActive());

  constructor(private output?: { appendLine(s: string): void }) {
    vscode.window.onDidChangeActiveTextEditor(() => void this.refreshActive());
    vscode.workspace.onDidSaveTextDocument(() => this.debouncedRefresh());
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (vscode.window.activeTextEditor?.document === e.document) this.debouncedRefresh();
    });
  }

  async refreshActive(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    await this.refreshEditor(editor);
  }

  async refreshEditor(editor: vscode.TextEditor): Promise<void> {
    const file = editor.document.uri;
    if (file.scheme !== 'file') return;
    const repoRoot = await findRepoRoot(file.fsPath);
    if (!repoRoot) return;
    const rel = file.fsPath.replace(/\\/g, '/').slice(repoRoot.replace(/\\/g, '/').length + 1);
    // 未暂存行：git diff -u0 -- rel 解析 @@ 行号；已暂存行：git diff -u0 --cached
    const unstaged = await changedLines(repoRoot, ['diff', '-u0', '--', rel]);
    const staged = await changedLines(repoRoot, ['diff', '-u0', '--cached', '--', rel]);
    // 已暂存且工作区无再修改的行 → 绿；仅工作区修改 → 红
    const modifiedRanges = unstaged.map((l) => new vscode.Range(l - 1, 0, l - 1, 0));
    const stagedRanges = staged.filter((l) => !unstaged.includes(l)).map((l) => new vscode.Range(l - 1, 0, l - 1, 0));
    editor.setDecorations(this.modified, modifiedRanges);
    editor.setDecorations(this.added, stagedRanges);
  }

  dispose(): void {
    this.added.dispose();
    this.modified.dispose();
  }
}

async function findRepoRoot(fileFsPath: string): Promise<string | undefined> {
  const r = await execGit(['rev-parse', '--show-toplevel'], {
    cwd: fileFsPath, allowNonZero: true,
  });
  return r.exitCode === 0 ? r.stdout.trim().replace(/\\/g, '/') : undefined;
}

/**
 * 解析 diff hunk 的 @@ 行号为行集合。
 * 正则捕获起始行与行数，count>1 时 push start..start+count-1 全部行
 *（-u0 下多数 hunk 单行，但新增连续行会合并为多行 hunk）。
 * 删除行无法标记（文件中已无该行），与原生一致。
 */
export function parseHunkLines(diffOutput: string): number[] {
  const lines: number[] = [];
  for (const m of diffOutput.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let l = start; l < start + Math.max(count, 1); l++) {
      lines.push(l);
    }
  }
  return lines;
}

async function changedLines(repoRoot: string, args: string[]): Promise<number[]> {
  const r = await execGit(args, { cwd: repoRoot, allowNonZero: true });
  if (r.exitCode !== 0) return [];
  return parseHunkLines(r.stdout);
}
