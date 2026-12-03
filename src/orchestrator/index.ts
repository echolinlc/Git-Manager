// src/orchestrator/index.ts
export * from './types.js';
export {
  loadRepoList, saveRepoList, scanDirForRepos, validateRepos,
  collectSubmodulePaths, normalizeRepoPath,
  isUnderFolders, pickPathsUnderFolders, pruneOutsideInvalid, mergeDiscovered,
} from './repoRegistry.js';
export { planBatch, planBatchMulti, collectVersionCandidates, matchSubmoduleAcrossRepos, type BatchTargetSpec } from './batchPlanner.js';
export { executeBatchPlan, executeBatchPlans, mergeBatchResults } from './seriesExecutor.js';
