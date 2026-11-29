import { readFileSync } from 'node:fs';

/** @type {string} The version of the root package. */
export const version = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;

export { GlobError, validatePattern, matchAny } from './glob.mjs';
export { SpecParseError, parseSpec, rewriteStatusLine } from './spec-parser.mjs';
export {
  ConfigError, CONFIG_FILE, DEFAULT_SPEC_BUDGET, budgetValueError, trailerError, resolveConfig, loadConfig,
  resolveSpecBudget, resolveGoalBudget, resolveVerifyCommands, globalDeny,
} from './config.mjs';
export {
  GraphError, loadSpecIndex, loadGoal, validateGraph, topoOrder, nextRunnable, goalStatusFromSpecs, dependentsOf, explainBlocked,
} from './spec-index.mjs';
export { writeFileAtomic, writeJsonAtomic, readJsonOrNull } from './fs-atomic.mjs';
export { LockHeldError, isPidAlive, newSpecState, newState, createStore } from './state-store.mjs';
export { runProcess, shellArgv } from './process.mjs';
export {
  GitError, git, repoRootOf, headSha, currentBranch, isClean, gitPath, inProgressOps, isAncestor, treeOf,
  tempIndexDiff, worktreeTree, worktreeScan, treeDiff, fullDiff, checkpointCommit, updateRef, commitTrailers, commitsBetween,
  hookRun, authorIdent,
} from './git.mjs';
export {
  getAdapter, emptyUsage, totalTokens, parseNyitlUsage, claudeArgv, parseClaudeUsage, codexArgv, parseCodexUsage, agyArgv, parseAgyUsage,
} from './adapters/index.mjs';
export { buildPrompt } from './prompt.mjs';
export { normalizeOutput, failureSignature } from './signature.mjs';
export { takeSnapshot, checkTamper } from './tamper.mjs';
export { runScopeGate, restorePaths, isCaseInsensitive } from './gates/scope.mjs';
export { scopeViolations } from './gates/scope.mjs';
export { runTestGate } from './gates/test.mjs';
export { runSideEffectsGate } from './gates/side-effects.mjs';
export { dbGate } from './gates/db.mjs';
export { auditorGate } from './gates/auditor.mjs';
export { runCustomGates } from './gates/custom.mjs';
export { createPauseController } from './pause.mjs';
export { runIteration } from './loop-engine.mjs';
export { truncateHeader, wrapText, buildClosureMessage, buildVerdictMessage, describeUsage } from './commit-message.mjs';
export { signArgs, preflightCommitMsg, squashBase, closureMessageFor, closeSpec, reconcileClosing } from './closure.mjs';
export { sharedStartup } from './startup.mjs';
export {
  runGoal, goalStatus, loadProject, userError, reconcileStartup, applyUsage, runSpecs, checkSpecBudget, checkGoalBudget, updateStall, pauseGoal, resumeGoal,
} from './goal-runner.mjs';
export { scanProject } from './init-scanner.mjs';
export {
  VerifyRefusal, checkVerifyPreconditions, verificationCandidates, verificationProblem, recordVerdict, reconcileVerifying, findBuiltCommit,
} from './verification.mjs';
