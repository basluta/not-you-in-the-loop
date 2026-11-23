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
