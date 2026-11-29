// The goal runner (design §5.8): validates before writing anything, takes the
// lock, runs the goal's specs in dependency order, closes each passing spec
// and stops awaiting human verification.
import { relative, resolve, sep, join, dirname, basename, isAbsolute } from 'node:path';
import { realpath } from 'node:fs/promises';
import { loadConfig, resolveSpecBudget, resolveGoalBudget, ConfigError, CONFIG_FILE } from './config.mjs';
import { loadSpecIndex, loadGoal, validateGraph, topoOrder, nextRunnable, goalStatusFromSpecs, explainBlocked, GraphError } from './spec-index.mjs';
import { SpecParseError } from './spec-parser.mjs';
import { createStore, newState, newSpecState, LockHeldError, isPidAlive } from './state-store.mjs';
import { git, repoRootOf, headSha, currentBranch, isClean, isAncestor, commitsBetween, commitTrailers, checkpointCommit, updateRef, tempIndexDiff, inProgressProblem } from './git.mjs';
import { getAdapter } from './adapters/index.mjs';
import { runIteration } from './loop-engine.mjs';
import { createPauseController } from './pause.mjs';
import { preflightCommitMsg, closureMessageFor, closeSpec, reconcileClosing } from './closure.mjs';
import { checkTamper } from './tamper.mjs';
import { runScopeGate, restorePaths } from './gates/scope.mjs';
import { sharedStartup } from './startup.mjs';
import { VerifyRefusal } from './verification.mjs';

/** @typedef {import('./types.mjs').State} State */
/** @typedef {import('./types.mjs').Goal} Goal */
/** @typedef {import('./types.mjs').IndexedSpec} IndexedSpec */
/** @typedef {import('./types.mjs').ResolvedConfig} ResolvedConfig */
/** @typedef {import('./types.mjs').RunOptions} RunOptions */
/** @typedef {import('./types.mjs').Gate} Gate */
/** @typedef {import('./types.mjs').BreakerReason} BreakerReason */
/** @typedef {import('./state-store.mjs').Store} Store */
/** @typedef {import('./pause.mjs').PauseController} PauseController */
/** @typedef {import('./startup.mjs').ReconcileVerifying} ReconcileVerifying */
/** @typedef {{exitCode: 0|1|2|3|4, message: string}} RunResult */
/** @typedef {{auditorGate?: Gate, dbGate?: Gate, reconcileVerifying?: ReconcileVerifying}} RunnerDeps */

const INTERRUPTED = ['paused', 'breaker', 'running', 'failed'];
/** Absorbs binary floating-point error in USD sums (0.7 - 0.2 < 0.5). */
const USD_EPSILON = 1e-9;

/** @param {string} message @returns {RunResult} */
const failure = (message) => ({ exitCode: 1, message });

/**
 * The repo-relative goal path, `/`-separated.
 * @param {string} repo
 * @param {string} cwd
 * @param {string|undefined} goalPath
 * @param {ResolvedConfig} config
 * @returns {Promise<string>}
 */
async function goalPathOf(repo, cwd, goalPath, config) {
  if (!goalPath) return `${config.paths.specs}/GOAL.json`;
  // git reports the repository with symlinks resolved; resolve cwd and the goal
  // itself the same way, so an absolute path through a symlink still lands inside.
  const realCwd = await realpath(cwd).catch(() => cwd);
  const abs = resolve(realCwd, goalPath);
  const real = await realpath(abs).catch(async () => join(await realpath(dirname(abs)).catch(() => dirname(abs)), basename(abs)));
  const rel = relative(repo, real).split(sep).join('/');
  if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new GraphError(`the goal file ${goalPath} must be inside the repository`);
  return rel;
}

/**
 * Loads config, spec index and goal, and validates the graph.
 * @param {string} repo
 * @param {string} cwd
 * @param {string|undefined} goalPathOpt
 * @returns {Promise<{config: ResolvedConfig, goalPath: string, index: Map<string, IndexedSpec>, goal: Goal}>}
 */
export async function loadProject(repo, cwd, goalPathOpt) {
  const config = await loadConfig(repo);
  const goalPath = await goalPathOf(repo, cwd, goalPathOpt, config);
  const index = await loadSpecIndex(repo, config.paths.specs);
  const goal = await loadGoal(repo, goalPath);
  validateGraph(index, goal);
  return { config, goalPath, index, goal };
}

/**
 * Errors the user can act on become exit 1 with their message.
 * @param {unknown} e
 * @returns {RunResult}
 */
export function userError(e) {
  if (e instanceof ConfigError || e instanceof GraphError || e instanceof SpecParseError || e instanceof VerifyRefusal) return failure(e.message);
  if (e instanceof LockHeldError) return failure(`${e.message}: wait for it to finish, or stop it with nyitl pause`);
  throw e;
}

/**
 * Why `targetSpec` cannot run now, or null.
 * @param {Map<string, IndexedSpec>} index
 * @param {Goal} goal
 * @param {string} targetSpec
 */
function targetProblem(index, goal, targetSpec) {
  if (!goal.specs.includes(targetSpec)) return `${targetSpec} is not in the goal ${goal.id}`;
  const status = index.get(targetSpec)?.parsed.frontmatter.status;
  if (status !== 'ready') return `${targetSpec} is ${status}, not ready`;
  if (nextRunnable(index, goal, { targetSpec }) !== targetSpec) {
    const waiting = explainBlocked(index, goal).find((l) => l.startsWith(`${targetSpec} `));
    return waiting ?? `${targetSpec} cannot run yet`;
  }
  return null;
}

