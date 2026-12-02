// src/orchestrator/index.ts
export * from './types.js';
export { loadRepoList, saveRepoList, scanDirForRepos, validateRepos } from './repoRegistry.js';
export { planBatch, collectVersionCandidates, matchSubmoduleAcrossRepos, type BatchTargetSpec } from './batchPlanner.js';
export { executeBatchPlan } from './seriesExecutor.js';
