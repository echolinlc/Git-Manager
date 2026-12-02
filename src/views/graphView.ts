// src/views/graphView.ts
import * as vscode from 'vscode';
import { join, basename } from 'path';
import { getGraphData, getCommitFiles, assignLanes } from '../git/graphData.js';
import type { SnapshotStore } from '../extension/store.js';
import type { StatusBar } from '../extension/statusBar.js';
import { openSubmoduleDiff } from '../scm/diffContent.js';
import { buildGitmgrUriString } from '../scm/diffUri.js';

interface GraphMessage {
  type: 'loadFiles' | 'switchTo' | 'switchRepo' | 'openFileDiff' | 'openFileDiffCommit';
  sha?: string;
  repo?: string;
  path?: string;
  state?: string;
  parentSha?: string;
}

/** 提交历史图 Webview（面板管理 + 消息协议；渲染在 media/graph/main.js） */
export class GraphView {
  private panel: vscode.WebviewPanel | undefined;
  private currentRepo: string | undefined;
  private limit = 100;

  constructor(
    private getRepos: () => { path: string; name: string }[],
    private extensionPath: string,
    private store: SnapshotStore,
    private statusBar: StatusBar,
  ) {}

  async show(initialRepo?: string): Promise<void> {
    const repos = this.getRepos();
    if (!repos.length) {
      void vscode.window.showInformationMessage('请先添加仓库');
      return;
    }
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel(
        'gitmgr-graph', '提交历史图', vscode.ViewColumn.Active,
        { enableScripts: true, localResourceRoots: [vscode.Uri.file(join(this.extensionPath, 'media'))] },
      );
      this.panel.webview.html = this.html();
      this.panel.webview.onDidReceiveMessage((m: GraphMessage) => void this.onMessage(m));
      this.panel.onDidDispose(() => (this.panel = undefined));
    }
    this.panel.reveal();
    await this.load(initialRepo ?? repos[0].path);
  }

  private async load(repoPath: string): Promise<void> {
    this.currentRepo = repoPath;
    const data = await getGraphData(repoPath, this.limit);
    const lanes = assignLanes(data.commits);
    const repoName = basename(repoPath);
    this.panel?.webview.postMessage({
      type: 'data',
      repoName,
      repos: this.getRepos().map((r) => r.path),
      currentRepo: repoPath,
      headSha: data.headSha,
      commits: data.commits.map((c) => ({ ...c, lane: lanes.get(c.sha) ?? 0 })),
    });
  }

  private async onMessage(m: GraphMessage): Promise<void> {
    const repo = this.currentRepo;
    if (!repo) return;
    if (m.type === 'loadFiles' && m.sha) {
      const files = await getCommitFiles(repo, m.sha);
      this.panel?.webview.postMessage({ type: 'files', sha: m.sha, files });
    }
    if (m.type === 'switchTo' && m.sha) {
      // 复用切换流程（§9.1 确认 → 执行 → 汇总）
      const { runSwitchFlow } = await import('../extension/commands.js');
      await runSwitchFlow(repo, m.sha, this.store, this.statusBar);
    }
    if (m.type === 'switchRepo' && m.repo) {
      await this.load(m.repo);
    }
    if (m.type === 'openFileDiff' && m.path) {
      // 工作区文件 diff：左 HEAD 内容，右工作区文件
      const relPath = m.path;
      const left = vscode.Uri.parse(buildGitmgrUriString(repo, 'HEAD', relPath));
      const right = vscode.Uri.file(`${repo.replace(/\\/g, '/')}/${relPath}`);
      await vscode.commands.executeCommand('vscode.diff', left, right, `${relPath} (HEAD ↔ 工作区)`);
    }
    if (m.type === 'openFileDiffCommit' && m.path && m.sha) {
      // 历史提交文件 diff：左 parent 内容、右该提交内容（均用 gitmgr sha URI）
      const parentSha = m.parentSha ?? `${m.sha}^`;
      const left = vscode.Uri.parse(buildGitmgrUriString(repo, parentSha, m.path));
      const right = vscode.Uri.parse(buildGitmgrUriString(repo, m.sha, m.path));
      await vscode.commands.executeCommand('vscode.diff', left, right, `${m.path} (${m.sha.slice(0, 7)})`);
    }
  }

  private html(): string {
    const scriptUri = this.panel!.webview.asWebviewUri(
      vscode.Uri.file(join(this.extensionPath, 'media', 'graph', 'main.js')),
    );
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${this.panel!.webview.cspSource}; style-src 'unsafe-inline';"></head>
<body><div id="repoBar"></div><div id="graph"></div>
<script src="${scriptUri}"></script></body></html>`;
  }
}
