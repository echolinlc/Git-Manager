// src/scm/scmManager.ts
import * as vscode from 'vscode';
import type { SnapshotStore } from '../extension/store.js';
import { SubmoduleSCM } from './submoduleSCM.js';

/**
 * 按 store 快照同步子模块 SourceControl 的创建/销毁。
 * 配置 git-manager.scmDepth: 0=关闭（默认，原生已在父之下展示子模块）1=仅一级 2=含二级。
 */
export class ScmManager {
  private scms = new Map<string, SubmoduleSCM>(); // key: subFullPath

  constructor(private store: SnapshotStore, private output: vscode.OutputChannel) {}

  async syncAll(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('git-manager');
    const depth = cfg.get<number>('scmDepth', 0);
    const wanted = new Map<string, { repoPath: string; subPath: string; fullPath: string }>();
    let validCount = 0;
    if (depth >= 1) {
      for (const repoPath of this.store.getRepos()) {
        const snap = this.store.get(repoPath);
        if (!snap?.valid) continue;
        validCount++;
        for (const sub of snap.submodules) {
          if (sub.initialized) {
            wanted.set(sub.fullPath, { repoPath, subPath: sub.path, fullPath: sub.fullPath });
          }
          if (depth >= 2) {
            for (const nested of sub.nested) {
              if (nested.initialized) {
                wanted.set(nested.fullPath, { repoPath, subPath: `${sub.path}/${nested.path}`, fullPath: nested.fullPath });
              }
            }
          }
        }
      }
    }
    // 销毁不再需要的
    for (const [key, scm] of this.scms) {
      if (!wanted.has(key)) {
        scm.dispose();
        this.scms.delete(key);
      }
    }
    // 创建新的
    let created = 0;
    for (const [key, w] of wanted) {
      if (!this.scms.has(key)) {
        try {
          const scm = new SubmoduleSCM(w.repoPath, w.subPath, w.fullPath);
          this.scms.set(key, scm);
          created++;
        } catch (err) {
          this.output.appendLine(`[scm] 创建失败 ${key}: ${String(err)}`);
          continue;
        }
      }
      try {
        await this.scms.get(key)?.refresh();
      } catch (err) {
        this.output.appendLine(`[scm] 刷新失败 ${key}: ${String(err)}`);
      }
    }
    // 诊断行：每次同步输出规模，便于 F5 排查 SCM 视图为何为空
    this.output.appendLine(
      `[scm] syncAll: ${this.store.getRepos().length} 仓库扫描, 有效快照 ${validCount}, `
      + `目标 SCM ${wanted.size}（新建 ${created}）, 当前共 ${this.scms.size}（depth=${depth}）`,
    );
  }

  /** 按子模块根路径查询（命令回调定位用） */
  get(subFullPath: string): SubmoduleSCM | undefined {
    return this.scms.get(subFullPath);
  }

  /** 全部已注册的子模块根路径（资源 Uri 反查定位用） */
  subFullPaths(): string[] {
    return [...this.scms.keys()];
  }

  /** 内置扩展重复注册检测（共存提示） */
  detectBuiltinDuplication(submodulePaths: string[]): void {
    void vscode.extensions.getExtension('vscode.git')?.activate().then((api) => {
      const repos = (api as { getRepositories?: () => { rootUri: vscode.Uri }[] }).getRepositories?.() ?? [];
      const dup = repos.filter((r) =>
        submodulePaths.some((p) => r.rootUri.fsPath.replace(/\\/g, '/').replace(/\/$/, '') === p.replace(/\\/g, '/').replace(/\/$/, '')),
      );
      if (dup.length) {
        this.output.appendLine(`[scm] 内置 Git 扩展注册了 ${dup.length} 个子模块仓库（标题可能重复）`);
        void vscode.window.showInformationMessage(
          'Git Manager: 内置 Git 扩展同时注册了子模块仓库，若 SCM 面板出现重复标题，可在设置中将 git.openRepositoryInParentFolders 设为 parent 以缓解。',
          '了解',
        );
      }
    });
  }

  async refreshAll(): Promise<void> {
    await Promise.all([...this.scms.values()].map((s) => s.refresh().catch(() => undefined)));
  }

  disposeAll(): void {
    for (const s of this.scms.values()) s.dispose();
    this.scms.clear();
  }

  dispose(): void {
    this.disposeAll();
  }
}
