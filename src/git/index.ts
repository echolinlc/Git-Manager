// src/git/index.ts
export * from './types.js';
export { execGit, GitError, setGitLogger, type GitLogger, type GitResult, type ExecOptions } from './exec.js';
export { scanRepo, getHeadState, listBranches, listTags, isDirty } from './repoScanner.js';
export { scanSubmodules, parseSubmoduleStatus, type ParsedStatusLine } from './submoduleScanner.js';
export {
  initSubmodules, initSubmodulesRecursive, submoduleReady, submoduleFullPath,
  type InitSubmodulesResult,
} from './submoduleInit.js';
export { buildRefIndex, pickBestTag, type RefIndex } from './refIndex.js';
export { resolveVersion } from './versionResolver.js';
export { planSwitch, executeSwitch, SubmoduleDirtyError, type ExecuteSwitchOptions } from './switcher.js';
export {
  updateDevLatest, updateSubmodulesLatest, updateSubmodulesLatestAndLock,
} from './updater.js';
export { commitPointerChanges, type CommitPointerResult } from './committer.js';
export { rollbackToPoint, type RollbackResult } from './rollback.js';
export { getPointerHistory } from './pointerHistory.js';
export { getSubmoduleChanges, type SubmoduleChange } from './submoduleChanges.js';
export { getUncommittedChanges, type ChangeEntry } from './uncommitted.js';
