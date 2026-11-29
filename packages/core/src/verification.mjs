// Human verification (design §5.7): only a person gives a verdict. The
// harness checks who may give it, commits the status change as a human
// commit, and opens a new round on a fail. The `verifying` entry in the
// state makes every step recoverable after a crash.
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildVerdictMessage } from './commit-message.mjs';
import { rewriteStatusLine } from './spec-parser.mjs';
import { writeFileAtomic } from './fs-atomic.mjs';
import { git, headSha, currentBranch, isClean, isAncestor, authorIdent, commitTrailers, inProgressProblem } from './git.mjs';
import { loadSpecIndex, loadGoal, topoOrder, dependentsOf, goalStatusFromSpecs, transitiveDeps } from './spec-index.mjs';
import { newSpecState } from './state-store.mjs';
import { signArgs } from './closure.mjs';

/** @typedef {import('./types.mjs').State} State */
/** @typedef {import('./types.mjs').ResolvedConfig} ResolvedConfig */
/** @typedef {import('./types.mjs').IndexedSpec} IndexedSpec */
/** @typedef {import('./types.mjs').Goal} Goal */
/** @typedef {import('./types.mjs').SpecState} SpecState */
/** @typedef {import('./types.mjs').ReopenEntry} ReopenEntry */
/** @typedef {import('./types.mjs').Verifying} Verifying */
/** @typedef {import('./types.mjs').VerificationReceipt} VerificationReceipt */
/** @typedef {import('./state-store.mjs').Store} Store */
/** @typedef {Map<string, IndexedSpec>} SpecIndex */

/** A refusal the person can act on: `nyitl verify` exits 1 with its message. */
export class VerifyRefusal extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'VerifyRefusal';
    /** @type {1} */
    this.exitCode = 1;
  }
}

const INTERRUPTED = ['running', 'paused', 'breaker', 'failed'];

/**
 * The preconditions of `verify`, checked after the shared startup and before
 * any write of its own. Throws VerifyRefusal with what to do about it.
 * @param {{repo: string, store: Store, state: State|null, isTTY: boolean}} args
 * @returns {Promise<{by: string}>}
 */
export async function checkVerifyPreconditions({ repo, store, state, isTTY }) {
  if (!isTTY) throw new VerifyRefusal('human verification needs a human at the terminal');
  const lock = await store.readLock();
  if (!lock || lock.pid !== process.pid) throw new VerifyRefusal('nyitl verify must hold the run lock: is another nyitl process running here?');
  if (!state) throw new VerifyRefusal('nothing to verify: no goal has run here yet; start one with nyitl run');
  if ((await currentBranch(repo)) !== state.branch) throw new VerifyRefusal(`the goal ${state.goalId} runs on ${state.branch}: switch to it first`);
  if (INTERRUPTED.includes(state.status)) throw new VerifyRefusal(`the goal ${state.goalId} is ${state.status}: finish the run with nyitl resume first`);
  const by = await authorIdent(repo);
  if (!by) throw new VerifyRefusal('git has no author identity: set user.name and user.email (the verdict records it as Nyitl-Verified-By)');
  // Before the clean tree: an unfinished merge is dirty too, and the verdict commit would conclude it.
  const busy = await inProgressProblem(repo);
  if (busy) throw new VerifyRefusal(busy);
  if (!(await isClean(repo))) throw new VerifyRefusal('the working tree must be clean, since a verdict applies to committed work: commit or stash your changes first');
  return { by };
}

/**
 * Built goal specs whose dependencies are all done, in topological order;
 * the other built ones wait, with the dependencies that hold them back.
 * @param {SpecIndex} index
 * @param {Goal} goal
 * @returns {{eligible: string[], waiting: {id: string, blockedBy: string[]}[]}}
 */
export function verificationCandidates(index, goal) {
  /** @type {string[]} */
  const eligible = [];
  /** @type {{id: string, blockedBy: string[]}[]} */
  const waiting = [];
  for (const id of topoOrder(index, goal.specs)) {
    const spec = index.get(id);
    if (spec?.parsed.frontmatter.status !== 'built') continue;
    const blockedBy = notDone(index, id);
    if (blockedBy.length) waiting.push({ id, blockedBy });
    else eligible.push(id);
  }
  return { eligible, waiting };
}

