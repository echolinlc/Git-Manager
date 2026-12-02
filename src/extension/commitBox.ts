// src/extension/commitBox.ts
import * as vscode from 'vscode';
import { execGit } from '../git/exec.js';

/**
 * 仓库提交：先展示变更摘要，输入信息，提交（全部暂存 or 仅已暂存）。
 * mode='all' 时先 git add -A（含 gitlink 指针变更）再提交；
 * mode='staged' 时只提交已暂存内容。
 */
export async function commitRepoChanges(
  repoPath: string,
  repoName: string,
  mode: 'all' | 'staged',
): Promise<void> {
  const staged = await execGit(['diff', '--cached', '--name-status'], { cwd: repoPath, allowNonZero: true });
  const unstaged = await execGit(['diff', '--name-status'], { cwd: repoPath, allowNonZero: true });
  const summary = [
    mode === 'all' ? '将暂存并提交全部变更：' : '将提交已暂存变更：',
    ...(staged.stdout.trim() ? staged.stdout.trim().split('\n').map((l) => `  已暂存 ${l}`) : []),
    ...(mode === 'all' && unstaged.stdout.trim() ? unstaged.stdout.trim().split('\n').map((l) => `  未暂存 ${l}`) : []),
  ].filter(Boolean).join('\n');
  const message = await vscode.window.showInputBox({
    prompt: `提交 ${repoName}（${mode === 'all' ? '全部变更' : '已暂存'}）`,
    placeHolder: '提交信息',
    ignoreFocusOut: true,
  });
  if (!message?.trim()) return;
  const detail = summary.length > 400 ? `${summary.slice(0, 400)}…` : summary;
  const picked = await vscode.window.showInformationMessage(
    '确认提交？', { modal: true, detail }, '提交',
  );
  if (picked !== '提交') return;
  if (mode === 'all') await execGit(['add', '-A'], { cwd: repoPath });
  const check = await execGit(['diff', '--cached', '--quiet'], { cwd: repoPath, allowNonZero: true });
  if (check.exitCode === 0) {
    void vscode.window.showInformationMessage('没有可提交的变更');
    return;
  }
  try {
    await execGit(['commit', '-m', message.trim()], { cwd: repoPath });
    void vscode.window.showInformationMessage(`已提交 ${repoName}`);
  } catch (err) {
    void vscode.window.showErrorMessage(`提交失败: ${String(err)}`);
  }
}
