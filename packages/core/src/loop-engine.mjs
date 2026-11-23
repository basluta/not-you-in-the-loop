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
const GATE_ORDER = ['scope', 'builder', 'db', 'test', 'verify-side-effects', 'auditor'];

/**
 * @typedef {object} IterationResult
 * @property {'pass'|'fail'|'paused'|'breaker'} verdict
 * @property {Receipt} receipt
 * @property {'tamper'} [breakerReason]
 * @property {string} postScopeTree
 * @property {string} preIterTree
 * @property {{tokens: number|null, costUsd: number|null}} usage
 */

/** @param {string} text */
function tail(text) {
  const buf = Buffer.from(text, 'utf8');
  return buf.length <= RECEIPT_TAIL_BYTES ? text : buf.subarray(buf.length - RECEIPT_TAIL_BYTES).toString('utf8');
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
  if (failed[0].name === 'test' && failed.some((g) => g.name === 'verify-side-effects')) return 'verify-side-effects';
  return failed[0].name;
}

/**
 * Builder plus gate usage. A figure is null only when nothing reported it.
 * @param {Usage} builder
 * @param {GateResult[]} gates
 * @returns {{tokens: number|null, costUsd: number|null}}
 */
function iterationUsage(builder, gates) {
  const all = [builder, ...gates.map((g) => g.usage).filter((u) => u !== undefined)];
  const tokens = all.map((u) => totalTokens(/** @type {Usage} */ (u))).filter((v) => v !== null);
  const costs = all.map((u) => /** @type {Usage} */ (u).costUsd).filter((v) => v !== null);
  return {
    tokens: tokens.length ? tokens.reduce((a, b) => /** @type {number} */ (a) + /** @type {number} */ (b), 0) : null,
    costUsd: costs.length ? costs.reduce((a, b) => /** @type {number} */ (a) + /** @type {number} */ (b), 0) : null,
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
  /** @param {string} why */
  const fillSkipped = (why) => {
    for (const name of GATE_ORDER) if (!gates.some((g) => g.name === name)) gates.push(skipped(name, why));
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
  /** @param {string[]} reasons */
  const breaker = async (reasons) => {
    fillSkipped(`skipped: tamper breaker (${reasons.join(', ')})`);
    warnings.push(`tamper breaker: ${reasons.join(', ')}`);
    const receipt = receiptFor('breaker', null);
    await callHook('afterGates', ctx, receipt);
    await pause.critical(async () => {
      await store.writeReceipt(receipt);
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
    return pause.critical(async () => {
      const sha = await checkpointCommit(repo, {
        message: `chore(nyitl): checkpoint ${spec.id} iter ${iteration} ${label}`,
        trailers: { 'Nyitl-Spec': spec.id, 'Nyitl-Iteration': String(iteration), 'Nyitl-Checkpoint': 'agent' },
      });
      await updateRef(repo, `refs/nyitl/checkpoints/${spec.id}/iter-${iteration}`, sha ?? /** @type {string} */ (await headSha(repo)));
      const receipt = receiptFor(verdict, sha);
      await callHook('afterGates', ctx, receipt);
      await store.writeReceipt(receipt);
      await store.clearActiveIteration();
      return resultOf(receipt);
    });
  };

  // 4. Tamper detection; a breaker stops before any gate.
  const tamper = await checkTamper({ repo, store, config, snapshot });
  if (tamper.breaker) return breaker(tamper.reasons);

  // 5. The iteration diff, with a temporary index.
  const worktree = await tempIndexDiff(repo, store.paths.tmp);
  diff = { files: worktree.files, insertions: worktree.insertions, deletions: worktree.deletions, treeHash: worktree.treeHash };
  for (const p of worktree.removedSpecial) warnings.push(`removed ${p}: git cannot record FIFOs, sockets or devices`);
  ctx.changedFiles = diff.files;

  // 6.1 Scope: always runs, even after a crash or a pause.
  const scope = await runScopeGate({ repo, store, spec, config, goalPath, changedFiles: diff.files, extraViolations: tamper.violations });
  gates.push(scope.result);
  violations.push(...scope.violations);
  postScopeTree = scope.postScopeTree;
  let failed = scope.result.status === 'fail';

  if (paused) {
    fillSkipped('skipped: paused');
    return checkpointAndPersist('paused');
  }

  // 6.2 Builder.
  if (failed) gates.push(skipped('builder', 'skipped after an earlier failure'));
  else if (built.timedOut) gates.push({ name: 'builder', status: 'fail', details: `the builder timed out after ${budget.iteration_timeout_ms} ms`, output: built.stderrTail || built.stdoutTail, exitCode: null });
  else if (built.exitCode !== 0) gates.push({ name: 'builder', status: 'fail', details: `the builder exited with code ${built.exitCode}`, output: built.stderrTail || built.stdoutTail, exitCode: built.exitCode });
  else gates.push({ name: 'builder', status: 'pass', details: 'the builder exited cleanly' });
  failed = failed || gates[gates.length - 1].status === 'fail';

  // 6.3 DB (stub until SPEC-003).
  if (failed) gates.push(skipped('db', 'skipped after an earlier failure'));
  else gates.push(await runGate(dbGate, ctx));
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
    if (paused) {
      fillSkipped('skipped: paused');
      return checkpointAndPersist('paused');
    }
    failed = failed || effects.result.status === 'fail';
  }

  // 6.6 Custom gates, with their side effects checked again.
  if (config.gates.length) {
    if (failed) {
      for (const g of config.gates) gates.push(skipped(g.name, 'skipped after an earlier failure'));
    } else {
      const custom = await runCustomGates(config.gates, ctx);
      gates.push(...custom);
      failed = custom.some((g) => g.status === 'fail');
      const effects = await runSideEffectsGate({ repo, store, config, spec, goalPath, snapshot, postScopeTree });
      gates.push(effects.result);
      violations.push(...effects.violations);
      if (effects.breaker) return breaker(effects.breakerReasons);
      failed = failed || effects.result.status === 'fail';
    }
  }

  // 6.7 Auditor, only on a tree that passed every integrity check.
  if (failed) gates.push(skipped('auditor', 'skipped after an earlier failure'));
  else gates.push(await runGate(auditorGate, ctx));
  failed = failed || gates[gates.length - 1].status === 'fail';
  fillSkipped('skipped after an earlier failure');

  if (!failed) {
    // The closure owns the checkpoint and the receipt of a passing iteration.
    const receipt = receiptFor('pass', null);
    await callHook('afterGates', ctx, receipt);
    return resultOf(receipt);
  }
  return checkpointAndPersist('fail');
}
