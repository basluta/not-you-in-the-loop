// `nyitl verify [<spec-id>]` (design §5.7): the human verdict, interactive
// only. Each candidate is shown with its human verification section and the
// machine work behind it; a verdict is recorded only after a `y`.
import { createInterface } from 'node:readline/promises';
import {
  repoRootOf, createStore, loadConfig, sharedStartup, userError, loadSpecIndex, loadGoal, validateGraph, git, newSpecState,
  VerifyRefusal, checkVerifyPreconditions, verificationCandidates, verificationProblem, recordVerdict, findBuiltCommit, describeUsage,
} from '@nyitl/core';
import { report, logTo } from '../options.mjs';

/** @typedef {import('../options.mjs').Io} Io */
/** @typedef {import('@nyitl/core/types').State} State */
/** @typedef {import('@nyitl/core/types').IndexedSpec} IndexedSpec */
/** @typedef {ReturnType<typeof createStore>} Store */

/** The input ended before the session did. */
class EndOfInput extends Error {}

/**
 * Questions answered one line each; lines typed ahead wait for their question.
 * On a terminal readline edits the line. Ctrl-C ends the session through the
 * normal path (the lock is released); a verdict being recorded finishes first.
 * @param {Io} io
 */
function questions(io) {
  const rl = createInterface({ input: io.stdin, output: io.stdout, crlfDelay: Infinity });
  const lines = rl[Symbol.asyncIterator]();
  let closed = false;
  let interrupted = false;
  rl.on('close', () => {
    closed = true;
  });
  const stop = () => {
    interrupted = true;
    rl.close();
  };
  // On a terminal readline turns Ctrl-C into this event; otherwise the process gets it.
  rl.on('SIGINT', stop);
  process.on('SIGINT', stop);
  return {
    get interrupted() {
      return interrupted;
    },
    /**
     * @param {string} prompt
     * @returns {Promise<string>}
     */
    async ask(prompt) {
      if (interrupted) throw new EndOfInput();
      // Input that ended early still has its lines buffered: keep reading them.
      if (closed) io.stdout.write(prompt);
      else {
        rl.setPrompt(prompt);
        rl.prompt();
      }
      const next = await lines.next();
      if (next.done) throw new EndOfInput();
      return next.value;
    },
    close() {
      process.off('SIGINT', stop);
      rl.close();
    },
  };
}

/**
 * The design §5.7 view of one candidate.
 * @param {{repo: string, store: Store, state: State, spec: IndexedSpec}} args
 * @returns {Promise<string>}
 */
async function describeCandidate({ repo, store, state, spec }) {
  const sp = state.specs[spec.id] ?? newSpecState();
  const commit = sp.builtCommit ?? (await findBuiltCommit(repo, spec.id, sp.round));
  const subject = commit ? (await git(repo, ['log', '-1', '--format=%s', commit])).stdout.trim() : '';
  const receipt = await store.latestMachineReceipt(spec.id, sp.round);
  const iterations = sp.iterations - sp.roundStart.iterations;
  const usage = describeUsage({
    iterations, tokens: sp.tokens - sp.roundStart.tokens, costUsd: sp.costUsd - sp.roundStart.costUsd, nullUsage: sp.roundNullUsage, partialUsage: sp.roundPartialUsage,
  });
  return [
    '',
    `${spec.id}: ${spec.parsed.frontmatter.title}`,
    '',
    spec.parsed.humanVerification?.text ?? '(no human verification section)',
    '',
    `final commit: ${commit ? `${commit.slice(0, 12)} ${subject}` : 'not found'}`,
    `machine work: round ${sp.round}, ${iterations} iterations, ${usage.tokens}, ${usage.cost}`,
    `last receipt: ${receipt ? receipt.gates.map((g) => `${g.name} ${g.status}`).join(', ') : 'none'}`,
    '',
    '',
  ].join('\n');
}

/**
 * Asks until the human confirms a verdict, or skips.
 * @param {ReturnType<typeof questions>} q
 * @param {string} id
 * @returns {Promise<{verdict: 'pass'|'fail', note: string}|null>} null for skip
 */
