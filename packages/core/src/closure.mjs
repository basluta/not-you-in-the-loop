// Spec closure (design §5.6): one squashed commit per spec, with every
// project hook run explicitly, `status: built`, and crash-safe recovery
// through the `closing` marker.
import { readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildClosureMessage } from './commit-message.mjs';
import { rewriteStatusLine } from './spec-parser.mjs';
import { writeFileAtomic, readJsonOrNull } from './fs-atomic.mjs';
import { failureSignature } from './signature.mjs';
import { git, headSha, isClean, checkpointCommit, updateRef, commitTrailers, commitsBetween, hookRun } from './git.mjs';
import { newSpecState } from './state-store.mjs';
import { tail } from './loop-engine.mjs';

/** @typedef {import('./types.mjs').ResolvedConfig} ResolvedConfig */
/** @typedef {import('./types.mjs').State} State */
/** @typedef {import('./types.mjs').IndexedSpec} IndexedSpec */
/** @typedef {import('./types.mjs').Receipt} Receipt */
/** @typedef {import('./types.mjs').GateResult} GateResult */
/** @typedef {import('./state-store.mjs').Store} Store */


/**
 * Commit flags for `commit.sign`: 'auto' follows the user's git config.
 * @param {Pick<ResolvedConfig, 'commit'>} config
 * @returns {string[]}
 */
export function signArgs(config) {
  if (config.commit.sign === true) return ['-S'];
  if (config.commit.sign === false) return ['--no-gpg-sign'];
  return [];
}

/**
 * Runs the project's commit-msg hook on a message, before any iteration. The
 * file lives in the OS temp dir, so a dry run never creates `.nyitl/`.
 * @param {{repo: string, message: string}} args
 * @returns {Promise<{ok: boolean, output: string}>}
 */
