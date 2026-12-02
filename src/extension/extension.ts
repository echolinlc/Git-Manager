// src/extension/extension.ts
import * as vscode from 'vscode';

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('gitManager.refresh', () => {}),
  );
}

export function deactivate(): void {}
