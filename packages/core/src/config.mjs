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
   * @param {{cause?: unknown}} [options]
   */
  constructor(message, field, options) {
    super(message, options);
    this.name = 'ConfigError';
    /** @type {string} */
    this.field = field;
  }
}

export const CONFIG_FILE = 'nyitl.config.mjs';

/** @type {Readonly<SpecBudget>} */
export const DEFAULT_SPEC_BUDGET = Object.freeze({
  max_iterations: 8,
  max_tokens: 500000,
  max_usd: 10,
  stall_limit: 3,
  iteration_timeout_ms: 1200000,
});
const DEFAULT_TIMEOUT_MS = 600000;
const HOOK_NAMES = ['beforeIteration', 'afterGates', 'onBreaker', 'onSpecBuilt', 'onSpecVerified'];
const TOP_LEVEL_KEYS = ['builder', 'auditor', 'paths', 'context', 'verify', 'budget', 'goalBudget', 'commit', 'tamper', 'hooks', 'gates'];

let importCounter = 0;

/** @param {unknown} v */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** @param {unknown} v @returns {v is number} */
const isPositive = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
/** @param {unknown} v @returns {v is number} */
const isPositiveInt = (v) => Number.isInteger(v) && /** @type {number} */ (v) > 0;
/** @param {unknown} v @returns {v is string} */
const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * Why a budget value is invalid, or null. `max_usd` may be fractional; every
 * other budget value is a count or a duration and must be a positive integer.
 * @param {string} key
 * @param {unknown} value
 * @param {readonly string[]} [keys]
 * @returns {string|null}
 */
export function budgetValueError(key, value, keys = Object.keys(DEFAULT_SPEC_BUDGET)) {
  if (!keys.includes(key)) return `unknown budget key ${key} (known: ${keys.join(', ')})`;
  if (key === 'max_usd') return isPositive(value) ? null : `${key} must be a positive number`;
  return isPositiveInt(value) ? null : `${key} must be a positive integer`;
}

/**
 * Why a commit trailer is invalid, or null. Names are git trailer tokens;
 * values are single lines, so they cannot forge further trailers.
 * @param {string} name
 * @param {unknown} value
 * @returns {string|null}
 */
export function trailerError(name, value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(name)) return `trailer name ${JSON.stringify(name)} must contain only letters, digits and dashes`;
  if (typeof value !== 'string' || /[\r\n]/.test(value)) return `trailer ${name} must be a single-line string`;
  return null;
}

/**
 * @param {Record<string, any>} obj
 * @param {readonly string[]} allowed
 * @param {string} prefix
 */
function checkKeys(obj, allowed, prefix) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new ConfigError(`unknown config key ${prefix}${k} (known: ${allowed.join(', ')})`, `${prefix}${k}`);
  }
}

/**
 * An optional object section; `undefined` and `null` mean absent.
 * @param {unknown} v
 * @param {string} field
 * @param {readonly string[]|null} allowed keys, or null for an open section
 * @returns {Record<string, any>}
 */
function section(v, field, allowed) {
  if (v === undefined || v === null) return {};
  if (!isObject(v)) throw new ConfigError(`${field} must be an object`, field);
  const obj = /** @type {Record<string, any>} */ (v);
  if (allowed) checkKeys(obj, allowed, `${field}.`);
  return obj;
}

/**
 * @param {unknown} v
 * @param {string} field
 * @param {boolean} globs
 * @returns {string[]}
 */
function stringList(v, field, globs) {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new ConfigError(`${field} must be a list of strings`, field);
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < v.length; i++) {
    const s = v[i];
    if (!isNonEmptyString(s)) throw new ConfigError(`${field}[${i}] must be a non-empty string`, field);
    if (globs) {
      try {
        validatePattern(s);
      } catch (e) {
        if (e instanceof GlobError) throw new ConfigError(`${field}: ${e.message}`, field);
        throw e;
      }
    }
    out.push(s);
  }
  return out;
}

/**
 * A concrete, canonical repo-relative path (no wildcards), without trailing slashes.
 * @param {unknown} v
 * @param {string} field
 */
function relPath(v, field) {
  if (typeof v !== 'string' || v !== v.trim()) throw new ConfigError(`${field} must be a path without surrounding spaces`, field);
  const p = v.replace(/\/+$/, '');
  if (/[*?[\]{}!\\]/.test(p)) throw new ConfigError(`${field} must be a concrete path, without wildcards or backslashes: ${v}`, field);
  try {
    validatePattern(p);
  } catch (e) {
    if (e instanceof GlobError) throw new ConfigError(`${field}: ${e.message}`, field);
    throw e;
  }
  return p;
}

