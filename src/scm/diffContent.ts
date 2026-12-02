// src/scm/diffContent.ts
import * as vscode from 'vscode';
import { execGit } from '../git/exec.js';
import { buildGitmgrUriString, parseGitmgrUriPath } from './diffUri.js';

export const GITMGR_SCHEME = 'gitmgr';

class GitmgrContentProvider implements vscode.TextDocumentContentProvider {
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const parsed = parseGitmgrUriPath(uri.path);
    if (!parsed) return '';
    // untracked 文件 diff 左侧无原始内容
    if (parsed.sha === 'empty') return '';
    const showSpec = parsed.sha === 'index' ? `:0:${parsed.filePath}` : `${parsed.sha}:${parsed.filePath}`;
    const r = await execGit(['show', showSpec], { cwd: parsed.repoPath, allowNonZero: true });
    return r.exitCode === 0 ? r.stdout : '';
  }
}

/** 打开 diff：左侧 index（staged）或 baseSha，右侧工作区文件 */
export async function openSubmoduleDiff(
  repoPath: string,
  filePath: string,
  opts: { baseSha?: string; baseLabel?: string; staged?: boolean },
): Promise<void> {
  const sha = opts.staged ? 'index' : opts.baseSha ?? 'HEAD';
  const leftUri = vscode.Uri.parse(buildGitmgrUriString(repoPath, sha, filePath));
  const rightUri = vscode.Uri.file(`${repoPath.replace(/\\/g, '/')}/${filePath}`);
  const label = opts.staged ? 'HEAD(暂存)' : opts.baseLabel ?? sha.slice(0, 7);
  await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, `${filePath} (${label} ⟷ 工作区)`);
}

export function registerDiffContentProvider(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(GITMGR_SCHEME, new GitmgrContentProvider()),
  );
}