/**
 * Brings the cached state in line with disk: spec statuses from frontmatter,
 * and the active spec's iteration counter from its checkpoint trailers.
 * @param {string} repo
 * @param {State} state
 * @param {Map<string, IndexedSpec>} index
 * @param {Goal} goal
 */
export async function reconcileStartup(repo, state, index, goal) {
  for (const id of goal.specs) {
    const specState = (state.specs[id] ??= newSpecState());
    const status = index.get(id)?.parsed.frontmatter.status;
    if (status) specState.status = status;
  }
  // A current spec that left the goal or is no longer ready is not resumed.
  if (state.currentSpec && (!goal.specs.includes(state.currentSpec) || index.get(state.currentSpec)?.parsed.frontmatter.status !== 'ready')) {
    state.currentSpec = null;
  }
  const active = state.currentSpec ? state.specs[state.currentSpec] : null;
  if (active?.baseSha) {
    let newest = 0;
    for (const sha of await commitsBetween(repo, active.baseSha, 'HEAD')) {
      const trailers = await commitTrailers(repo, sha);
      if (trailers['Nyitl-Spec']?.[0] !== state.currentSpec) continue;
      const n = Number(trailers['Nyitl-Iteration']?.[0]);
      if (Number.isInteger(n) && n > newest) newest = n;
    }
    if (newest > active.iterations) {
      state.totals.iterations += newest - active.iterations;
      active.iterations = newest;
    }
  }
}

/**
 * Adds an iteration's usage to the spec and goal totals; unknown figures
 * bump the null counters instead, and partly known ones (a builder or a gate
 * left the figure unknown) add their known part and bump the partial ones.
 * Each counter exists for the round and for the whole spec.
 * @param {State} state
 * @param {string} specId
 * @param {{tokens: number|null, costUsd: number|null, partial?: {tokens: boolean, costUsd: boolean}}} usage
 */
export function applyUsage(state, specId, usage) {
  const s = state.specs[specId];
  s.iterations += 1;
  state.totals.iterations += 1;
  const partials = [(s.roundPartialUsage ??= { tokens: 0, costUsd: 0 }), (s.partialUsage ??= { tokens: 0, costUsd: 0 })];
  const nulls = [s.roundNullUsage, (s.nullUsage ??= { tokens: 0, costUsd: 0 })];
  for (const field of /** @type {const} */ (['tokens', 'costUsd'])) {
    if (usage[field] === null) for (const n of nulls) n[field] += 1;
    else if (usage.partial?.[field]) for (const p of partials) p[field] += 1;
  }
  if (usage.tokens !== null) {
    s.tokens += usage.tokens;
    state.totals.tokens += usage.tokens;
  }
  if (usage.costUsd !== null) {
    s.costUsd += usage.costUsd;
    state.totals.costUsd += usage.costUsd;
  }
}

/**
 * A per-spec budget tripped in the current round (measured from roundStart).
 * Called after a failing iteration only: a passing one always closes.
 * @param {import('./types.mjs').SpecState} specState
 * @param {import('./types.mjs').SpecBudget} budget
 * @returns {BreakerReason|null}
 */
export function checkSpecBudget(specState, budget) {
  if (specState.iterations - specState.roundStart.iterations >= budget.max_iterations) return 'max_iterations';
  if (specState.tokens - specState.roundStart.tokens >= budget.max_tokens) return 'max_tokens';
  if (specState.costUsd - specState.roundStart.costUsd + USD_EPSILON >= budget.max_usd) return 'max_usd';
  return null;
}

/**
 * A goal-wide cumulative budget tripped; null limits are unlimited.
 * @param {State} state
 * @param {import('./types.mjs').GoalBudget} goalBudget
 * @returns {BreakerReason|null}
 */
export function checkGoalBudget(state, goalBudget) {
  if (goalBudget.max_tokens !== null && state.totals.tokens >= goalBudget.max_tokens) return 'max_tokens';
  if (goalBudget.max_usd !== null && state.totals.costUsd + USD_EPSILON >= goalBudget.max_usd) return 'max_usd';
  return null;
}

/**
 * Stall bookkeeping after a failing iteration: the count goes up when the tree
 * did not change (after Scope's restore) or the failure repeats, and resets
 * otherwise.
 * @param {import('./types.mjs').SpecState} specState
 * @param {{postScopeTree: string, preIterTree: string, signature: string|null}} iteration
 */
export function updateStall(specState, { postScopeTree, preIterTree, signature }) {
  const unchanged = postScopeTree === preIterTree;
  const repeated = signature !== null && signature === specState.lastFailureSignature;
  specState.stallCount = unchanged || repeated ? specState.stallCount + 1 : 0;
  specState.lastFailureSignature = signature;
}

/**
 * Calls `onBreaker`; an exception is returned as a warning, never thrown.
 * @param {ResolvedConfig} config
 * @param {State} state
 * @param {BreakerReason} reason
 * @returns {Promise<string|null>}
 */