async function askVerdict(q, id) {
  for (;;) {
    const answer = (await q.ask(`${id}: pass, fail or skip? `)).trim().toLowerCase();
    if (answer === 'skip') return null;
    if (answer !== 'pass' && answer !== 'fail') continue;
    let note = '';
    if (answer === 'fail') {
      while (!note.trim()) note = await q.ask('note (required): what did you see? ');
    } else {
      note = await q.ask('note (optional): ');
    }
    if (!note.trim()) note = '';
    const shown = note ? `${answer} ${id}, with the note: ${note}` : `${answer} ${id}, without a note`;
    if ((await q.ask(`${shown}. Record it? [y/N] `)).trim().toLowerCase() === 'y') return { verdict: answer, note };
  }
}

/**
 * An interactive verification session.
 * @param {{cwd: string, specId?: string, io: Io}} args
 * @returns {Promise<number>}
 */
export async function runVerifySession({ cwd, specId, io }) {
  /** @param {string} message */
  const refuse = (message) => {
    io.stderr.write(`${message}\n`);
    return 1;
  };
  // Checked before the shared startup: a refusal here writes nothing, not even the lock.
  if (!io.isTTY) return refuse('human verification needs a human at the terminal');
  const repo = await repoRootOf(cwd);
  if (!repo) return refuse('nyitl verify must be started inside a git repository');
  const store = createStore(repo);
  if (!(await store.readState())) return refuse('nothing to verify: no goal has run here yet; start one with nyitl run');

  /** @type {Awaited<ReturnType<typeof loadConfig>>} */
  let config;
  /** @type {Awaited<ReturnType<typeof sharedStartup>>} */
  let startup;
  try {
    config = await loadConfig(repo);
    startup = await sharedStartup({ repo, store, config, log: logTo(io) });
  } catch (e) {
    return report(io, userError(e));
  }
  const q = questions(io);
  try {
    const { by } = await checkVerifyPreconditions({ repo, store, state: startup.state, isTTY: io.isTTY });
    const state = /** @type {State} */ (startup.state);
    // The specs as committed now: eligibility changes after every verdict.
    const load = async () => {
      const index = await loadSpecIndex(repo, config.paths.specs);
      const goal = await loadGoal(repo, state.runOptions.goalPath);
      validateGraph(index, goal);
      return { index, goal };
    };
    let { index, goal } = await load();
    // An explicit argument is a target even when it is empty.
    const targeted = specId !== undefined;
    if (targeted) {
      const problem = verificationProblem(index, goal, specId);
      if (problem) throw new VerifyRefusal(problem);
    }
    /** Specs recorded or skipped in this session. @type {Set<string>} */
    const settled = new Set();
    for (;;) {
      // A Ctrl-C during the last verdict let it finish: stop before showing another candidate.
      if (q.interrupted) throw new EndOfInput();
      const { eligible, waiting } = verificationCandidates(index, goal);
      const next = eligible.find((id) => !settled.has(id) && (!targeted || id === specId));
      if (!next) {
        if (!targeted && settled.size === 0) io.stdout.write(eligible.length || waiting.length ? 'no spec can be verified yet\n' : 'nothing awaits verification\n');
        if (!targeted) for (const w of waiting) io.stdout.write(`waiting: ${w.id} needs ${w.blockedBy.join(', ')} to be done first\n`);
        return 0;
      }
      io.stdout.write(await describeCandidate({ repo, store, state, spec: /** @type {IndexedSpec} */ (index.get(next)) }));
      const chosen = await askVerdict(q, next);
      settled.add(next);
      if (!chosen) {
        io.stdout.write(`${next} skipped: it stays built\n`);
        continue;
      }
      const r = await recordVerdict({ repo, store, config, state, index, goal, specId: next, verdict: chosen.verdict, note: chosen.note, by });
      const reopened = r.reopened.length ? `; reopened ${r.reopened.join(', ')}` : '';
      io.stdout.write(`recorded: ${next} ${chosen.verdict === 'pass' ? 'done' : 'reopened for the next nyitl run'} (commit ${r.commit.slice(0, 12)}${reopened})\n`);
      ({ index, goal } = await load());
    }
  } catch (e) {
    if (e instanceof EndOfInput) return refuse(`${q.interrupted ? 'interrupted' : 'the input ended'}: nothing more was recorded`);
    if (e instanceof VerifyRefusal) return refuse(e.message);
    return report(io, userError(e));
  } finally {
    q.close();
    await startup.release();
  }
}