export async function preflightCommitMsg({ repo, message }) {
  const file = join(tmpdir(), `nyitl-commit-msg-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    await writeFile(file, message);
    const r = await hookRun(repo, 'commit-msg', [file]);
    return { ok: r.code === 0, output: r.output };
  } finally {
    await rm(file, { force: true });
  }
}

/**
 * The newest commit in `baseSha..HEAD` that is not a nyitl checkpoint (a
 * commit made by hand), or `baseSha`. Squashing stops there, so human
 * commits are never rewritten.
 * @param {string} repo
 * @param {string} baseSha
 */
export async function squashBase(repo, baseSha) {
  for (const sha of await commitsBetween(repo, baseSha, 'HEAD')) {
    const trailers = await commitTrailers(repo, sha);
    if (!trailers['Nyitl-Checkpoint']) return sha;
  }
  return baseSha;
}

/**
 * The closure message with the current round's figures.
 * @param {{config: ResolvedConfig, spec: IndexedSpec, specState: import('./types.mjs').SpecState}} args
 */
export function closureMessageFor({ config, spec, specState }) {
  return buildClosureMessage({
    frontmatter: spec.parsed.frontmatter,
    configTrailers: config.commit.trailers,
    round: specState.round,
    iterations: specState.iterations - specState.roundStart.iterations,
    tokens: specState.tokens - specState.roundStart.tokens,
    costUsd: specState.costUsd - specState.roundStart.costUsd,
    nullUsage: specState.roundNullUsage,
    partialUsage: specState.roundPartialUsage ?? { tokens: 0, costUsd: 0 },
  });
}

/**
 * Back to `preCloseHead`, with a clean tree; ignored files (`.nyitl/`,
 * `node_modules/`) survive.
 * @param {string} repo
 * @param {string} preCloseHead
 */
async function rollBack(repo, preCloseHead) {
  await git(repo, ['reset', '-q', '--hard', preCloseHead]);
  await git(repo, ['clean', '-q', '-fd']);
}

/**
 * Runs pre-commit and checks that it left everything as it found it: exit 0,
 * the same staged tree (a hook that edits and `git add`s is caught), no
 * unstaged edits and no new untracked files.
 * @param {string} repo
 * @returns {Promise<{ok: boolean, why: string, output: string}>}
 */
async function cleanPreCommit(repo) {
  const before = (await git(repo, ['write-tree'])).stdout.trim();
  const pre = await hookRun(repo, 'pre-commit');
  if (pre.code !== 0) return { ok: false, why: 'pre-commit failed', output: pre.output };
  const after = (await git(repo, ['write-tree'])).stdout.trim();
  const unstaged = await git(repo, ['diff', '--quiet'], { allowFail: true });
  const untracked = await git(repo, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (after !== before || unstaged.code !== 0 || untracked.stdout !== '') {
    const why = 'pre-commit changed files or left untracked files';
    return { ok: false, why, output: `${pre.output}${pre.output && !pre.output.endsWith('\n') ? '\n' : ''}${why}` };
  }
  return { ok: true, why: '', output: pre.output };
}

/**
 * Calls `onSpecBuilt`, recording an exception as a receipt warning.
 * @param {ResolvedConfig} config
 * @param {object} ctx
 * @param {Receipt} receipt
 * @returns {Promise<boolean>} true when the hook threw
 */
async function callOnSpecBuilt(config, ctx, receipt) {
  if (!config.hooks.onSpecBuilt) return false;
  try {
    await config.hooks.onSpecBuilt(ctx, receipt);
    return false;
  } catch (e) {
    receipt.warnings.push(`hook onSpecBuilt failed: ${e instanceof Error ? e.message : String(e)}`);
    return true;
  }
}

/**
 * Step 7: the receipt, then one state write that marks the spec built, then
 * `onSpecBuilt` (an exception goes into the receipt, which is rewritten).
 * @param {{store: Store, config: ResolvedConfig, state: State, specId: string, receipt: Receipt, finalCommit: string}} args
 */
async function finishClosure({ store, config, state, specId, receipt, finalCommit }) {
  receipt.checkpoint = finalCommit;
  receipt.verdict = 'pass';
  await store.writeReceipt(receipt);
  const specState = state.specs[specId] ?? newSpecState();
  state.specs[specId] = { ...specState, status: 'built', builtCommit: finalCommit, reopenFeedback: [] };
  state.closing = null;
  state.currentSpec = null;
  await store.writeState(state);
  if (await callOnSpecBuilt(config, { spec: specId, state }, receipt)) await store.writeReceipt(receipt);
}

/**
 * Closes a spec whose iteration passed every gate (design §5.6 steps 1-7).
 * The caller's `state` is updated in place and written through `store`.
 * - `built`: one squashed, hook-checked commit with `status: built`;
 * - `retry`: a pre-commit failure the agent can fix; the receipt is now `fail [commit]`;
 * - `fatal`: a failure the agent cannot fix (spec-only pre-commit, commit-msg, commit, signing).
 * @param {{repo: string, store: Store, config: ResolvedConfig, state: State, spec: IndexedSpec, iteration: number, receipt: Receipt}} args
 * @returns {Promise<{outcome: 'built'|'retry'|'fatal', receipt: Receipt, output: string}>}
 */
export async function closeSpec({ repo, store, config, state, spec, iteration, receipt }) {
  const specState = state.specs[spec.id] ?? newSpecState();
  const baseSha = specState.baseSha ?? /** @type {string} */ (await headSha(repo));

  // 1. Pre-close checkpoint, then `closing` drives recovery.
  if (!(await isClean(repo))) {
    await checkpointCommit(repo, {
      message: `chore(nyitl): checkpoint ${spec.id} iter ${iteration} pre-close`,
      trailers: { 'Nyitl-Spec': spec.id, 'Nyitl-Iteration': String(iteration), 'Nyitl-Checkpoint': 'agent' },
    });
  }
  const preCloseHead = /** @type {string} */ (await headSha(repo));
  await updateRef(repo, `refs/nyitl/checkpoints/${spec.id}/iter-${iteration}`, preCloseHead);
  state.closing = { spec: spec.id, preCloseHead, iteration };
  await store.writeState(state);
  await store.clearActiveIteration();
  /** @type {Receipt} */
  const passing = { ...receipt, verdict: 'pass', checkpoint: preCloseHead, warnings: [...receipt.warnings] };
  await store.writeReceipt(passing);

  await mkdir(store.paths.tmp, { recursive: true });
  const msgFile = join(store.paths.tmp, `closure-msg-${randomBytes(6).toString('hex')}`);
  /**
   * Rolls back, clears `closing` and rewrites the receipt as `fail [commit]`.
   * @param {'retry'|'fatal'} outcome
   * @param {string} details
   * @param {string} output
   */
  const failWith = async (outcome, details, output) => {
    await rollBack(repo, preCloseHead);
    /** @type {GateResult[]} */
    const gates = [...passing.gates.map((g) => ({ name: g.name, status: g.status, details: g.details, output: g.outputTail })), { name: 'commit', status: 'fail', details, output }];
    /** @type {Receipt} */
    const failed = {
      ...passing,
      verdict: 'fail',
      checkpoint: preCloseHead,
      gates: [...passing.gates, { name: 'commit', status: 'fail', details, outputTail: tail(output), usage: null }],
      failureSignature: failureSignature(gates, passing.violations),
    };
    // The receipt first, then `closing` goes: a crash in between still finds the marker.
    await store.writeReceipt(failed);
    state.closing = null;
    await store.writeState(state);
    return { outcome, receipt: failed, output };
  };

  let committed = false;
  try {
    // 2. Squash from the newest commit made by hand (or the base).
    const base = await squashBase(repo, baseSha);
    await git(repo, ['reset', '-q', '--soft', base]);

    // 3. Only the status line changes in the spec.
    const specFile = join(repo, spec.path);
    const text = await readFile(specFile, 'utf8');
    await writeFileAtomic(specFile, rewriteStatusLine(text, 'ready', 'built'));
    await git(repo, ['add', '--', spec.path]);

    // 4. The project's hooks, explicitly.
    const pre = await cleanPreCommit(repo);
    if (!pre.ok) {
      // Deterministic check, on the squash base without the agent's work:
      // does pre-commit reject the spec alone? The spec as it reads now, with
      // any fix the human made during a pause (the agent cannot touch specs).
      await rollBack(repo, base);
      await writeFileAtomic(specFile, rewriteStatusLine(text, 'ready', 'built'));
      await git(repo, ['add', '--', spec.path]);
      const specOnly = await cleanPreCommit(repo);
      if (!specOnly.ok) return await failWith('fatal', `pre-commit rejects ${spec.path} itself (${specOnly.why}): the agent cannot fix this`, specOnly.output);
      return await failWith('retry', pre.why, pre.output);
    }
    await writeFile(msgFile, closureMessageFor({ config, spec, specState: state.specs[spec.id] ?? specState }));
    const msg = await hookRun(repo, 'commit-msg', [msgFile]);
    if (msg.code !== 0) return await failWith('fatal', 'commit-msg rejected the closure message', msg.output);
    // Hooks were run explicitly above; the empty hooks path keeps git from running
    // prepare-commit-msg (which could edit the checked message) and post-commit twice.
    const commit = await git(repo, ['-c', 'core.hooksPath=/dev/null', 'commit', '--no-verify', '-q', '--cleanup=verbatim', '-F', msgFile, ...signArgs(config)], { allowFail: true });
    if (commit.code !== 0) return await failWith('fatal', 'git commit failed (signing?)', `${commit.stdout}${commit.stderr}`);
    committed = true;
    const finalCommit = /** @type {string} */ (await headSha(repo));

    // 6. post-commit is informational.
    const post = await hookRun(repo, 'post-commit');
    if (post.code !== 0) passing.warnings.push(`post-commit exited ${post.code}: ${tail(post.output).trim()}`);

    // 7. Receipt, state, onSpecBuilt.
    await finishClosure({ store, config, state, specId: spec.id, receipt: passing, finalCommit });
    return { outcome: 'built', receipt: passing, output: '' };
  } catch (e) {
    // An unexpected error before the commit must not strand the squash: go back
    // to the pre-close checkpoint, so nothing is lost and `run` can retry.
    if (!committed) {
      await rollBack(repo, preCloseHead);
      state.closing = null;
      await store.writeState(state);
    }
    throw e;
  } finally {
    await rm(msgFile, { force: true });
  }
}

/**
 * Recovers a crash during closure. After `git commit` (HEAD moved and carries
 * the closure trailers) it finishes step 7; before it, it rolls back to
 * `preCloseHead`. Any leftover `active-iteration.json` is removed.
 * @param {{repo: string, store: Store, config: ResolvedConfig, state: State}} args
 * @returns {Promise<'none'|'finished'|'rolledBack'>}
 */
export async function reconcileClosing({ repo, store, config, state }) {
  if (!state.closing) return 'none';
  await store.clearActiveIteration();
  const { spec, preCloseHead, iteration } = state.closing;
  const head = await headSha(repo);
  // A finished commit is new (never an ancestor of preCloseHead, unlike the
  // squash base) and carries this spec's closure trailers for the current round.
  const isNew = head !== null && head !== preCloseHead && (await git(repo, ['merge-base', '--is-ancestor', head, preCloseHead], { allowFail: true })).code !== 0;
  if (head && isNew) {
    const trailers = await commitTrailers(repo, head);
    const round = String(state.specs[spec]?.round ?? 1);
    if (trailers['Nyitl-Spec']?.includes(spec) && trailers['Nyitl-Iterations'] && trailers['Nyitl-Round']?.includes(round)) {
      /** @type {Receipt|null} */
      const saved = await readJsonOrNull(join(store.paths.receipts(spec), `${String(iteration).padStart(4, '0')}.json`));
      /** @type {Receipt} */
      const receipt = saved ?? {
        spec, round: state.specs[spec]?.round ?? 1, iteration, startedAt: '', endedAt: new Date().toISOString(),
        builder: { adapter: 'unknown', exitCode: null, timedOut: false, usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null } },
        diff: { files: [], insertions: 0, deletions: 0, treeHash: '' }, violations: [], gates: [], failureSignature: null,
        verdict: 'pass', checkpoint: null, warnings: ['the closure receipt was missing and was rebuilt after a crash'],
      };
      await finishClosure({ store, config, state, specId: spec, receipt, finalCommit: head });
      return 'finished';
    }
  }
  await rollBack(repo, preCloseHead);
  state.closing = null;
  await store.writeState(state);
  return 'rolledBack';
}