async function callOnBreaker(config, state, reason) {
  if (!config.hooks.onBreaker) return null;
  try {
    await config.hooks.onBreaker({ spec: state.currentSpec, state }, reason);
    return null;
  } catch (e) {
    return `hook onBreaker failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/**
 * The end-of-run status and exit code when nothing is runnable.
 * @param {Map<string, IndexedSpec>} index
 * @param {Goal} goal
 * @returns {{status: 'done'|'awaiting-verification'|'idle', result: RunResult}}
 */
function finalStatus(index, goal) {
  const status = goalStatusFromSpecs(index, goal);
  if (status === 'done') return { status, result: { exitCode: 0, message: `goal ${goal.id} is done: every spec passed human verification` } };
  if (status === 'awaiting-verification') {
    const awaiting = goal.specs.filter((id) => index.get(id)?.parsed.frontmatter.status === 'built');
    return { status, result: { exitCode: 4, message: `machine work finished; awaiting human verification: ${awaiting.join(', ')} (run nyitl verify)` } };
  }
  const blocked = explainBlocked(index, goal);
  return { status, result: { exitCode: 0, message: `nothing to run${blocked.length ? `: ${blocked.join('; ')}` : ''}` } };
}

/**
 * The spec loop shared by `run` and `resume`. Holds the lock until it returns.
 * @param {{repo: string, store: Store, config: ResolvedConfig, goalPath: string, state: State, pause: PauseController,
 *   log: (line: string) => void, deps: RunnerDeps, manualChanges?: string[]}} args
 * @returns {Promise<RunResult>}
 */
export async function runSpecs({ repo, store, config, goalPath, state, pause, log, deps, manualChanges = [] }) {
  const opts = state.runOptions;
  let pendingManual = manualChanges;
  /** @param {State['status']} status */
  const setStatus = async (status) => {
    state.status = status;
    await store.writeState(state);
  };
  /** Specs whose closure message passed commit-msg in this run. @type {Set<string>} */
  const preflighted = new Set();
  /**
   * Persists the breaker, calls onBreaker and stops the run with exit 2. A hook
   * exception is logged, and recorded in the receipt of the iteration that
   * tripped the breaker, when there is one.
   * @param {BreakerReason} reason
   * @param {string} detail
   * @param {import('./types.mjs').Receipt|null} [receipt]
   * @returns {Promise<RunResult>}
   */
  const tripBreaker = async (reason, detail, receipt = null) => {
    state.breakerReason = reason;
    await setStatus('breaker');
    const hookFailed = await callOnBreaker(config, state, reason);
    if (hookFailed) {
      log(`warning: ${hookFailed}`);
      if (receipt) {
        receipt.warnings.push(hookFailed);
        await store.writeReceipt(receipt);
      }
    }
    const next = reason === 'tamper' ? 'inspect the repository, then run nyitl resume --ack-tamper' : 'raise the budget or fix the cause, then run nyitl resume';
    return { exitCode: 2, message: `breaker ${reason} on ${state.currentSpec}: ${detail}; ${next}` };
  };
  try {
    for (;;) {
      if (pause.requested || (await store.consumeControl())) {
        await setStatus('paused');
        return { exitCode: 3, message: 'paused between iterations; continue with nyitl resume' };
      }
      const index = await loadSpecIndex(repo, config.paths.specs);
      const goal = await loadGoal(repo, goalPath);
      validateGraph(index, goal);
      const specId = state.currentSpec ?? nextRunnable(index, goal, { targetSpec: opts.targetSpec });
      if (!specId) {
        const end = finalStatus(index, goal);
        await setStatus(end.status);
        return end.result;
      }
      const spec = /** @type {IndexedSpec} */ (index.get(specId));
      const specState = (state.specs[specId] ??= newSpecState());
      const goalBudget = resolveGoalBudget({ cli: { maxUsd: opts.maxUsd }, goal, config });

      // Preconditions of every iteration, before anything is recorded for it.
      if ((await currentBranch(repo)) !== state.branch) {
        await setStatus('failed');
        return failure(`the current branch is not ${state.branch}; switch back to it and run nyitl resume`);
      }
      if (!(await isClean(repo))) {
        await setStatus('failed');
        return failure('the working tree changed outside the loop; commit or revert the changes and run nyitl resume');
      }
      const realigned = await git(repo, ['reset', '-q'], { allowFail: true });
      if (realigned.code !== 0) {
        await setStatus('failed');
        return failure(`cannot realign the git index: ${realigned.stderr.trim()}`);
      }

      // A spec starts when it is new here or has no iteration yet in this round
      // (a resume after a pre-spec goal breaker starts it again).
      if (state.currentSpec !== specId || specState.iterations === specState.roundStart.iterations) {
        // Goal budgets are checked before a spec starts, so a sprint over budget spends nothing more.
        const over = checkGoalBudget(state, goalBudget);
        if (over) {
          state.currentSpec = specId;
          return await tripBreaker(over, `the goal budget is spent before ${specId} starts`);
        }
        state.currentSpec = specId;
        specState.baseSha ??= await headSha(repo);
        await store.writeState(state);
        log(`${specId}: starting (round ${specState.round})`);
      }

      const iteration = specState.iterations + 1;
      const budget = resolveSpecBudget({ cli: { maxIterations: opts.maxIterations }, spec, config });
      // Within a round (a resume after a budget breaker, a pause or a crash), the
      // budgets that stopped it must have been raised before another iteration.
      if (specState.iterations > specState.roundStart.iterations) {
        const specOver = checkSpecBudget(specState, budget);
        if (specOver) return await tripBreaker(specOver, `the ${specId} budget for round ${specState.round} is spent`);
        const goalOver = checkGoalBudget(state, goalBudget);
        if (goalOver) return await tripBreaker(goalOver, 'the goal budget is spent');
      }
      // commit-msg must accept the closure message before tokens are spent: a
      // spec promoted during a pause, or edited after a failed closure, was
      // never checked by nyitl run.
      if (!preflighted.has(specId)) {
        const pre = await preflightCommitMsg({ repo, message: closureMessageFor({ config, spec, specState }) });
        if (!pre.ok) {
          await setStatus('failed');
          return failure(`preflight ${specId}: commit-msg rejects the closure message\n${pre.output.trim()}`);
        }
        preflighted.add(specId);
      }
      const adapterName = opts.adapter ?? config.builder.adapter;
      const adapterOptions = adapterName === config.builder.adapter ? config.builder.options : {};
      const r = await runIteration({
        repo, store, config, spec, goalPath, state, iteration,
        adapter: getAdapter(adapterName, adapterOptions),
        builderInfo: { adapter: adapterName, model: typeof adapterOptions.model === 'string' ? adapterOptions.model : null },
        pause, budget, manualChanges: pendingManual, deps,
      });
      pendingManual = [];
      applyUsage(state, specId, r.usage);
      log(`${specId} iteration ${iteration}: ${r.verdict}`);
      if (r.usage.tokens === null || r.usage.costUsd === null) log(`warning: usage unknown for ${specId} iteration ${iteration}; budgets cannot count it`);
      else if (r.usage.partial.tokens || r.usage.partial.costUsd) log(`warning: usage partly unknown for ${specId} iteration ${iteration}; budgets count only the known part`);

      if (r.verdict === 'breaker') return await tripBreaker('tamper', r.receipt.warnings.join('; '), r.receipt);
      if (r.verdict === 'paused') {
        // `nyitl pause` wrote control.json before its signal: this pause answers it.
        await store.deleteControl();
        await setStatus('paused');
        return { exitCode: 3, message: `paused during ${specId} iteration ${iteration}; continue with nyitl resume` };
      }
      if (r.verdict === 'pass') {
        await store.writeState(state);
        const closed = await closeSpec({ repo, store, config, state, spec, iteration, receipt: r.receipt });
        if (closed.outcome === 'built') {
          log(`${specId}: built`);
          continue;
        }
        if (closed.outcome === 'fatal') {
          await setStatus('failed');
          return failure(`cannot close ${specId}: ${closed.receipt.gates.at(-1)?.details ?? 'closure failed'}\n${closed.output}`.trim());
        }
        log(`${specId}: the closure commit was rejected by pre-commit; another iteration will fix it`);
        r.receipt = closed.receipt;
      }

      // A failing iteration (or a closure retry): stall, then budgets.
      updateStall(specState, { postScopeTree: r.postScopeTree, preIterTree: r.preIterTree, signature: r.receipt.failureSignature });
      await store.writeState(state);
      const specOver = checkSpecBudget(specState, budget);
      if (specOver) return await tripBreaker(specOver, `the ${specId} budget for round ${specState.round} is spent`, r.receipt);
      const goalOver = checkGoalBudget(state, goalBudget);
      if (goalOver) return await tripBreaker(goalOver, 'the goal budget is spent', r.receipt);
      if (specState.stallCount >= budget.stall_limit) return await tripBreaker('stall', `${specState.stallCount} iterations without progress`, r.receipt);
    }
  } catch (e) {
    state.status = 'failed';
    await store.writeState(state).catch(() => {});
    if (e instanceof ConfigError || e instanceof GraphError || e instanceof SpecParseError) return failure(e.message);
    throw e;
  }
}

/**
 * The ready goal specs this run can reach, in order: each one's dependencies
 * are built, done, or earlier in the chain.
 * @param {Map<string, IndexedSpec>} index
 * @param {Goal} goal
 * @param {string|null} targetSpec
 * @returns {string[]}
 */
function runnableChain(index, goal, targetSpec) {
  const satisfied = new Set([...index.values()].filter((sp) => ['built', 'done'].includes(sp.parsed.frontmatter.status ?? '')).map((sp) => sp.id));
  /** @type {string[]} */
  const chain = [];
  for (const id of topoOrder(index, goal.specs)) {
    const spec = index.get(id);
    if (spec?.parsed.frontmatter.status !== 'ready' || (targetSpec && id !== targetSpec)) continue;
    if (spec.parsed.frontmatter.depends_on.every((d) => satisfied.has(d))) {
      chain.push(id);
      satisfied.add(id);
    }
  }
  return chain;
}

/**
 * `nyitl run` (design §5.8).
 * @param {{cwd: string, goalPath?: string, targetSpec?: string|null, adapter?: string|null, maxIterations?: number|null,
 *   maxUsd?: number|null, dryRun?: boolean, pause?: PauseController, log?: (line: string) => void, deps?: RunnerDeps}} opts
 * @returns {Promise<RunResult>}
 */
export async function runGoal(opts) {
  const log = opts.log ?? (() => {});
  const deps = opts.deps ?? {};
  const repo = await repoRootOf(opts.cwd);
  if (!repo) return failure('nyitl run must be started inside a git repository');
  if (!(await headSha(repo)) || !(await currentBranch(repo))) return failure('nyitl run needs a branch with at least one commit');

  /** @type {Awaited<ReturnType<typeof loadProject>>} */
  let project;
  try {
    project = await loadProject(repo, opts.cwd, opts.goalPath);
  } catch (e) {
    return userError(e);
  }
  const { config, goalPath } = project;
  // An extensionless probe: a `*.json` rule must not pass for `.nyitl/`.
  const ignored = await git(repo, ['check-ignore', '-q', '.nyitl/nyitl-ignore-probe'], { allowFail: true });
  if (ignored.code !== 0) return failure('add .nyitl/ to .gitignore (nyitl init does it)');

  const targetSpec = opts.targetSpec ?? null;
  /** @type {RunOptions} */
  const runOptions = { goalPath, targetSpec, adapter: opts.adapter ?? null, maxIterations: opts.maxIterations ?? null, maxUsd: opts.maxUsd ?? null };

  /**
   * Every check that needs no write: target, budgets, adapter, preflight.
   * @param {Map<string, IndexedSpec>} index
   * @param {Goal} goal
   * @returns {Promise<{error: string}|{toRun: string[], lines: string[], ok: boolean}>}
   */
  const check = async (index, goal) => {
    if (targetSpec) {
      const problem = targetProblem(index, goal, targetSpec);
      if (problem) return { error: problem };
    }
    const goalBudget = resolveGoalBudget({ cli: { maxUsd: runOptions.maxUsd }, goal, config });
    const adapterName = runOptions.adapter ?? config.builder.adapter;
    getAdapter(adapterName, adapterName === config.builder.adapter ? config.builder.options : {});
    const toRun = runnableChain(index, goal, targetSpec);
    const lines = [`goal ${goal.id} (${goalPath})`, `order: ${topoOrder(index, goal.specs).map((id) => `${id} (${index.get(id)?.parsed.frontmatter.status})`).join(', ')}`];
    for (const id of toRun) {
      const b = resolveSpecBudget({ cli: { maxIterations: runOptions.maxIterations }, spec: /** @type {IndexedSpec} */ (index.get(id)), config });
      lines.push(`${id} budget: ${Object.entries(b).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    }
    lines.push(`goal budget: max_tokens=${goalBudget.max_tokens ?? 'unlimited'} max_usd=${goalBudget.max_usd ?? 'unlimited'}`);
    let ok = true;
    for (const id of toRun) {
      const spec = /** @type {IndexedSpec} */ (index.get(id));
      const r = await preflightCommitMsg({ repo, message: closureMessageFor({ config, spec, specState: newSpecState() }) });
      lines.push(`preflight ${id}: ${r.ok ? 'ok' : `commit-msg rejects the closure message\n${r.output.trim()}`}`);
      ok = ok && r.ok;
    }
    return { toRun, lines, ok };
  };

  /** @type {Awaited<ReturnType<typeof check>>} */
  let checked;
  try {
    checked = await check(project.index, project.goal);
  } catch (e) {
    return userError(e);
  }
  if ('error' in checked) return failure(checked.error);
  if (opts.dryRun) return { exitCode: 0, message: checked.lines.join('\n') };
  if (!checked.ok) return failure(checked.lines.filter((l) => l.startsWith('preflight ') && !l.endsWith(': ok')).join('\n'));

  const store = createStore(repo);
  // A live runner is reported as such, whatever its state says.
  const live = await store.readLock();
  if (live && isPidAlive(live.pid)) return userError(new LockHeldError(live.pid));
  const existing = await store.readState();
  /** @param {State|null} st */
  const refusal = async (st) => {
    if (st && INTERRUPTED.includes(st.status)) return `the goal ${st.goalId} is ${st.status}: continue it with nyitl resume`;
    if (st && st.goalId !== project.goal.id && st.status !== 'done') return `.nyitl/state.json belongs to the unfinished goal ${st.goalId}; finish it first`;
    const continuing = st && st.goalId === project.goal.id;
    if (continuing && (await currentBranch(repo)) !== st.branch) return `the goal ${project.goal.id} runs on ${st.branch}: switch to it first`;
    if (!continuing) {
      const branchExists = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/nyitl/${project.goal.id}`], { allowFail: true });
      if (branchExists.code === 0) return `the branch nyitl/${project.goal.id} exists without matching state: rename or delete it first`;
    }
    return null;
  };
  // An interrupted verdict is reconciled by the shared startup before anything
  // else (design §5.7): it may leave a spec edit behind, or finish the goal, so
  // the refusals and the clean tree are checked after it.
  if (!existing?.verifying) {
    const refused = await refusal(existing);
    if (refused) return failure(refused);
  }
  // Before the clean tree: an unfinished merge is dirty too, and "commit" would conclude it.
  const busy = await inProgressProblem(repo);
  if (busy) return failure(busy);
  const cleanMessage = 'the working tree must be clean before nyitl run: commit or stash your changes';
  if (!existing?.verifying && !(await isClean(repo))) return failure(cleanMessage);

  /** @type {Awaited<ReturnType<typeof sharedStartup>>} */
  let startup;
  try {
    startup = await sharedStartup({ repo, store, config, deps, log });
  } catch (e) {
    return userError(e);
  }
  try {
    let { index, goal } = project;
    if (existing?.verifying) {
      // The reconciliation may have changed spec statuses: check again.
      try {
        index = await loadSpecIndex(repo, config.paths.specs);
        goal = await loadGoal(repo, goalPath);
        validateGraph(index, goal);
        const again = await check(index, goal);
        if ('error' in again) return failure(again.error);
        if (!again.ok) return failure(again.lines.filter((l) => l.startsWith('preflight ') && !l.endsWith(': ok')).join('\n'));
      } catch (e) {
        return userError(e);
      }
    }
    const again = await refusal(startup.state);
    if (again) return failure(again);
    // Checked again under the lock: an operation may have begun meanwhile.
    const stillBusy = await inProgressProblem(repo);
    if (stillBusy) return failure(stillBusy);
    if (!(await isClean(repo))) return failure(cleanMessage);
    await store.deleteControl();
    /** @type {State} */
    let state;
    if (startup.state && startup.state.goalId === goal.id) {
      state = startup.state;
      await reconcileStartup(repo, state, index, goal);
      if (targetSpec && state.currentSpec && state.currentSpec !== targetSpec) {
        return failure(`${state.currentSpec} is in progress in this goal: finish it (nyitl run without --spec) before targeting ${targetSpec}`);
      }
      state.runOptions = runOptions;
      state.breakerReason = null;
    } else {
      const branch = `nyitl/${goal.id}`;
      await git(repo, ['switch', '-q', '-c', branch]);
      state = newState({ goalId: goal.id, branch, runOptions });
      await reconcileStartup(repo, state, index, goal);
    }
    state.status = 'running';
    await store.writeState(state);
    return await runSpecs({ repo, store, config, goalPath, state, pause: opts.pause ?? createPauseController(), log, deps });
  } finally {
    await startup.release();
  }
}

/**
 * The state and what awaits the human, read-only.
 * @param {{cwd: string}} args
 * @returns {Promise<{state: State|null, awaiting: string[], blocked: string[]}>}
 */
export async function goalStatus({ cwd }) {
  const repo = await repoRootOf(cwd);
  if (!repo) return { state: null, awaiting: [], blocked: [] };
  const state = await createStore(repo).readState();
  try {
    const { index, goal } = await loadProject(repo, repo, state?.runOptions.goalPath);
    return {
      state,
      awaiting: goal.specs.filter((id) => index.get(id)?.parsed.frontmatter.status === 'built'),
      blocked: explainBlocked(index, goal),
    };
  } catch (e) {
    if (e instanceof ConfigError || e instanceof GraphError || e instanceof SpecParseError) return { state, awaiting: [], blocked: [e.message] };
    throw e;
  }
}


/**
 * `nyitl pause` (design §5.9): asks the live runner to pause. Writes nothing
 * when no runner holds the lock.
 * @param {{cwd: string}} args
 * @returns {Promise<{exitCode: 0|1, message: string}>}
 */
export async function pauseGoal({ cwd }) {
  /** @param {string} message @returns {{exitCode: 1, message: string}} */
  const refuse = (message) => ({ exitCode: 1, message });
  const repo = await repoRootOf(cwd);
  if (!repo) return refuse('nyitl pause must be started inside a git repository');
  const store = createStore(repo);
  const lock = await store.readLock();
  if (!lock || !isPidAlive(lock.pid)) return refuse('no nyitl run is active here: nothing to pause');
  await store.writeControl('pause');
  try {
    process.kill(lock.pid, 'SIGINT');
  } catch (e) {
    // A pause that was not delivered must not wait for the next run.
    await store.deleteControl().catch(() => {});
    return refuse(`cannot signal the runner (pid ${lock.pid}): ${e instanceof Error ? e.message : String(e)}`);
  }
  return { exitCode: 0, message: `pause requested: the runner (pid ${lock.pid}) stops safely and exits with code 3` };
}

/**
 * Paths changed by hand: the dirty paths, plus the files of the human
 * commits made after the newest checkpoint.
 * @param {string} repo
 * @param {string|null} baseSha
 * @returns {Promise<{paths: string[], humanCommitsOverCheckpoints: boolean}>}
 */
async function manualChangesOf(repo, baseSha) {
  /** @type {Set<string>} */
  const paths = new Set();
  const status = await git(repo, ['status', '--porcelain', '-z', '--untracked-files=all']);
  const records = status.stdout.split('\0').filter(Boolean);
  for (let i = 0; i < records.length; i++) {
    const code = records[i].slice(0, 2);
    paths.add(records[i].slice(3));
    if (code.includes('R') || code.includes('C')) i++;
  }
  let humanCommitsOverCheckpoints = false;
  if (baseSha) {
    const commits = await commitsBetween(repo, baseSha, 'HEAD');
    let sawHuman = false;
    for (const sha of commits) {
      const isCheckpoint = Boolean((await commitTrailers(repo, sha))['Nyitl-Checkpoint']);
      if (isCheckpoint) {
        humanCommitsOverCheckpoints = sawHuman;
        break;
      }
      sawHuman = true;
      // A merge lists what it brought into the first parent, its own resolutions included.
      const files = await git(repo, ['diff-tree', '--no-commit-id', '-r', '--diff-merges=first-parent', '-z', '--name-only', sha]);
      for (const f of files.stdout.split('\0').filter(Boolean)) paths.add(f);
    }
  }
  return { paths: [...paths].sort(), humanCommitsOverCheckpoints };
}

/**
 * Commits the human's pending work as a `manual` checkpoint, with no Scope
 * gate and no restore: human work is never reverted. Between specs it
 * belongs to no spec.
 * @param {string} repo
 * @param {string|null} specId
 */
async function manualCheckpoint(repo, specId) {
  return checkpointCommit(repo, {
    message: specId ? `chore(nyitl): manual changes during pause ${specId}` : 'chore(nyitl): manual changes during pause',
    trailers: specId ? { 'Nyitl-Spec': specId, 'Nyitl-Checkpoint': 'manual' } : { 'Nyitl-Checkpoint': 'manual' },
  });
}

/**
 * Before a crash recovery reads anything from the working tree: puts back the
 * harness files the builder could have edited during the crashed iteration,
 * as they were before it (`preIterHead`). The config goes first, since loading
 * it runs it; then the goal and the specs, which decide what Scope allows.
 * Nothing is touched when no builder ran (no snapshot) or a closure, harness
 * work, was in progress.
 * @param {string} repo
 * @param {Store} store
 * @param {State} state
 * @returns {Promise<import('./types.mjs').Violation[]>} what was restored, as global-deny violations
 */
async function restoreHarnessBeforeRecovery(repo, store, state) {
  if (state.closing) return [];
  const snapshot = await store.readActiveIteration();
  if (!snapshot) return [];
  const trusted = snapshot.preIterHead;
  /** @param {string[]} paths */
  const restore = async (paths) => {
    const tracked = await git(repo, ['diff', '--name-only', '-z', trusted, '--', ...paths]);
    const untracked = await git(repo, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths]);
    const changed = [...new Set(`${tracked.stdout}\0${untracked.stdout}`.split('\0').filter(Boolean))].sort();
    await restorePaths(repo, changed, { source: trusted });
    return changed;
  };
  const restored = await restore([CONFIG_FILE]);
  const config = await loadConfig(repo);
  restored.push(...(await restore([state.runOptions.goalPath, config.paths.specs])));
  return restored.map((path) => ({ path, rule: /** @type {const} */ ('global-deny') }));
}

/**
 * Crash recovery (`running`): closing first, then the persisted iteration is
 * checked like a finished builder run (tamper, Scope, a `wip [crash]` checkpoint).
 * `restored` are the harness files already put back before loading.
 * @param {{repo: string, store: Store, config: ResolvedConfig, goalPath: string, state: State, index: Map<string, IndexedSpec>,
 *   log: (line: string) => void, restored?: import('./types.mjs').Violation[]}} args
 * @returns {Promise<{breakerReasons: string[]}>}
 */
async function recoverCrash({ repo, store, config, goalPath, state, index, log, restored = [] }) {
  const closing = await reconcileClosing({ repo, store, config, state });
  if (closing !== 'none') {
    log(`recovered an interrupted closure: ${closing}`);
    if (closing === 'finished') return { breakerReasons: [] };
  }
  const specId = state.currentSpec;
  if (!specId) return { breakerReasons: [] };
  const spec = index.get(specId);
  const specState = state.specs[specId];
  /** Moves the spec's iteration counter up to n, and the goal's with it. @param {number} n */
  const countUpTo = (n) => {
    if (n <= specState.iterations) return;
    state.totals.iterations += n - specState.iterations;
    specState.iterations = n;
  };
  const snapshot = await store.readActiveIteration();
  /** @type {import('./types.mjs').Violation[]} */
  let extra = [...restored];
  if (snapshot) {
    const tamper = await checkTamper({ repo, store, config, snapshot, ignoreLock: true });
    if (tamper.breaker) return { breakerReasons: tamper.reasons };
    extra = [...extra, ...tamper.violations];
    countUpTo(snapshot.iteration);
  }
  // The temp-index diff, not `git status`, decides: it sees case-only renames
  // that a case-insensitive `git status` reports as clean.
  const diff = spec ? await tempIndexDiff(repo, store.paths.tmp) : null;
  if (spec && diff && (diff.files.length || diff.removedSpecial.length || extra.length)) {
    // Leftovers with no snapshot become a new iteration: a finished one keeps its ref.
    if (!snapshot) countUpTo(specState.iterations + 1);
    const iteration = specState.iterations;
    const special = diff.removedSpecial.map((p) => ({ path: p, rule: /** @type {const} */ ('special-file') }));
    const scope = await runScopeGate({ repo, store, spec, config, goalPath, changedFiles: diff.files, extraViolations: [...extra, ...special] });
    if (scope.violations.length) log(`crash recovery restored: ${scope.violations.map((v) => `${v.path ?? '(repository)'} [${v.rule}]`).join(', ')}`);
    const sha = await checkpointCommit(repo, {
      message: `chore(nyitl): checkpoint ${specId} iter ${iteration} wip [crash]`,
      trailers: { 'Nyitl-Spec': specId, 'Nyitl-Iteration': String(iteration), 'Nyitl-Checkpoint': 'agent' },
    });
    await updateRef(repo, `refs/nyitl/checkpoints/${specId}/iter-${iteration}`, sha ?? /** @type {string} */ (await headSha(repo)));
  }
  await store.clearActiveIteration();
  return { breakerReasons: [] };
}

/**
 * Why a stored goal cannot be resumed (design §5.9), or null.
 * @param {State} st
 * @returns {string|null}
 */
function notResumable(st) {
  if (st.status === 'idle' || st.status === 'awaiting-verification' || st.status === 'done') {
    const next = st.status === 'awaiting-verification' ? 'nyitl verify' : 'nyitl run';
    return `nothing to resume: the goal ${st.goalId} is ${st.status}; use ${next}`;
  }
  if (!INTERRUPTED.includes(st.status)) return `nothing to resume: the goal ${st.goalId} has the unknown status ${st.status}`;
  return null;
}

/**
 * `nyitl resume` (design §5.9).
 * @param {{cwd: string, ackTamper?: boolean, maxIterations?: number|null, maxUsd?: number|null, pause?: PauseController,
 *   log?: (line: string) => void, deps?: RunnerDeps}} opts
 * @returns {Promise<RunResult>}
 */
export async function resumeGoal(opts) {
  const log = opts.log ?? (() => {});
  const deps = opts.deps ?? {};
  const repo = await repoRootOf(opts.cwd);
  if (!repo) return failure('nyitl resume must be started inside a git repository');
  const store = createStore(repo);
  const before = await store.readState();
  if (!before) return failure('nothing to resume: start a goal with nyitl run');
  // Checked before the lock too, so a refusal writes nothing.
  const refused = notResumable(before);
  if (refused) return failure(refused);
  // A live runner is reported as such, and nothing is touched under it.
  const live = await store.readLock();
  if (live && isPidAlive(live.pid)) return userError(new LockHeldError(live.pid));

  /** @type {import('./types.mjs').Violation[]} */
  let restored = [];
  /** @type {Awaited<ReturnType<typeof loadProject>>} */
  let project;
  try {
    // After a crash the tree holds untrusted builder work: the config, goal and
    // specs it may have edited go back before any of them is loaded.
    if (before.status === 'running') restored = await restoreHarnessBeforeRecovery(repo, store, before);
    project = await loadProject(repo, repo, before.runOptions.goalPath);
  } catch (e) {
    return userError(e);
  }
  const { config, goalPath, index, goal } = project;

  /** @type {Awaited<ReturnType<typeof sharedStartup>>} */
  let startup;
  try {
    startup = await sharedStartup({ repo, store, config, deps, log });
  } catch (e) {
    return userError(e);
  }
  try {
    const state = startup.state;
    if (!state) return failure('nothing to resume: start a goal with nyitl run');
    // The verdict reconciliation, or a run that ended meanwhile, may have moved the state on.
    if (state.goalId !== before.goalId || state.runOptions.goalPath !== before.runOptions.goalPath) {
      return failure('the state changed while nyitl resume was starting: run it again');
    }
    const again = notResumable(state);
    if (again) return failure(again);

    // CLI budgets are checked in memory, before anything is committed or recovered.
    /** @type {RunOptions} */
    const runOptions = { ...state.runOptions, maxIterations: opts.maxIterations ?? state.runOptions.maxIterations, maxUsd: opts.maxUsd ?? state.runOptions.maxUsd };
    try {
      resolveGoalBudget({ cli: { maxUsd: runOptions.maxUsd }, goal, config });
      for (const id of goal.specs) {
        const spec = index.get(id);
        if (spec) resolveSpecBudget({ cli: { maxIterations: runOptions.maxIterations }, spec, config });
      }
    } catch (e) {
      return userError(e);
    }
    await store.deleteControl();
    if ((await currentBranch(repo)) !== state.branch) return failure(`the goal ${state.goalId} runs on ${state.branch}: switch to it first`);
    const active = state.currentSpec ? state.specs[state.currentSpec] : null;
    if (active?.baseSha && !(await isAncestor(repo, active.baseSha, 'HEAD').catch(() => false))) {
      return failure(`the base ${active.baseSha.slice(0, 12)} of ${state.currentSpec} is not an ancestor of HEAD: the history was rewritten; inspect it before resuming`);
    }
    // A manual checkpoint would conclude the operation and a closure rollback would
    // reset it away. Only a crash mid-iteration has a snapshot that reports it as tamper.
    const busy = await inProgressProblem(repo);
    if (busy && !(state.status === 'running' && !state.closing && (await store.readActiveIteration()))) return failure(busy);

    /** @type {string[]} */
    let manualChanges = [];
    const specId = state.currentSpec;
    if (state.status === 'running') {
      const recovered = await recoverCrash({ repo, store, config, goalPath, state, index, log, restored });
      if (recovered.breakerReasons.length) {
        state.breakerReason = 'tamper';
        state.status = 'breaker';
        await store.writeState(state);
        // Stored as a breaker, the snapshot is spent: a later recovery would compare a newer state with it.
        await store.clearActiveIteration();
        const hookFailed = await callOnBreaker(config, state, 'tamper');
        if (hookFailed) log(`warning: ${hookFailed}`);
        return { exitCode: 2, message: `tamper detected while recovering from a crash: ${recovered.breakerReasons.join(', ')}; inspect the repository, then run nyitl resume --ack-tamper` };
      }
    } else {
      const tamper = state.status === 'breaker' && state.breakerReason === 'tamper';
      if (tamper) {
        if (!opts.ackTamper) return failure('the run stopped on a tamper breaker: inspect the repository, then run nyitl resume --ack-tamper');
        if (!(await isClean(repo))) return failure('the working tree must be clean to resume after a tamper breaker: revert or commit the leftovers first');
      } else if (state.status === 'failed') {
        if (!(await isClean(repo))) return failure('the working tree must be clean to resume after a failure: commit or revert your changes first');
      }
      // Whatever the human changed, committed or not, reaches the first resumed prompt.
      const manual = await manualChangesOf(repo, active?.baseSha ?? null);
      if (manual.humanCommitsOverCheckpoints) {
        const advice = state.status === 'failed' || tamper ? '' : ' Prefer leaving pause-time changes uncommitted: resume wraps them into one manual checkpoint.';
        log(`warning: human commits sit on top of earlier checkpoints; those checkpoints stay in history and their files are not re-checked by pre-commit at closure.${advice}`);
      }
      if (!(await isClean(repo))) await manualCheckpoint(repo, specId);
      manualChanges = manual.paths;
      if (state.status === 'breaker' && active) active.stallCount = 0;
    }

    // CLI overrides go into the state only after the recovery checks above.
    state.runOptions = runOptions;
    state.status = 'running';
    state.breakerReason = null;
    await reconcileStartup(repo, state, await loadSpecIndex(repo, config.paths.specs), goal);
    await store.writeState(state);
    return await runSpecs({ repo, store, config, goalPath, state, pause: opts.pause ?? createPauseController(), log, deps, manualChanges });
  } finally {
    await startup.release();
  }
}
