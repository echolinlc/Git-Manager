// src/scm/diffUri.ts
/** gitmgr URI 的字符串组装与解析（不依赖 vscode.Uri） */
export function buildGitmgrUriString(repoPath: string, sha: string, filePath: string): string {
  const normalized = repoPath.replace(/\\/g, '/');
  return `gitmgr://gitmgr/${normalized}/@/${sha}/${filePath}`;
}

export function parseGitmgrUriPath(uriPath: string): { repoPath: string; sha: string; filePath: string } | undefined {
  const decoded = decodeURIComponent(uriPath);
  const idx = decoded.indexOf('/@/');
  if (idx < 0) return undefined;
  let repo = decoded.slice(0, idx);
  if (repo.startsWith('/')) repo = repo.slice(1); // win32 Uri.path 盘符前缀
  const rest = decoded.slice(idx + 3);
  const slash = rest.indexOf('/');
  if (slash < 0) return undefined;
  return { repoPath: repo, sha: rest.slice(0, slash), filePath: rest.slice(slash + 1) };
}
