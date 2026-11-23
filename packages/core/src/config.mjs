// nyitl.config.mjs loading, budgets, verify commands and the global deny
// list (design §5.2 and §5.5 step 6.1).
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validatePattern, GlobError } from './glob.mjs';

/** @typedef {import('./types.mjs').ResolvedConfig} ResolvedConfig */
/** @typedef {import('./types.mjs').SpecBudget} SpecBudget */
/** @typedef {import('./types.mjs').GoalBudget} GoalBudget */
/** @typedef {import('./types.mjs').IndexedSpec} IndexedSpec */
/** @typedef {import('./types.mjs').Goal} Goal */

export class ConfigError extends Error {
  /**
   * @param {string} message
   * @param {string} field
   */
  constructor(message, field) {
    super(message);
    this.name = 'ConfigError';
    /** @type {string} */
    this.field = field;
  }
}

export const CONFIG_FILE = 'nyitl.config.mjs';

/** @type {SpecBudget} */
export const DEFAULT_SPEC_BUDGET = Object.freeze({
  max_iterations: 8,
  max_tokens: 500000,
  max_usd: 10,
  stall_limit: 3,
  iteration_timeout_ms: 1200000,
});
const DEFAULT_TIMEOUT_MS = 600000;
const HOOK_NAMES = ['beforeIteration', 'afterGates', 'onBreaker', 'onSpecBuilt', 'onSpecVerified'];

let importCounter = 0;

/** @param {unknown} v */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** @param {unknown} v */
const isPositive = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

/**
 * @param {unknown} v
 * @param {string} field
 * @returns {Record<string, any>}
 */
function section(v, field) {
  if (v === undefined || v === null) return {};
  if (!isObject(v)) throw new ConfigError(`${field} must be an object`, field);
  return /** @type {Record<string, any>} */ (v);
}

/**
 * @param {unknown} v
 * @param {string} field
 * @param {boolean} globs
 * @returns {string[]}
 */
function stringList(v, field, globs) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) throw new ConfigError(`${field} must be a list of strings`, field);
  if (globs) {
    for (const p of v) {
      try {
        validatePattern(p);
      } catch (e) {
        if (e instanceof GlobError) throw new ConfigError(`${field}: ${e.message}`, field);
        throw e;
      }
    }
  }
  return [...v];
}

/**
 * A repo-relative directory or file path, without trailing slashes.
 * @param {unknown} v
 * @param {string} field
 */
function relPath(v, field) {
  if (typeof v !== 'string' || v.trim() === '') throw new ConfigError(`${field} must be a non-empty path`, field);
  const p = v.replace(/\/+$/, '');
  try {
    validatePattern(p);
  } catch (e) {
    if (e instanceof GlobError) throw new ConfigError(`${field}: ${e.message}`, field);
    throw e;
  }
  return p;
}

/**
 * @param {unknown} v
 * @param {string} field
 * @returns {Partial<SpecBudget>}
 */
function specBudget(v, field) {
  const raw = section(v, field);
  /** @type {Record<string, number>} */
  const out = {};
  for (const [k, n] of Object.entries(raw)) {
    if (!(k in DEFAULT_SPEC_BUDGET)) throw new ConfigError(`unknown budget key ${field}.${k}`, `${field}.${k}`);
    if (!isPositive(n)) throw new ConfigError(`${field}.${k} must be a positive number`, `${field}.${k}`);
    out[k] = n;
  }
  return out;
}

/**
 * Validates a raw config object and fills in the defaults.
 * @param {unknown} raw
 * @returns {ResolvedConfig}
 */
