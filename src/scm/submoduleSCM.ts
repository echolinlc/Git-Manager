// src/scm/submoduleSCM.ts
import * as vscode from 'vscode';
import { getSubmoduleChanges, type SubmoduleChange } from '../git/submoduleChanges.js';
import { buildGitmgrUriString } from './diffUri.js';
import { GITMGR_SCHEME } from './diffContent.js';

export class SubmoduleSCM {
  readonly sc: vscode.SourceControl;
  private resourceGroups: Map<'staged' | 'unstaged' | 'untracked', vscode.SourceControlResourceGroup> = new Map();
  /** 供命令回调定位 */
  readonly repoPath: string;
  readonly subFullPath: string;
  readonly title: string;

  constructor(repoPath: string, subPath: string, subFullPath: string) {
    const repoName = repoPath.split(/[\\/]/).filter(Boolean).pop() ?? repoPath;
    this.repoPath = repoPath;
    this.subFullPath = subFullPath;
    this.title = `${repoName} › ${subPath}`;
    this.sc = vscode.scm.createSourceControl('git-manager', this.title, vscode.Uri.file(subFullPath));
    // 资源组按内置 Git 扩展惯例排序：暂存的更改 → 更改；untracked 并入更改组
    this.resourceGroups.set('staged', this.sc.createResourceGroup('staged', '暂存的更改'));
    this.resourceGroups.set('unstaged', this.sc.createResourceGroup('unstaged', '更改'));
    this.sc.quickDiffProvider = {
      provideOriginalResource: (uri: vscode.Uri) => {
        // 点击变更文件时给 diff 左侧：HEAD（vscode.diff 打开时由 provider 读原始内容）
        const normalized = subFullPath.replace(/\\/g, '/');
        const filePath = uri.fsPath.replace(/\\/g, '/').slice(normalized.length + 1);
        return vscode.Uri.parse(buildGitmgrUriString(subFullPath, 'HEAD', filePath));
      },
    };
  }

  async refresh(): Promise<void> {
    const changes = await getSubmoduleChanges(this.subFullPath);
    const staged: vscode.SourceControlResourceState[] = [];
    const unstaged: vscode.SourceControlResourceState[] = [];
    for (const c of changes) {
      const res = this.makeResourceState(c);
      if (c.state === 'staged') staged.push(res);
      else unstaged.push(res);
    }
    this.resourceGroups.get('staged')!.resourceStates = staged;
    this.resourceGroups.get('staged')!.hideWhenEmpty = true;
    this.resourceGroups.get('unstaged')!.resourceStates = unstaged;
    this.resourceGroups.get('unstaged')!.hideWhenEmpty = false;
    this.sc.count = changes.length;
  }

  private makeResourceState(c: SubmoduleChange): vscode.SourceControlResourceState {
    const fileUri = vscode.Uri.file(`${this.subFullPath}/${c.path}`);
    // @types/vscode 1.85 无 createResourceState——直接构造 SourceControlResourceState 对象
    const res: vscode.SourceControlResourceState = {
      resourceUri: fileUri,
      decorations: {
        strikeThrough: false,
        tooltip: c.state === 'staged' ? '已暂存' : c.state === 'untracked' ? '未跟踪' : '未暂存修改',
      },
      // 点击打开 diff：staged 对比 index，unstaged 对比 HEAD，untracked 对比空内容
      command: {
        title: '打开 diff',
        command: 'gitManager.openSubmoduleFileDiff',
        arguments: [this.subFullPath, c.path, c.state],
      },
    };
    return res;
  }

  dispose(): void {
    this.sc.dispose();
  }
}

// re-export 便于命令侧引用 scheme 常量
export { GITMGR_SCHEME };