/**
 * The dependencies of `id`, direct or transitive, that are not done yet.
 * @param {SpecIndex} index
 * @param {string} id
 * @returns {string[]}
 */
const notDone = (index, id) => [...transitiveDeps(index, id)].filter((d) => index.get(d)?.parsed.frontmatter.status !== 'done').sort();

/**
 * Why `specId` cannot be verified now, or null.
 * @param {SpecIndex} index
 * @param {Goal} goal
 * @param {string} specId
 * @returns {string|null}
 */
export function verificationProblem(index, goal, specId) {
  const spec = index.get(specId);
  if (!goal.specs.includes(specId) || !spec) return `${specId} is not in the goal ${goal.id}`;
  const status = spec.parsed.frontmatter.status;
  if (status !== 'built') return `${specId} is ${status}, not built: only built specs can be verified`;
  const waiting = notDone(index, specId);
  if (waiting.length) {
    return `${specId} waits for ${waiting.map((d) => `${d} (${index.get(d)?.parsed.frontmatter.status ?? 'unknown'})`).join(', ')} to be done`;
  }
  return null;
}

/**
 * A fail opens a new round: counters measured from here, base and closure
 * forgotten, stall reset, the note queued for the next prompt.
 * @param {SpecState} sp
 * @param {ReopenEntry} entry
 */
function reopen(sp, entry) {
  sp.status = 'ready';
  sp.round += 1;
  sp.roundStart = { iterations: sp.iterations, tokens: sp.tokens, costUsd: sp.costUsd };
  sp.baseSha = null;
  sp.builtCommit = null;
  sp.roundNullUsage = { tokens: 0, costUsd: 0 };
  sp.roundPartialUsage = { tokens: 0, costUsd: 0 };
  sp.stallCount = 0;
  sp.lastFailureSignature = null;
  sp.reopenFeedback = [...sp.reopenFeedback, entry];
}

/**
 * Steps 4-6, from the persisted `verifying` entry: the receipt, one state
 * write, then onSpecVerified. A replay after a crash changes nothing twice:
 * the receipt name is fixed and the state write is what clears the entry.
 * @param {{repo: string, store: Store, config: ResolvedConfig, state: State, goal: Goal, commit: string}} args
 * @returns {Promise<VerificationReceipt>}
 */
async function finishVerdict({ repo, store, config, state, goal, commit }) {
  const v = /** @type {Verifying} */ (state.verifying);
  /** @type {VerificationReceipt} */
  const receipt = { spec: v.spec, kind: 'human-verification', round: v.round, verdict: v.verdict, note: v.note, by: v.by, at: new Date().toISOString(), commit, reopened: v.reopened, warnings: [] };
  await store.writeVerificationReceipt(receipt);

  // The committed statuses.
  const index = await loadSpecIndex(repo, config.paths.specs);
  if (v.verdict === 'pass') {
    (state.specs[v.spec] ??= newSpecState()).status = 'done';
  } else {
    const entry = { spec: v.spec, round: v.round, note: v.note };
    for (const id of [v.spec, ...v.reopened]) reopen((state.specs[id] ??= newSpecState()), entry);
    // Diamonds: a dependent reopened by an earlier verdict hears about this one
    // too, without a second bump. The specs this verdict reopened are now ready
    // on disk as well, so they are excluded by name.
    for (const id of dependentsOf(index, goal, v.spec)) {
      const sp = state.specs[id];
      if (id === v.spec || v.reopened.includes(id) || !sp || sp.round < 2 || index.get(id)?.parsed.frontmatter.status !== 'ready') continue;
      sp.reopenFeedback = [...sp.reopenFeedback, entry];
    }
  }
  state.verifying = null;
  state.status = goalStatusFromSpecs(index, goal);
  await store.writeState(state);

  if (config.hooks.onSpecVerified) {
    try {
      await config.hooks.onSpecVerified({ spec: v.spec, state }, receipt);
    } catch (e) {
      receipt.warnings.push(`hook onSpecVerified failed: ${e instanceof Error ? e.message : String(e)}`);
      await store.writeVerificationReceipt(receipt);
    }
  }
  return receipt;
}