/**
 * Validates a raw config object and fills in the defaults.
 * @param {unknown} raw
 * @returns {ResolvedConfig}
 */
export function resolveConfig(raw) {
  if (!isObject(raw)) throw new ConfigError(`${CONFIG_FILE} must default-export an object`, 'config');
  const c = /** @type {Record<string, any>} */ (raw);
  checkKeys(c, TOP_LEVEL_KEYS, '');

  const builderRaw = section(c.builder, 'builder', ['adapter', 'options']);
  const builderAdapter = builderRaw.adapter === undefined ? 'claude' : builderRaw.adapter;
  if (!isNonEmptyString(builderAdapter)) throw new ConfigError('builder.adapter must be an adapter name', 'builder.adapter');
  const builder = { adapter: builderAdapter, options: { ...section(builderRaw.options, 'builder.options', null) } };

  /** @type {ResolvedConfig['auditor']} */
  let auditor = null;
  if (c.auditor !== undefined && c.auditor !== null) {
    const a = section(c.auditor, 'auditor', ['adapter', 'model', 'timeout_ms', 'options']);
    if (!isNonEmptyString(a.adapter)) throw new ConfigError('auditor.adapter must be an adapter name', 'auditor.adapter');
    if (a.model !== undefined && !isNonEmptyString(a.model)) throw new ConfigError('auditor.model must be a model id', 'auditor.model');
    const timeout = a.timeout_ms === undefined ? DEFAULT_TIMEOUT_MS : a.timeout_ms;
    if (!isPositiveInt(timeout)) throw new ConfigError('auditor.timeout_ms must be a positive integer', 'auditor.timeout_ms');
    const options = { ...section(a.options, 'auditor.options', null) };
    if (a.model !== undefined) options.model = a.model;
    auditor = { adapter: a.adapter, ...(a.model === undefined ? {} : { model: a.model }), timeout_ms: timeout, options };
  }

  const pathsRaw = section(c.paths, 'paths', ['specs', 'constitution']);
  const specs = pathsRaw.specs === undefined ? 'specs' : relPath(pathsRaw.specs, 'paths.specs');
  const constitution = pathsRaw.constitution === undefined ? `${specs}/constitution.md` : relPath(pathsRaw.constitution, 'paths.constitution');

  const contextRaw = section(c.context, 'context', ['files']);
  // Context files are read into every prompt, so they are concrete paths, never globs.
  const context = { files: stringList(contextRaw.files, 'context.files', false).map((f, i) => relPath(f, `context.files[${i}]`)) };

  const verifyRaw = section(c.verify, 'verify', ['test', 'typecheck', 'timeout_ms']);
  /** @type {ResolvedConfig['verify']} */
  const verify = { timeout_ms: DEFAULT_TIMEOUT_MS };
  for (const key of /** @type {const} */ (['test', 'typecheck'])) {
    const v = verifyRaw[key];
    if (v === undefined) continue;
    if (!isNonEmptyString(v)) throw new ConfigError(`verify.${key} must be a command string`, `verify.${key}`);
    verify[key] = v;
  }
  if (verifyRaw.timeout_ms !== undefined) {
    if (!isPositiveInt(verifyRaw.timeout_ms)) throw new ConfigError('verify.timeout_ms must be a positive integer', 'verify.timeout_ms');
    verify.timeout_ms = verifyRaw.timeout_ms;
  }

  const budgetRaw = section(c.budget, 'budget', null);
  /** @type {Record<string, number>} */
  const budget = {};
  for (const [k, n] of Object.entries(budgetRaw)) {
    const why = budgetValueError(k, n);
    if (why) throw new ConfigError(`budget: ${why}`, `budget.${k}`);
    budget[k] = n;
  }

  const goalRaw = section(c.goalBudget, 'goalBudget', null);
  /** @type {Partial<GoalBudget>} */
  const goalBudget = {};
  for (const [k, n] of Object.entries(goalRaw)) {
    const why = n === null ? (['max_tokens', 'max_usd'].includes(k) ? null : `unknown budget key ${k}`) : budgetValueError(k, n, ['max_tokens', 'max_usd']);
    if (why) throw new ConfigError(`goalBudget: ${why}`, `goalBudget.${k}`);
    goalBudget[/** @type {'max_tokens'|'max_usd'} */ (k)] = n;
  }

  const commitRaw = section(c.commit, 'commit', ['sign', 'trailers']);
  const sign = commitRaw.sign === undefined ? 'auto' : commitRaw.sign;
  if (sign !== 'auto' && sign !== true && sign !== false) throw new ConfigError(`commit.sign must be 'auto', true or false`, 'commit.sign');
  const trailers = section(commitRaw.trailers, 'commit.trailers', null);
  for (const [k, v] of Object.entries(trailers)) {
    const why = trailerError(k, v);
    if (why) throw new ConfigError(`commit.trailers: ${why}`, `commit.trailers.${k}`);
  }

  const tamperRaw = section(c.tamper, 'tamper', ['watch']);
  const tamper = { watch: stringList(tamperRaw.watch, 'tamper.watch', true) };

  const hooksRaw = section(c.hooks, 'hooks', HOOK_NAMES);
  /** @type {Record<string, any>} */
  const hooks = {};
  for (const [k, fn] of Object.entries(hooksRaw)) {
    if (typeof fn !== 'function') throw new ConfigError(`hooks.${k} must be a function`, `hooks.${k}`);
    hooks[k] = fn;
  }

  const gatesRaw = c.gates === undefined ? [] : c.gates;
  if (!Array.isArray(gatesRaw)) throw new ConfigError('gates must be a list', 'gates');
  for (let i = 0; i < gatesRaw.length; i++) {
    const g = gatesRaw[i];
    if (!isObject(g)) throw new ConfigError(`gates[${i}] must be an object`, `gates[${i}]`);
    if (!isNonEmptyString(g.name)) throw new ConfigError(`gates[${i}].name must be a non-empty string`, `gates[${i}].name`);
    if (typeof g.run !== 'function') throw new ConfigError(`gates[${i}].run must be a function`, `gates[${i}].run`);
  }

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
    const why = e instanceof Error ? e.message : String(e);
    throw new ConfigError(`cannot load ${CONFIG_FILE}: ${why}`, 'config', { cause: e });
  }
  if (!('default' in mod) || !isObject(mod.default)) throw new ConfigError(`${CONFIG_FILE} must default-export an object`, 'config');
  return resolveConfig(mod.default);
}

