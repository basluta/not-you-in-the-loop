// One iteration of the loop (design §5.5): snapshot, builder, tamper
// detection, gates, checkpoint and receipt. The goal runner owns the
// preconditions, the between-iterations pause, counters and closure.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveVerifyCommands } from './config.mjs';
import { buildPrompt } from './prompt.mjs';
import { failureSignature } from './signature.mjs';
import { takeSnapshot, checkTamper } from './tamper.mjs';
import { treeOf, tempIndexDiff, fullDiff, checkpointCommit, updateRef, headSha } from './git.mjs';
import { totalTokens } from './adapters/usage.mjs';
import { runScopeGate } from './gates/scope.mjs';
import { runTestGate } from './gates/test.mjs';
import { runSideEffectsGate } from './gates/side-effects.mjs';
import { dbGate as defaultDbGate } from './gates/db.mjs';
import { auditorGate as defaultAuditorGate } from './gates/auditor.mjs';
import { runCustomGates } from './gates/custom.mjs';
import { newSpecState } from './state-store.mjs';

/** @typedef {import('./types.mjs').IndexedSpec} IndexedSpec */
/** @typedef {import('./types.mjs').ResolvedConfig} ResolvedConfig */
/** @typedef {import('./types.mjs').State} State */
/** @typedef {import('./types.mjs').Adapter} Adapter */
/** @typedef {import('./types.mjs').AdapterResult} AdapterResult */
/** @typedef {import('./types.mjs').SpecBudget} SpecBudget */
/** @typedef {import('./types.mjs').Gate} Gate */
/** @typedef {import('./types.mjs').GateCtx} GateCtx */
/** @typedef {import('./types.mjs').GateResult} GateResult */
/** @typedef {import('./types.mjs').Receipt} Receipt */
/** @typedef {import('./types.mjs').ReceiptGate} ReceiptGate */
/** @typedef {import('./types.mjs').Violation} Violation */
/** @typedef {import('./types.mjs').Usage} Usage */
/** @typedef {import('./state-store.mjs').Store} Store */
/** @typedef {import('./pause.mjs').PauseController} PauseController */

/** Receipts keep the last 8 KiB of each gate's output. */
const RECEIPT_TAIL_BYTES = 8192;

/**
 * @typedef {object} IterationResult
 * @property {'pass'|'fail'|'paused'|'breaker'} verdict
 * @property {Receipt} receipt
 * @property {'tamper'} [breakerReason]
 * @property {string} postScopeTree
 * @property {string} preIterTree
 * @property {IterationUsage} usage
 */

/**
 * An iteration's figures. A figure is null when nobody reported it; it is
 * partial when some participants (builder, gates) reported it and others did not.
 * @typedef {{tokens: number|null, costUsd: number|null, partial: {tokens: boolean, costUsd: boolean}}} IterationUsage
 */

/**
 * The last 8 KiB of `text`, starting on a character boundary.
 * @param {string} text
 */
export function tail(text) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= RECEIPT_TAIL_BYTES) return text;
  let start = buf.length - RECEIPT_TAIL_BYTES;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString('utf8');
}

/**
 * @param {GateResult} g
 * @returns {ReceiptGate}
 */
const toReceiptGate = (g) => ({ name: g.name, status: g.status, details: g.details, outputTail: tail(g.output ?? ''), usage: g.usage ?? null });

/**
 * @param {string} name
 * @param {string} details
 * @returns {GateResult}
 */
const skipped = (name, details) => ({ name, status: 'skip', details });

/**
 * The gate that names a failure: the first failed one, except that
 * verify-side-effects outranks test (as in the failure signature).
 * @param {GateResult[]} gates
 */
function failedGateName(gates) {
  const failed = gates.filter((g) => g.status === 'fail');
  if (failed.length === 0) return null;
  // Side effects only run after scope, builder and db passed, and outrank test and custom gates.
  if (failed.some((g) => g.name === 'verify-side-effects')) return 'verify-side-effects';
  return failed[0].name;
}

/**
 * Builder plus gate usage. A figure is null only when nothing reported it, and
 * partial when a participant that reports usage left it unknown.
 * @param {Usage} builder
 * @param {GateResult[]} gates
 * @returns {IterationUsage}
 */