/**
 * Records a verdict on a built spec (design §5.7 steps 1-6). The caller's
 * `state` is updated in place and written through `store`. A commit that
 * fails (a hook rejects it, signing fails) restores `preVerifyHead` and
 * records nothing.
 * @param {{repo: string, store: Store, config: ResolvedConfig, state: State, index: SpecIndex, goal: Goal, specId: string,
 *   verdict: 'pass'|'fail', note: string, by: string}} args
 * @returns {Promise<{commit: string, reopened: string[]}>}
 */
export async function recordVerdict({ repo, store, config, state, index, goal, specId, verdict, note, by }) {
  if (verdict !== 'pass' && verdict !== 'fail') throw new VerifyRefusal(`a verdict is pass or fail, not ${JSON.stringify(verdict)}`);
  if (verdict === 'fail' && !note.trim()) throw new VerifyRefusal('a fail needs a note: say what you saw, so the next round can fix it');
  const problem = verificationProblem(index, goal, specId);
  if (problem) throw new VerifyRefusal(problem);
  // Checked again now, not only when the session started: the human may have
  // spent minutes checking, and a failed commit rolls the tree back.
  const retry = note.trim() ? `\nYour note, to retry without retyping it:\n${note}` : '';
  if (state.verifying) throw new VerifyRefusal(`a verdict on ${state.verifying.spec} is still pending: run nyitl verify again to reconcile it first${retry}`);
  if ((await currentBranch(repo)) !== state.branch) throw new VerifyRefusal(`the goal ${state.goalId} runs on ${state.branch}: switch back to it before recording a verdict${retry}`);
  const busy = await inProgressProblem(repo);
  if (busy) throw new VerifyRefusal(`${busy}${retry}`);
  if (!(await isClean(repo))) throw new VerifyRefusal(`the working tree changed while you were checking: commit or stash those changes, then record the verdict again${retry}`);
  const spec = /** @type {IndexedSpec} */ (index.get(specId));
  const round = state.specs[specId]?.round ?? 1;
  const reopened = verdict === 'fail' ? dependentsOf(index, goal, specId).filter((id) => index.get(id)?.parsed.frontmatter.status === 'built') : [];
  const preVerifyHead = /** @type {string} */ (await headSha(repo));
  // Every rewritten text and the message are prepared before anything is
  // written: a spec that no longer reads `built` stops here, untouched.
  const touched = [spec, ...reopened.map((id) => /** @type {IndexedSpec} */ (index.get(id)))];
  /** @type {[string, string][]} */
  const rewritten = [];
  for (const sp of touched) {
    const file = join(repo, sp.path);
    rewritten.push([file, rewriteStatusLine(await readFile(file, 'utf8'), 'built', verdict === 'pass' ? 'done' : 'ready')]);
  }
  const message = buildVerdictMessage({ frontmatter: spec.parsed.frontmatter, configTrailers: config.commit.trailers, specId, round, verdict, note, by, reopened });

  // 1. The entry comes first: every later step is replayed or rolled back from it.
  state.verifying = { spec: specId, round, verdict, note, by, reopened, preVerifyHead, files: touched.map((sp) => sp.path) };
  await store.writeState(state);

  await mkdir(store.paths.tmp, { recursive: true });
  const msgFile = join(store.paths.tmp, `verdict-msg-${randomBytes(6).toString('hex')}`);
  try {
    // 2. Only status lines change.
    for (const [file, text] of rewritten) await writeFileAtomic(file, text);
    // 3. A human commit: the project's hooks run as git runs them.
    await git(repo, ['add', '--', ...touched.map((sp) => sp.path)]);
    await writeFile(msgFile, message);
    const commit = await git(repo, ['commit', '-q', '--cleanup=verbatim', '-F', msgFile, ...signArgs(config)], { allowFail: true });
    if (commit.code !== 0) {
      // The tree was checked clean just before step 1: nothing of the human's is lost.
      await git(repo, ['reset', '-q', '--hard', preVerifyHead]);
      await git(repo, ['clean', '-q', '-fd']);
      state.verifying = null;
      await store.writeState(state);
      throw new VerifyRefusal(`the verdict commit failed, so nothing was recorded:\n${`${commit.stdout}${commit.stderr}`.trim()}${retry}`);
    }
  } catch (e) {
    // Anything else that breaks before the commit rolls back the same way.
    if (state.verifying) {
      await git(repo, ['reset', '-q', '--hard', preVerifyHead]);
      await git(repo, ['clean', '-q', '-fd']);
      state.verifying = null;
      await store.writeState(state);
    }
    throw e;
  } finally {
    await rm(msgFile, { force: true });
  }
  const sha = /** @type {string} */ (await headSha(repo));
  await finishVerdict({ repo, store, config, state, goal, commit: sha });
  return { commit: sha, reopened };
}

