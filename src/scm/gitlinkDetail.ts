// src/scm/gitlinkDetail.ts
import * as vscode from 'vscode';
import { execGit, resolveVersion, getPointerHistory } from '../git/index.js';
import type { PointerChange, VersionInfo } from '../git/types.js';

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export interface GitlinkDetailData {
  repoPath: string;
  subPath: string;
  /** 当前检出 SHA 与解析 */
  current: { sha: string; version?: VersionInfo };
  /** 父仓库锁定 SHA 与解析 */
  locked: { sha: string; version?: VersionInfo };
  changes: PointerChange[];
}

/** 纯函数：组装详情 HTML（单测覆盖） */
export function renderGitlinkDetail(data: GitlinkDetailData): string {
  const drifted = data.current.sha !== data.locked.sha;
  const rows = data.changes.map((c) => `
    <div class="entry">
      <div class="subject">${esc(c.commit.subject)}</div>
      <div class="meta">${esc(c.commit.author)} · ${esc(c.commit.date.slice(0, 10))} · ${c.fromSha ? `${esc(c.fromSha.slice(0, 7))} → ` : '引入 '}${esc(c.toSha.slice(0, 7))}</div>
    </div>`).join('');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 12px; }
h2 { margin: 0 0 4px; }
.sha-row { margin: 8px 0; padding: 8px; background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
.badge { display: inline-block; padding: 1px 8px; border-radius: 8px; margin-left: 8px; font-size: 12px; }
.drift { background: rgba(255,180,0,.2); color: var(--vscode-editorWarning-foreground); }
.ok { background: rgba(80,220,100,.15); color: var(--vscode-editorForeground); }
.entry { padding: 6px 0; border-bottom: 1px solid var(--vscode-panel-border); }
.subject { font-weight: 600; }
.meta { font-size: 12px; opacity: .8; }
h3 { font-size: 13px; margin: 16px 0 4px; }
</style></head><body>
<h2>${esc(data.subPath)} 指针详情</h2>
<div class="sha-row">
  <b>当前检出</b> ${esc(data.current.version?.display ?? data.current.sha.slice(0, 7))}
</div>
<div class="sha-row">
  <b>父仓库锁定</b> ${esc(data.locked.version?.display ?? data.locked.sha.slice(0, 7))}
  <span class="badge ${drifted ? 'drift' : 'ok'}">${drifted ? '⚠ 漂移（与锁定不一致）' : '✓ 与锁定一致'}</span>
</div>
<h3>指针变更历史（新 → 旧）</h3>
${rows || '<p>暂无指针变更记录</p>'}
</body></html>`;
}

/** 打开详情面板：读取实际状态并渲染（视图层入口） */
export async function showGitlinkDetail(
  repoPath: string,
  subPath: string,
  subFullPath: string,
): Promise<vscode.WebviewPanel> {
  const head = await execGit(['rev-parse', 'HEAD'], { cwd: subFullPath });
  const currentSha = head.stdout.trim();
  const treeOut = await execGit(['ls-tree', 'HEAD', '--', subPath], { cwd: repoPath });
  const lockedSha = treeOut.stdout.trim().split(/\s+/)[2] ?? currentSha;
  const [currentV, lockedV, changes] = await Promise.all([
    resolveVersion(subFullPath, currentSha),
    resolveVersion(subFullPath, lockedSha).catch(() => undefined),
    getPointerHistory(repoPath, subPath, 20),
  ]);
  const panel = vscode.window.createWebviewPanel(
    'gitmgr-gitlink-detail',
    `${subPath} 指针详情`,
    vscode.ViewColumn.Active,
    {},
  );
  panel.webview.html = renderGitlinkDetail({
    repoPath,
    subPath,
    current: { sha: currentSha, version: currentV },
    locked: { sha: lockedSha, version: lockedV },
    changes,
  });
  return panel;
}