function iterationUsage(builder, gates) {
  /** @type {Usage[]} */
  const all = [builder, ...gates.map((g) => g.usage)].filter((u) => u !== null && u !== undefined && typeof u === 'object');
  /** @param {unknown} v @returns {v is number} */
  const known = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const perTokens = all.map((u) => totalTokens({
    inputTokens: known(u.inputTokens) ? u.inputTokens : null,
    outputTokens: known(u.outputTokens) ? u.outputTokens : null,
    cacheTokens: known(u.cacheTokens) ? u.cacheTokens : null,
    costUsd: null,
  }));
  const perCost = all.map((u) => u.costUsd);
  const tokens = perTokens.filter(known);
  const costs = perCost.filter(known);
  return {
    tokens: tokens.length ? tokens.reduce((a, b) => /** @type {number} */ (a) + /** @type {number} */ (b), 0) : null,
    costUsd: costs.length ? costs.reduce((a, b) => /** @type {number} */ (a) + /** @type {number} */ (b), 0) : null,
    partial: { tokens: tokens.length > 0 && tokens.length < perTokens.length, costUsd: costs.length > 0 && costs.length < perCost.length },
  };
}

/**
 * @param {string} path
 * @returns {Promise<string|null>}
 */
async function readOptional(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * Runs a gate, turning an exception into a failure.
 * @param {Gate} gate
 * @param {GateCtx} ctx
 * @returns {Promise<GateResult>}
 */
async function runGate(gate, ctx) {
  try {
    const r = await gate.run(ctx);
    return { ...r, name: gate.name };
  } catch (e) {
    return { name: gate.name, status: 'fail', details: `gate threw: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * @param {{repo: string, store: Store, config: ResolvedConfig, spec: IndexedSpec, goalPath: string, state: State, iteration: number,
 *   adapter: Adapter, builderInfo: {adapter: string, model: string|null}, pause: PauseController, budget: SpecBudget,
 *   manualChanges?: string[], deps?: {auditorGate?: Gate, dbGate?: Gate}}} args
 * @returns {Promise<IterationResult>}
 */
export async function runIteration(args) {
  const { repo, store, config, spec, goalPath, state, iteration, adapter, builderInfo, pause, budget } = args;
  const manualChanges = args.manualChanges ?? [];
  const dbGate = args.deps?.dbGate ?? defaultDbGate;
  const auditorGate = args.deps?.auditorGate ?? defaultAuditorGate;
  const startedAt = new Date().toISOString();
  const specState = state.specs[spec.id] ?? newSpecState();
  const round = specState.round;
  /** @type {string[]} */
  const warnings = [];

  // 1. Snapshot, persisted for crash recovery.
  const snapshot = await takeSnapshot({ repo, store, config, spec: spec.id, iteration });
  await store.writeActiveIteration(snapshot);
  const preIterTree = await treeOf(repo, 'HEAD');
  const baseSha = specState.baseSha ?? snapshot.preIterHead;

  // 2. The prompt, rebuilt from disk.
  const constitution = (await readOptional(join(repo, config.paths.constitution))) ?? '';
  /** @type {{path: string, text: string}[]} */
  const contextFiles = [];
  for (const path of [...new Set([...config.context.files, ...spec.parsed.frontmatter.context_files])]) {
    const text = await readOptional(join(repo, path));
    if (text === null) warnings.push(`context file ${path} does not exist`);
    else contextFiles.push({ path, text });
  }
  const verify = resolveVerifyCommands({ spec, config, baseSha });
  const prompt = buildPrompt({
    constitution,
    contextFiles,
    specPath: spec.path,
    specText: spec.text,
    baseSha,
    verifyCommands: verify.list,
    reopenFeedback: specState.reopenFeedback,
    lastReceipt: await store.latestMachineReceipt(spec.id, round),
    manualChanges,
  });

  /** @type {GateCtx} */
  const ctx = {
    repoRoot: repo,
    spec,
    config,
    constitution,
    changedFiles: [],
    baseSha,
    preIterHead: snapshot.preIterHead,
    round,
    reopenFeedback: specState.reopenFeedback,
    builder: builderInfo,
    signal: pause.signal,
    fullDiff: () => fullDiff(repo, baseSha, store.paths.tmp),
  };
  /** @param {'beforeIteration'|'afterGates'} name @param {unknown[]} hookArgs */
  const callHook = async (name, ...hookArgs) => {
    const hook = config.hooks[name];
    if (!hook) return;
    try {
      await /** @type {(...a: unknown[]) => unknown} */ (hook)(...hookArgs);
    } catch (e) {
      warnings.push(`hook ${name} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // 3. The builder.
  await callHook('beforeIteration', ctx);
  /** @type {AdapterResult} */
  const built = await adapter.run({ prompt, cwd: repo, signal: pause.signal, timeoutMs: budget.iteration_timeout_ms, verifyCommands: verify.list });
  let paused = pause.signal.aborted && !built.timedOut;

  /** @type {GateResult[]} */
  const gates = [];
  /** @type {Violation[]} */
  const violations = [];
  /** @type {Receipt['diff']} */
  let diff = { files: [], insertions: 0, deletions: 0, treeHash: preIterTree };
  let postScopeTree = preIterTree;

  /**
   * @param {Receipt['verdict']} verdict
   * @param {string|null} checkpoint
   * @returns {Receipt}
   */
  const receiptFor = (verdict, checkpoint) => ({
    spec: spec.id,
    round,
    iteration,
    startedAt,
    endedAt: new Date().toISOString(),
    builder: { adapter: builderInfo.adapter, exitCode: built.exitCode, timedOut: built.timedOut, usage: built.usage },
    diff,
    violations,
    gates: gates.map(toReceiptGate),
    failureSignature: verdict === 'fail' ? failureSignature(gates, violations) : null,
    verdict,
    checkpoint,
    warnings,
  });
  const gateOrder = ['scope', 'builder', 'db', 'test', 'verify-side-effects', ...config.gates.map((g) => g.name), 'auditor'];
  /**
   * Adds a skip entry for every gate not run yet, keeping the canonical order.
   * @param {string} why
   */
  const fillSkipped = (why) => {
    const byName = new Map(gates.map((g) => [g.name, g]));
    const ordered = gateOrder.map((name) => byName.get(name) ?? skipped(name, why));
    gates.splice(0, gates.length, ...ordered, ...gates.filter((g) => !gateOrder.includes(g.name)));
  };
  /** True when a pause (not a timeout) aborted the run. */
  const pausedNow = () => pause.signal.aborted && !built.timedOut;
  /**
   * A pause that arrived during or after a gate: that gate's result (likely an
   * abort reported as a failure) becomes a skip, and the iteration is paused.
   * @param {number} keep how many gate entries to keep
   */
  const pausedAfter = (keep) => {
    gates.splice(keep);
    fillSkipped('skipped: paused');
    return checkpointAndPersist('paused');
  };
  /** @param {Receipt} receipt @returns {IterationResult} */
  const resultOf = (receipt) => ({
    verdict: receipt.verdict,
    receipt,
    ...(receipt.verdict === 'breaker' ? { breakerReason: /** @type {const} */ ('tamper') } : {}),
    postScopeTree,
    preIterTree,
    usage: iterationUsage(built.usage, gates),
  });
  /** @param {string[]} reasons @param {Violation[]} [extra] */
  const breaker = async (reasons, extra = []) => {
    violations.push(...extra);
    fillSkipped(`skipped: tamper breaker (${reasons.join(', ')})`);
    warnings.push(`tamper breaker: ${reasons.join(', ')}`);
    const receipt = receiptFor('breaker', null);
    await callHook('afterGates', ctx, receipt);
    await pause.critical(async () => {
      // The builder may have broken .nyitl/receipts itself: the breaker must still stand.
      try {
        await store.writeReceipt(receipt);
      } catch (e) {
        receipt.warnings.push(`the breaker receipt could not be written: ${/** @type {Error} */ (e).message}`);
      }
      await store.clearActiveIteration();
    });
    return resultOf(receipt);
  };
  /**
   * Checkpoints the tree (when anything changed) and persists the receipt.
   * @param {'fail'|'paused'} verdict
   */
  const checkpointAndPersist = async (verdict) => {
    const label = verdict === 'paused' ? 'wip [paused]' : `fail [${failedGateName(gates) ?? 'unknown'}]`;
    const sha = await pause.critical(async () => {
      const commit = await checkpointCommit(repo, {
        message: `chore(nyitl): checkpoint ${spec.id} iter ${iteration} ${label}`,
        trailers: { 'Nyitl-Spec': spec.id, 'Nyitl-Iteration': String(iteration), 'Nyitl-Checkpoint': 'agent' },
      });
      await updateRef(repo, `refs/nyitl/checkpoints/${spec.id}/iter-${iteration}`, commit ?? /** @type {string} */ (await headSha(repo)));
      return commit;
    });
    const receipt = receiptFor(verdict, sha);
    // The hook runs outside the critical section, so a pause can still reach it.
    await callHook('afterGates', ctx, receipt);
    await pause.critical(async () => {
      await store.writeReceipt(receipt);
      await store.clearActiveIteration();
    });
    return resultOf(receipt);
  };

  // 4. Tamper detection; a breaker stops before any gate.
  const tamper = await checkTamper({ repo, store, config, snapshot });
  if (tamper.breaker) return breaker(tamper.reasons, tamper.violations);

  // 5. The iteration diff, with a temporary index.
  const worktree = await tempIndexDiff(repo, store.paths.tmp);
  diff = { files: worktree.files, insertions: worktree.insertions, deletions: worktree.deletions, treeHash: worktree.treeHash };
  for (const p of worktree.removedSpecial) warnings.push(`removed ${p}: git cannot record FIFOs, sockets or devices`);
  ctx.changedFiles = diff.files;

  // 6.1 Scope: always runs, even after a crash or a pause.
  // Entries git could not record were deleted to compute the diff: the builder made them.
  const special = worktree.removedSpecial.map((p) => ({ path: p, rule: /** @type {const} */ ('special-file') }));
  const scope = await runScopeGate({ repo, store, spec, config, goalPath, changedFiles: diff.files, extraViolations: [...tamper.violations, ...special] });
  gates.push(scope.result);
  violations.push(...scope.violations);
  postScopeTree = scope.postScopeTree;
  let failed = scope.result.status === 'fail';

  if (paused || pausedNow()) return pausedAfter(gates.length);

  // 6.2 Builder.
  const builderOutput = [built.stdoutTail, built.stderrTail].filter(Boolean).join('\n');
  if (failed) gates.push(skipped('builder', 'skipped after an earlier failure'));
  else if (built.timedOut) gates.push({ name: 'builder', status: 'fail', details: `the builder timed out after ${budget.iteration_timeout_ms} ms`, output: builderOutput, exitCode: null });
  else if (built.exitCode !== 0) gates.push({ name: 'builder', status: 'fail', details: `the builder exited with code ${built.exitCode}`, output: builderOutput, exitCode: built.exitCode });
  else gates.push({ name: 'builder', status: 'pass', details: 'the builder exited cleanly' });
  failed = failed || gates[gates.length - 1].status === 'fail';

  // 6.3 DB (stub until SPEC-003).
  if (failed) gates.push(skipped('db', 'skipped after an earlier failure'));
  else {
    const kept = gates.length;
    gates.push(await runGate(dbGate, ctx));
    if (pausedNow()) return pausedAfter(kept);
  }
  failed = failed || gates[gates.length - 1].status === 'fail';

  // 6.4 Test and typecheck, then 6.5 their side effects, which always run once verify started.
  if (failed) {
    gates.push(skipped('test', 'skipped after an earlier failure'), skipped('verify-side-effects', 'verify did not run'));
  } else {
    const t = await runTestGate({ repo, commands: verify, timeoutMs: config.verify.timeout_ms, signal: pause.signal });
    const { aborted, ...testResult } = t;
    gates.push(testResult);
    paused = aborted;
    if (!aborted) failed = testResult.status === 'fail';
    const effects = await runSideEffectsGate({ repo, store, config, spec, goalPath, snapshot, postScopeTree });
    gates.push(effects.result);
    violations.push(...effects.violations);
    if (effects.breaker) return breaker(effects.breakerReasons);
    if (paused || pausedNow()) return pausedAfter(gates.length);
    failed = failed || effects.result.status === 'fail';
  }

  // 6.6 Custom gates, with their side effects checked again.
  if (config.gates.length) {
    if (failed) {
      for (const g of config.gates) gates.push(skipped(g.name, 'skipped after an earlier failure'));
    } else {
      const kept = gates.length;
      const custom = await runCustomGates(config.gates, ctx);
      gates.push(...custom);
      failed = custom.some((g) => g.status === 'fail');
      const effects = await runSideEffectsGate({ repo, store, config, spec, goalPath, snapshot, postScopeTree });
      violations.push(...effects.violations);
      if (effects.result.status === 'fail') {
        // One entry per gate: a failure after the custom gates replaces the
        // earlier pass, also in the receipt of a breaker.
        const at = gates.findIndex((g) => g.name === 'verify-side-effects');
        gates[at] = { ...effects.result, details: `after the custom gates: ${effects.result.details}` };
        failed = true;
      }
      if (effects.breaker) return breaker(effects.breakerReasons);
      if (pausedNow()) return pausedAfter(kept);
    }
  }

  // 6.7 Auditor, only on a tree that passed every integrity check.
  if (failed) gates.push(skipped('auditor', 'skipped after an earlier failure'));
  else {
    const kept = gates.length;
    gates.push(await runGate(auditorGate, ctx));
    if (pausedNow()) return pausedAfter(kept);
  }
  failed = failed || gates[gates.length - 1].status === 'fail';

  if (!failed) {
    // The closure owns the checkpoint and the receipt of a passing iteration.
    const receipt = receiptFor('pass', null);
    await callHook('afterGates', ctx, receipt);
    return resultOf(receipt);
  }
  return checkpointAndPersist('fail');
}