/**
 * Reconciles a verdict that crashed while being recorded. HEAD is compared
 * with `preVerifyHead` before any spec is read: before the commit the spec
 * files may be half-written, so the rollback never parses them. Nothing is
 * reset unless the state is exactly one of the two the crash can leave:
 * - on another branch: refused, so that branch is never touched;
 * - HEAD at `preVerifyHead` (before the commit): the spec files the verdict
 *   rewrites (`files`; the whole specs folder for an older entry) are restored
 *   from it, staged and on disk, and nothing else, so the human's other work,
 *   tracked or untracked, survives;
 * - the verdict commit right after `preVerifyHead` on HEAD's first-parent
 *   line (even with commits on top): replay steps 4-6 from it;
 * - anything else: refused, with what to do.
 * @param {{repo: string, store: Store, config: ResolvedConfig, state: State}} args
 * @returns {Promise<'none'|'replayed'|'rolledBack'>}
 */
export async function reconcileVerifying({ repo, store, config, state }) {
  const v = state.verifying;
  if (!v) return 'none';
  const branch = await currentBranch(repo);
  if (branch !== state.branch) {
    throw new VerifyRefusal(`a verdict on ${v.spec} was interrupted on ${state.branch}: switch back to ${state.branch} (now ${branch ? `on ${branch}` : 'detached'}) so nyitl can finish or undo it`);
  }
  const head = await headSha(repo);
  if (head === v.preVerifyHead) {
    await git(repo, ['restore', '--source', v.preVerifyHead, '--staged', '--worktree', '--', ...(v.files?.length ? v.files : [config.paths.specs])]);
    state.verifying = null;
    await store.writeState(state);
    return 'rolledBack';
  }
  if (head && (await isAncestor(repo, v.preVerifyHead, head).catch(() => false))) {
    const line = (await git(repo, ['rev-list', '--first-parent', '--reverse', `${v.preVerifyHead}..${head}`])).stdout.split('\n').filter(Boolean);
    const first = line[0];
    const parent = first ? (await git(repo, ['rev-list', '--parents', '-n', '1', first])).stdout.trim().split(' ')[1] : '';
    const t = first && parent === v.preVerifyHead ? await commitTrailers(repo, first) : {};
    if (first && t['Nyitl-Spec']?.includes(v.spec) && t['Nyitl-Round']?.includes(String(v.round)) && t['Nyitl-Verification']?.includes(v.verdict)) {
      const goal = await loadGoal(repo, state.runOptions.goalPath);
      await finishVerdict({ repo, store, config, state, goal, commit: first });
      return 'replayed';
    }
  }
  throw new VerifyRefusal(`HEAD moved while a verdict on ${v.spec} was pending, and it is not the verdict commit on top of ${v.preVerifyHead.slice(0, 12)}: inspect the history; to drop the pending verdict, reset ${state.branch} to ${v.preVerifyHead} yourself and run the command again`);
}

/**
 * The closure commit of `specId` in `round`, for when `builtCommit` is not
 * in the state: the newest commit carrying `Nyitl-Spec`, `Nyitl-Round` and
 * `Nyitl-Iterations` (verdict and checkpoint commits lack the last one).
 * @param {string} repo
 * @param {string} specId
 * @param {number} round
 * @returns {Promise<string|null>}
 */
export async function findBuiltCommit(repo, specId, round) {
  const r = await git(repo, ['log', '--format=%H', '--fixed-strings', `--grep=Nyitl-Spec: ${specId}`, 'HEAD'], { allowFail: true });
  if (r.code !== 0) return null;
  for (const sha of r.stdout.split('\n').filter(Boolean)) {
    const t = await commitTrailers(repo, sha);
    if (t['Nyitl-Spec']?.includes(specId) && t['Nyitl-Round']?.includes(String(round)) && t['Nyitl-Iterations']) return sha;
  }
  return null;
}
