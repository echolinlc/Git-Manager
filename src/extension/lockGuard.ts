import * as vscode from 'vscode';

// 锁定前置检查的语义（本文件是纯逻辑实现说明占位——实现移入 commands.ts）
// 父仓库 HEAD 必须在分支尖端才允许"锁定子模块到指定版本"与"提交子模块指针"。
export interface HeadTipCheck {
  ok: boolean;
  reason?: string;
}

export function evaluateHeadTip(
  headName: string | undefined,
  headSha: string,
  remoteTipSha: string | undefined,
): HeadTipCheck {
  if (!headName) {
    return {
      ok: false,
      reason: '父仓库当前处于 detached HEAD（历史现场），不支持锁定或提交指针。请先切换到分支尖端。',
    };
  }
  if (remoteTipSha && headSha !== remoteTipSha) {
    return {
      ok: false,
      reason: `分支 ${headName} 落后于远程尖端，在此提交会跳过远程已有提交。请先更新到最新再锁定。`,
    };
  }
  return { ok: true };
}