/**
 * Per-spec budget: CLI > spec frontmatter > config > built-in defaults.
 * @param {{cli: {maxIterations?: number|null}, spec: IndexedSpec, config: Pick<ResolvedConfig, 'budget'>}} args
 * @returns {SpecBudget}
 */
export function resolveSpecBudget({ cli, spec, config }) {
  /** @type {SpecBudget} */
  const out = { ...DEFAULT_SPEC_BUDGET };
  for (const layer of [config.budget, spec.parsed.frontmatter.budget]) {
    for (const k of /** @type {(keyof SpecBudget)[]} */ (Object.keys(DEFAULT_SPEC_BUDGET))) {
      const v = layer[k];
      if (v !== undefined && v !== null) out[k] = v;
    }
  }
  if (cli.maxIterations !== undefined && cli.maxIterations !== null) {
    if (!isPositiveInt(cli.maxIterations)) throw new ConfigError('--max-iterations must be a positive integer', 'cli.maxIterations');
    out.max_iterations = cli.maxIterations;
  }
  return out;
}

/**
 * Goal-wide cumulative budget: CLI > GOAL.json > config > unlimited (null).
 * A null in a layer means "not set here", never "lift the cap".
 * @param {{cli: {maxUsd?: number|null}, goal: Goal, config: Pick<ResolvedConfig, 'goalBudget'>}} args
 * @returns {GoalBudget}
 */
export function resolveGoalBudget({ cli, goal, config }) {
  /** @type {GoalBudget} */
  const out = { max_tokens: null, max_usd: null };
  for (const layer of [config.goalBudget, goal.budget ?? {}]) {
    for (const k of /** @type {const} */ (['max_tokens', 'max_usd'])) {
      const v = layer[k];
      if (v !== undefined && v !== null) out[k] = v;
    }
  }
  if (cli.maxUsd !== undefined && cli.maxUsd !== null) {
    if (!isPositive(cli.maxUsd)) throw new ConfigError('--max-usd must be a positive number', 'cli.maxUsd');
    out.max_usd = cli.maxUsd;
  }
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
    const expanded = cmd.replaceAll('{base}', () => baseSha);
    out[key] = expanded;
    out.list.push(expanded);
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
  return [...new Set(list.filter((p) => p !== ''))];
}