export function resolveConfig(raw) {
  const c = section(raw, 'config');

  const builderRaw = section(c.builder, 'builder');
  const builderAdapter = builderRaw.adapter ?? 'claude';
  if (typeof builderAdapter !== 'string' || builderAdapter === '') throw new ConfigError('builder.adapter must be an adapter name', 'builder.adapter');
  const builder = { adapter: builderAdapter, options: { ...section(builderRaw.options, 'builder.options') } };

  /** @type {ResolvedConfig['auditor']} */
  let auditor = null;
  if (c.auditor !== undefined && c.auditor !== null) {
    const a = section(c.auditor, 'auditor');
    if (typeof a.adapter !== 'string' || a.adapter === '') throw new ConfigError('auditor.adapter must be an adapter name', 'auditor.adapter');
    if (a.model !== undefined && (typeof a.model !== 'string' || a.model === '')) throw new ConfigError('auditor.model must be a model id', 'auditor.model');
    const timeout = a.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    if (!isPositive(timeout)) throw new ConfigError('auditor.timeout_ms must be a positive number', 'auditor.timeout_ms');
    const options = { ...section(a.options, 'auditor.options') };
    if (a.model !== undefined) options.model = a.model;
    auditor = { adapter: a.adapter, ...(a.model === undefined ? {} : { model: a.model }), timeout_ms: timeout, options };
  }

  const pathsRaw = section(c.paths, 'paths');
  const specs = pathsRaw.specs === undefined ? 'specs' : relPath(pathsRaw.specs, 'paths.specs');
  const constitution = pathsRaw.constitution === undefined ? `${specs}/constitution.md` : relPath(pathsRaw.constitution, 'paths.constitution');

  const contextRaw = section(c.context, 'context');
  const context = { files: stringList(contextRaw.files, 'context.files', true) };

  const verifyRaw = section(c.verify, 'verify');
  /** @type {ResolvedConfig['verify']} */
  const verify = { timeout_ms: DEFAULT_TIMEOUT_MS };
  for (const key of /** @type {const} */ (['test', 'typecheck'])) {
    const v = verifyRaw[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string' || v.trim() === '') throw new ConfigError(`verify.${key} must be a command string`, `verify.${key}`);
    verify[key] = v;
  }
  if (verifyRaw.timeout_ms !== undefined) {
    if (!isPositive(verifyRaw.timeout_ms)) throw new ConfigError('verify.timeout_ms must be a positive number', 'verify.timeout_ms');
    verify.timeout_ms = verifyRaw.timeout_ms;
  }

  const budget = specBudget(c.budget, 'budget');

  const goalRaw = section(c.goalBudget, 'goalBudget');
  /** @type {Partial<GoalBudget>} */
  const goalBudget = {};
  for (const [k, n] of Object.entries(goalRaw)) {
    if (k !== 'max_tokens' && k !== 'max_usd') throw new ConfigError(`unknown budget key goalBudget.${k}`, `goalBudget.${k}`);
    if (n !== null && !isPositive(n)) throw new ConfigError(`goalBudget.${k} must be a positive number or null`, `goalBudget.${k}`);
    goalBudget[k] = n;
  }

  const commitRaw = section(c.commit, 'commit');
  const sign = commitRaw.sign ?? 'auto';
  if (sign !== 'auto' && sign !== true && sign !== false) throw new ConfigError(`commit.sign must be 'auto', true or false`, 'commit.sign');
  const trailers = section(commitRaw.trailers, 'commit.trailers');
  if (Object.values(trailers).some((v) => typeof v !== 'string')) throw new ConfigError('commit.trailers must map names to strings', 'commit.trailers');

  const tamperRaw = section(c.tamper, 'tamper');
  const tamper = { watch: stringList(tamperRaw.watch, 'tamper.watch', true) };

  const hooksRaw = section(c.hooks, 'hooks');
  /** @type {Record<string, any>} */
  const hooks = {};
  for (const [k, fn] of Object.entries(hooksRaw)) {
    if (!HOOK_NAMES.includes(k)) throw new ConfigError(`unknown hook hooks.${k} (known: ${HOOK_NAMES.join(', ')})`, `hooks.${k}`);
    if (typeof fn !== 'function') throw new ConfigError(`hooks.${k} must be a function`, `hooks.${k}`);
    hooks[k] = fn;
  }

  const gatesRaw = c.gates ?? [];
  if (!Array.isArray(gatesRaw)) throw new ConfigError('gates must be a list', 'gates');
  gatesRaw.forEach((g, i) => {
    if (!isObject(g)) throw new ConfigError(`gates[${i}] must be an object`, `gates[${i}]`);
    if (typeof g.name !== 'string' || g.name === '') throw new ConfigError(`gates[${i}].name must be a string`, `gates[${i}].name`);
    if (typeof g.run !== 'function') throw new ConfigError(`gates[${i}].run must be a function`, `gates[${i}].run`);
  });

  return {
    builder,
    auditor,
    paths: { specs, constitution },
    context,
    verify,
    budget,
    goalBudget,
    commit: { sign, trailers: { ...trailers } },
    tamper,
    hooks,
    gates: [...gatesRaw],
  };
}

/**
 * Loads `<repoRoot>/nyitl.config.mjs`, or the defaults when it does not exist.
 * Each load imports a fresh module instance, so an edited file is never served
 * from the ESM cache.
 * @param {string} repoRoot
 * @returns {Promise<ResolvedConfig>}
 */
export async function loadConfig(repoRoot) {
  const file = join(repoRoot, CONFIG_FILE);
  let info;
  try {
    info = await stat(file);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return resolveConfig({});
    throw e;
  }
  const url = `${pathToFileURL(file).href}?t=${info.mtimeMs}-${++importCounter}`;
  let mod;
  try {
    mod = await import(url);
  } catch (e) {
    throw new ConfigError(`cannot load ${CONFIG_FILE}: ${/** @type {Error} */ (e).message}`, 'config');
  }
  return resolveConfig(mod.default ?? {});
}

/**
 * Per-spec budget: CLI > spec frontmatter > config > built-in defaults.
 * @param {{cli: {maxIterations?: number|null}, spec: IndexedSpec, config: Pick<ResolvedConfig, 'budget'>}} args
 * @returns {SpecBudget}
 */
export function resolveSpecBudget({ cli, spec, config }) {
  const out = { ...DEFAULT_SPEC_BUDGET, ...config.budget, ...spec.parsed.frontmatter.budget };
  if (cli.maxIterations !== undefined && cli.maxIterations !== null) out.max_iterations = cli.maxIterations;
  return out;
}

/**
 * Goal-wide cumulative budget: CLI > GOAL.json > config > unlimited (null).
 * @param {{cli: {maxUsd?: number|null}, goal: Goal, config: Pick<ResolvedConfig, 'goalBudget'>}} args
 * @returns {GoalBudget}
 */
export function resolveGoalBudget({ cli, goal, config }) {
  /** @type {GoalBudget} */
  const out = { max_tokens: null, max_usd: null };
  for (const layer of [config.goalBudget, goal.budget ?? {}]) {
    for (const k of /** @type {const} */ (['max_tokens', 'max_usd'])) {
      if (layer[k] !== undefined) out[k] = layer[k] ?? null;
    }
  }
  if (cli.maxUsd !== undefined && cli.maxUsd !== null) out.max_usd = cli.maxUsd;
  return out;
}

/**
 * The spec's verify commands, falling back to the config per key, with `{base}` expanded.
 * @param {{spec: IndexedSpec, config: Pick<ResolvedConfig, 'verify'>, baseSha: string}} args
 * @returns {{test?: string, typecheck?: string, list: string[]}}
 */
export function resolveVerifyCommands({ spec, config, baseSha }) {
  const fm = spec.parsed.frontmatter.verify;
  /** @type {{test?: string, typecheck?: string, list: string[]}} */
  const out = { list: [] };
  for (const key of /** @type {const} */ (['typecheck', 'test'])) {
    const cmd = fm[key] ?? config.verify[key];
    if (cmd === undefined) continue;
    out[key] = cmd.replaceAll('{base}', baseSha);
    out.list.push(out[key]);
  }
  return out;
}

/**
 * Paths no agent may touch during a run: governance, context and harness files.
 * @param {{config: Pick<ResolvedConfig, 'paths'|'context'>, goalPath: string, spec: IndexedSpec}} args
 * @returns {string[]}
 */
export function globalDeny({ config, goalPath, spec }) {
  const list = [
    config.paths.constitution,
    `${config.paths.specs}/**`,
    goalPath,
    CONFIG_FILE,
    ...config.context.files,
    ...spec.parsed.frontmatter.context_files,
    '.nyitl/**',
    '.git/**',
  ];
  return [...new Set(list)];
}
