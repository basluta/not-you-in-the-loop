import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, chmod, mkdir, mkdtemp, rm, realpath, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeProject, TEST_USER, TEST_EMAIL } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import { createStore, newState, newSpecState } from '../../../packages/core/src/state-store.mjs';
import { loadConfig } from '../../../packages/core/src/config.mjs';
import { loadSpecIndex, loadGoal } from '../../../packages/core/src/spec-index.mjs';
import { sharedStartup } from '../../../packages/core/src/startup.mjs';
import { headSha, commitTrailers } from '../../../packages/core/src/git.mjs';
import { runGoal } from '../../../packages/core/src/goal-runner.mjs';
import {
  VerifyRefusal, checkVerifyPreconditions, verificationCandidates, verificationProblem, recordVerdict, reconcileVerifying, findBuiltCommit,
} from '../../../packages/core/src/verification.mjs';

/** @typedef {import('../../../packages/core/src/types.mjs').State} State */
/** @typedef {import('../../helpers/repo.mjs').TestProject} TestProject */
/** @typedef {import('../../../packages/core/src/state-store.mjs').Store} Store */

const BY = `${TEST_USER} <${TEST_EMAIL}>`;
const OK = 'test "$(cat src/value.txt 2>/dev/null)" = ok';
const RUN_OPTIONS = { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null };

/**
 * A goal whose specs are past the machine work, with a matching state.
 * @param {{id: string, status: string, dependsOn?: string[], commit?: object, extra?: Partial<import('../../../packages/core/src/types.mjs').SpecState>}[]} defs
 * @param {Partial<State>} [stateExtra]
 * @param {Record<string, unknown>} [config]
 */
async function verifyProject(defs, stateExtra = {}, config = {}) {
  const p = await makeProject({
    specs: defs.map((d) => specText({ id: d.id, status: d.status, dependsOn: d.dependsOn ?? [], allow: [`src/${d.id}/**`], ...(d.commit ? { commit: d.commit } : {}) })),
    scenario: { iterations: [[]] },
    config,
  });
  const state = newState({ goalId: 'GOAL-test', branch: 'main', runOptions: RUN_OPTIONS });
  state.status = 'awaiting-verification';
  for (const d of defs) state.specs[d.id] = { ...newSpecState(), status: /** @type {any} */ (d.status), ...d.extra };
  Object.assign(state, stateExtra);
  const store = createStore(p.dir);
  await store.writeState(state);
  return { p, store };
}

/** @param {Store} store */
const readState = async (store) => /** @type {State} */ (await store.readState());

/**
 * What recordVerdict needs, read fresh from disk.
 * @param {TestProject} p
 * @param {Store} store
 */
async function context(p, store) {
  const config = await loadConfig(p.dir);
  return { repo: p.dir, store, config, state: await readState(store), index: await loadSpecIndex(p.dir, config.paths.specs), goal: await loadGoal(p.dir, 'specs/GOAL.json') };
}

/** @param {TestProject} p @param {string} name @param {string} body */
async function writeHook(p, name, body) {
  const dir = join(p.dir, '.git', 'hooks');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), body);
  await chmod(join(dir, name), 0o755);
}

/** @param {TestProject} p @param {string} id */
const statusOf = async (p, id) => /^status: (\w+)$/m.exec(await p.read(`specs/${id}.md`))?.[1];

/** @param {Store} store @param {string} spec @param {number} round */
const readVerification = async (store, spec, round) => JSON.parse(await readFile(join(store.paths.receipts(spec), `verification-${round}.json`), 'utf8'));

/** @param {RegExp} re */
const refusal = (re) => (/** @type {unknown} */ e) => e instanceof VerifyRefusal && e.exitCode === 1 && re.test(e.message);

test('pass writes done, commits with verification trailers and runs project hooks', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    const marker = join(p.dir, '.git', 'hook-ran');
    await writeHook(p, 'commit-msg', `#!/bin/sh\necho ran >> "${marker}"\n`);
    const before = await headSha(p.dir);
    const r = await recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'pass', note: '', by: BY });
    assert.equal(r.commit, await headSha(p.dir));
    assert.deepEqual(r.reopened, []);
    assert.equal(await p.git('rev-parse', 'HEAD^'), before);
    assert.equal(await statusOf(p, 'SPEC-001'), 'done');
    assert.equal((await p.git('log', '-1', '--format=%B')).trimEnd(), `chore: verify SPEC-001\n\nNyitl-Spec: SPEC-001\nNyitl-Round: 1\nNyitl-Verification: pass\nNyitl-Verified-By: ${BY}`);
    assert.equal(await p.git('diff', '--name-only', 'HEAD^', 'HEAD'), 'specs/SPEC-001.md');
    assert.ok(existsSync(marker), 'the commit-msg hook ran');
    const receipt = await readVerification(store, 'SPEC-001', 1);
    assert.match(receipt.at, /^\d{4}-\d\d-\d\dT/);
    assert.deepEqual({ ...receipt, at: null }, { spec: 'SPEC-001', kind: 'human-verification', round: 1, verdict: 'pass', note: '', by: BY, at: null, commit: r.commit, reopened: [], warnings: [] });
    assert.equal(existsSync(store.paths.lastReceipt), false, 'a verdict never becomes last-receipt.json');
    const s = await readState(store);
    assert.equal(s.verifying, null);
    assert.equal(s.status, 'done');
    assert.equal(s.specs['SPEC-001'].status, 'done');
    assert.equal(await p.git('status', '--porcelain'), '');
  } finally {
    await p.cleanup();
  }
});

test('the verdict commit: scoped header, config trailers only, the note wrapped there and kept as typed in the receipt', async () => {
  const commit = { type: 'feat', scope: 'core', trailers: { 'Changelog-IT': 'feature only' } };
  const { p, store } = await verifyProject(
    [{ id: 'SPEC-001', status: 'built', commit }, { id: 'SPEC-002', status: 'built', commit: { ...commit, scope: 'x'.repeat(80) } }],
    {},
    { commit: { trailers: { 'Team-Ticket': 'NY-1' } } },
  );
  try {
    const note = 'The page loads, but the save button stays grey after the form is filled in, so the second feature cannot be reached at all.\nChecked twice.';
    for (const [specId, verdict] of /** @type {const} */ ([['SPEC-001', 'fail'], ['SPEC-002', 'pass']])) {
      await recordVerdict({ ...(await context(p, store)), specId, verdict, note, by: BY });
      const lines = (await p.git('log', '-1', '--format=%B')).split('\n');
      assert.equal(lines[0], specId === 'SPEC-001' ? 'chore(core): reopen SPEC-001 after human verification' : `chore(${'x'.repeat(80)}): verify SPEC`);
      assert.equal(lines[1], '');
      const sep = lines.indexOf('', 2);
      assert.ok(sep > 2, 'a blank line separates the body from the trailers');
      const body = lines.slice(2, sep);
      assert.ok(body.every((l) => l.length <= 80), `${verdict}: ${body.join('|')}`);
      assert.equal(body.at(-1), 'Checked twice.');
      assert.equal(body.slice(0, -1).join(' '), note.split('\n')[0], 'the first paragraph is wrapped, not changed');
      const trailers = await commitTrailers(p.dir, /** @type {string} */ (await headSha(p.dir)));
      assert.deepEqual(trailers['Team-Ticket'], ['NY-1'], verdict);
      assert.equal(trailers['Changelog-IT'], undefined, `${verdict}: a spec trailer stays out of the verdict commit`);
      assert.equal((await readVerification(store, specId, 1)).note, note, 'the receipt keeps the note unwrapped');
    }
  } finally {
    await p.cleanup();
  }
});

test('a git operation started while the human was checking stops the verdict and gives the note back', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    const head = await headSha(p.dir);
    await writeFile(join(p.dir, '.git', 'REVERT_HEAD'), `${head}\n`);
    await p.write('src/reverted.txt', 'reverted\n');
    await p.git('add', 'src/reverted.txt');
    await assert.rejects(
      recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'fail', note: 'the page is blank', by: BY }),
      refusal(/git operation is in progress \(REVERT_HEAD\)[\s\S]*Your note, to retry without retyping it:\nthe page is blank/),
    );
    assert.equal(await headSha(p.dir), head);
    assert.equal((await readState(store)).verifying, null);
    assert.equal(existsSync(join(p.dir, '.git', 'REVERT_HEAD')), true);
  } finally {
    await p.cleanup();
  }
});

test('fail without a note is refused', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    const head = await headSha(p.dir);
    for (const note of ['', '  \n ']) {
      await assert.rejects(recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'fail', note, by: BY }), refusal(/note/));
    }
    assert.equal(await headSha(p.dir), head);
    assert.equal(await statusOf(p, 'SPEC-001'), 'built');
    assert.equal((await readState(store)).verifying, null);
  } finally {
    await p.cleanup();
  }
});

test('recordVerdict refuses a spec that is not eligible', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }, { id: 'SPEC-002', status: 'built', dependsOn: ['SPEC-001'] }, { id: 'SPEC-003', status: 'ready' }]);
  try {
    const head = await headSha(p.dir);
    const ctx = await context(p, store);
    await assert.rejects(recordVerdict({ ...ctx, specId: 'SPEC-009', verdict: 'pass', note: '', by: BY }), refusal(/SPEC-009 is not in the goal/));
    await assert.rejects(recordVerdict({ ...ctx, specId: 'SPEC-003', verdict: 'pass', note: '', by: BY }), refusal(/SPEC-003 is ready, not built/));
    await assert.rejects(recordVerdict({ ...ctx, specId: 'SPEC-002', verdict: 'pass', note: '', by: BY }), refusal(/SPEC-002 waits for SPEC-001/));
    assert.equal(await headSha(p.dir), head);
    assert.equal((await readState(store)).verifying, null);
  } finally {
    await p.cleanup();
  }
});

test('fail reopens the spec and its transitive built dependents and starts a new round', async () => {
  const worked = {
    iterations: 3, tokens: 1200, costUsd: 0.75, baseSha: 'a'.repeat(40), builtCommit: 'b'.repeat(40), roundNullUsage: { tokens: 1, costUsd: 2 },
    roundPartialUsage: { tokens: 1, costUsd: 0 }, nullUsage: { tokens: 1, costUsd: 2 }, partialUsage: { tokens: 1, costUsd: 0 }, stallCount: 2, lastFailureSignature: 'sig',
  };
  const { p, store } = await verifyProject([
    { id: 'SPEC-001', status: 'built', extra: worked },
    { id: 'SPEC-002', status: 'built', dependsOn: ['SPEC-001'], extra: worked },
    { id: 'SPEC-003', status: 'built', dependsOn: ['SPEC-002'], extra: worked },
    { id: 'SPEC-004', status: 'done' },
    { id: 'SPEC-005', status: 'ready', dependsOn: ['SPEC-001'] },
  ]);
  try {
    const note = 'The login button does nothing on the second click.';
    const r = await recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'fail', note, by: BY });
    assert.deepEqual(r.reopened, ['SPEC-002', 'SPEC-003']);
    for (const id of ['SPEC-001', 'SPEC-002', 'SPEC-003']) assert.equal(await statusOf(p, id), 'ready', id);
    assert.equal(await statusOf(p, 'SPEC-004'), 'done');
    assert.equal(await p.git('log', '-1', '--format=%s'), 'chore: reopen SPEC-001 after human verification');
    assert.match(await p.git('log', '-1', '--format=%b'), /The login button does nothing/);
    const trailers = await commitTrailers(p.dir, r.commit);
    assert.deepEqual(trailers['Nyitl-Reopened'], ['SPEC-002', 'SPEC-003']);
    assert.deepEqual(trailers['Nyitl-Verification'], ['fail']);
    const s = await readState(store);
    for (const id of ['SPEC-001', 'SPEC-002', 'SPEC-003']) {
      const sp = s.specs[id];
      assert.equal(sp.status, 'ready', id);
      assert.equal(sp.round, 2, id);
      assert.deepEqual(sp.roundStart, { iterations: 3, tokens: 1200, costUsd: 0.75 }, id);
      assert.equal(sp.baseSha, null, id);
      assert.equal(sp.builtCommit, null, id);
      assert.deepEqual(sp.roundNullUsage, { tokens: 0, costUsd: 0 }, id);
      assert.deepEqual(sp.roundPartialUsage, { tokens: 0, costUsd: 0 }, id);
      assert.deepEqual([sp.nullUsage, sp.partialUsage], [{ tokens: 1, costUsd: 2 }, { tokens: 1, costUsd: 0 }], `${id}: the whole-spec counters survive`);
      assert.equal(sp.stallCount, 0, id);
      assert.equal(sp.lastFailureSignature, null, id);
      assert.deepEqual(sp.reopenFeedback, [{ spec: 'SPEC-001', round: 1, note }], id);
    }
    assert.equal(s.specs['SPEC-004'].round, 1);
    assert.deepEqual([s.specs['SPEC-005'].round, s.specs['SPEC-005'].reopenFeedback], [1, []], 'a ready dependent never built gets no note');
    assert.equal(s.status, 'idle');
    assert.equal(s.verifying, null);
    assert.deepEqual((await readVerification(store, 'SPEC-001', 1)).reopened, ['SPEC-002', 'SPEC-003']);
  } finally {
    await p.cleanup();
  }
});

test('diamond: a ready round-2 dependent gets the second note without a second bump', async () => {
  const { p, store } = await verifyProject([
    { id: 'SPEC-001', status: 'done' },
    { id: 'SPEC-002', status: 'built', dependsOn: ['SPEC-001'] },
    { id: 'SPEC-003', status: 'built', dependsOn: ['SPEC-001'] },
    { id: 'SPEC-004', status: 'built', dependsOn: ['SPEC-002', 'SPEC-003'] },
  ]);
  try {
    const first = await recordVerdict({ ...(await context(p, store)), specId: 'SPEC-002', verdict: 'fail', note: 'B is wrong', by: BY });
    assert.deepEqual(first.reopened, ['SPEC-004']);
    const second = await recordVerdict({ ...(await context(p, store)), specId: 'SPEC-003', verdict: 'fail', note: 'C is wrong', by: BY });
    assert.deepEqual(second.reopened, [], 'a ready dependent is not reopened again');
    assert.equal((await commitTrailers(p.dir, second.commit))['Nyitl-Reopened'], undefined);
    const s = await readState(store);
    assert.equal(s.specs['SPEC-004'].round, 2);
    assert.deepEqual(s.specs['SPEC-004'].reopenFeedback, [{ spec: 'SPEC-002', round: 1, note: 'B is wrong' }, { spec: 'SPEC-003', round: 1, note: 'C is wrong' }]);
    assert.equal(s.specs['SPEC-003'].round, 2);
    assert.deepEqual(s.specs['SPEC-003'].reopenFeedback, [{ spec: 'SPEC-003', round: 1, note: 'C is wrong' }]);
    assert.deepEqual(s.specs['SPEC-002'].reopenFeedback, [{ spec: 'SPEC-002', round: 1, note: 'B is wrong' }], 'an independent spec gets nothing');
  } finally {
    await p.cleanup();
  }
});

test('verification receipts are written per verified round and never overwrite each other', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    await recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'fail', note: 'not yet', by: BY });
    // The machine builds it again in round 2.
    await p.write('specs/SPEC-001.md', (await p.read('specs/SPEC-001.md')).replace('status: ready', 'status: built'));
    await p.git('commit', '-qam', 'feat: demo feature again');
    const s = await readState(store);
    s.specs['SPEC-001'].status = 'built';
    s.status = 'awaiting-verification';
    await store.writeState(s);
    await recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'pass', note: 'good now', by: BY });
    assert.deepEqual((await readdir(store.paths.receipts('SPEC-001'))).sort(), ['verification-1.json', 'verification-2.json']);
    assert.deepEqual([(await readVerification(store, 'SPEC-001', 1)).verdict, (await readVerification(store, 'SPEC-001', 2)).verdict], ['fail', 'pass']);
    assert.equal((await readVerification(store, 'SPEC-001', 2)).note, 'good now');
    assert.equal((await readState(store)).status, 'done');
  } finally {
    await p.cleanup();
  }
});

test('eligibility requires done dependencies and is re-evaluated after each verdict', async () => {
  const { p, store } = await verifyProject([
    { id: 'SPEC-001', status: 'built' },
    { id: 'SPEC-002', status: 'built', dependsOn: ['SPEC-001'] },
    { id: 'SPEC-003', status: 'built', dependsOn: ['SPEC-002'] },
    { id: 'SPEC-004', status: 'done' },
  ]);
  try {
    let ctx = await context(p, store);
    assert.deepEqual(verificationCandidates(ctx.index, ctx.goal), {
      eligible: ['SPEC-001'],
      // Dependencies count transitively: SPEC-003 also waits for SPEC-001.
      waiting: [{ id: 'SPEC-002', blockedBy: ['SPEC-001'] }, { id: 'SPEC-003', blockedBy: ['SPEC-001', 'SPEC-002'] }],
    });
    await recordVerdict({ ...ctx, specId: 'SPEC-001', verdict: 'pass', note: '', by: BY });
    ctx = await context(p, store);
    assert.deepEqual(verificationCandidates(ctx.index, ctx.goal), { eligible: ['SPEC-002'], waiting: [{ id: 'SPEC-003', blockedBy: ['SPEC-002'] }] });
    await recordVerdict({ ...ctx, specId: 'SPEC-002', verdict: 'fail', note: 'broken', by: BY });
    ctx = await context(p, store);
    assert.deepEqual(verificationCandidates(ctx.index, ctx.goal), { eligible: [], waiting: [] });
  } finally {
    await p.cleanup();
  }
});

test('preconditions refuse: no TTY, interrupted goal states, missing identity, dirty tree, wrong branch', async (t) => {
  /**
   * The checks under the lock, as verify runs them.
   * @param {TestProject} p @param {Store} store @param {boolean} [isTTY]
   */
  const check = async (p, store, isTTY = true) => {
    const startup = await sharedStartup({ repo: p.dir, store, config: await loadConfig(p.dir) });
    try {
      return await checkVerifyPreconditions({ repo: p.dir, store, state: startup.state, isTTY });
    } finally {
      await startup.release();
    }
  };
  /** @param {(o: {p: TestProject, store: Store}) => Promise<void>} body @param {Partial<State>} [extra] */
  const withProject = async (body, extra) => {
    const o = await verifyProject([{ id: 'SPEC-001', status: 'built' }], extra);
    try {
      await body(o);
    } finally {
      await o.p.cleanup();
    }
  };

  for (const status of /** @type {const} */ (['idle', 'awaiting-verification', 'done'])) {
    await t.test(`${status} is accepted and gives the author identity`, () => withProject(async ({ p, store }) => {
      assert.deepEqual(await check(p, store), { by: BY });
    }, { status }));
  }
  await t.test('no TTY', () => withProject(async ({ p, store }) => {
    await assert.rejects(check(p, store, false), refusal(/human verification needs a human at the terminal/));
  }));
  for (const status of /** @type {const} */ (['running', 'paused', 'breaker', 'failed'])) {
    await t.test(`${status} points to nyitl resume`, () => withProject(async ({ p, store }) => {
      await assert.rejects(check(p, store), refusal(new RegExp(`GOAL-test is ${status}.*nyitl resume`)));
    }, { status }));
  }
  await t.test('the lock must be held', () => withProject(async ({ p, store }) => {
    await assert.rejects(checkVerifyPreconditions({ repo: p.dir, store, state: await readState(store), isTTY: true }), refusal(/run lock/));
  }));
  await t.test('the lock must be held by this process', () => withProject(async ({ p, store }) => {
    await writeFile(store.paths.lock, JSON.stringify({ pid: process.ppid, startedAt: 'elsewhere' }));
    await assert.rejects(checkVerifyPreconditions({ repo: p.dir, store, state: await readState(store), isTTY: true }), refusal(/run lock/));
  }));
  await t.test('no state', () => withProject(async ({ p, store }) => {
    await rm(store.paths.state);
    await assert.rejects(check(p, store), refusal(/nyitl run/));
  }));
  await t.test('a git operation in progress, also with its staged changes', () => withProject(async ({ p, store }) => {
    await writeFile(join(p.dir, '.git', 'CHERRY_PICK_HEAD'), `${await headSha(p.dir)}\n`);
    await assert.rejects(check(p, store), refusal(/git operation is in progress \(CHERRY_PICK_HEAD\)/));
    await p.write('src/picked.txt', 'picked\n');
    await p.git('add', 'src/picked.txt');
    await assert.rejects(check(p, store), refusal(/git operation is in progress \(CHERRY_PICK_HEAD\)/));
  }));
  await t.test('missing identity', () => withProject(async ({ p, store }) => {
    await p.git('config', '--unset', 'user.name');
    await p.git('config', '--unset', 'user.email');
    await assert.rejects(check(p, store), refusal(/author identity.*user\.name/));
  }));
  await t.test('dirty tree', () => withProject(async ({ p, store }) => {
    await p.write('notes.txt', 'untracked\n');
    await assert.rejects(check(p, store), refusal(/clean/));
  }));
  await t.test('wrong branch', () => withProject(async ({ p, store }) => {
    await p.git('switch', '-q', '-c', 'elsewhere');
    await assert.rejects(check(p, store), refusal(/runs on main/));
  }));
});

test('a rejected verdict commit restores preVerifyHead and records nothing', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }, { id: 'SPEC-002', status: 'built', dependsOn: ['SPEC-001'] }]);
  try {
    await writeHook(p, 'pre-commit', '#!/bin/sh\necho junk > hook-junk.txt\n');
    await writeHook(p, 'commit-msg', '#!/bin/sh\necho "rejected by policy" >&2\nexit 1\n');
    const head = await headSha(p.dir);
    await assert.rejects(
      recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'fail', note: 'the page is blank', by: BY }),
      refusal(/rejected by policy[\s\S]*the page is blank/),
    );
    assert.equal(await headSha(p.dir), head);
    assert.equal(await p.git('status', '--porcelain', '--untracked-files=all'), '');
    assert.equal(await statusOf(p, 'SPEC-001'), 'built');
    assert.equal(await statusOf(p, 'SPEC-002'), 'built');
    const s = await readState(store);
    assert.equal(s.verifying, null);
    assert.equal(s.status, 'awaiting-verification');
    assert.equal(s.specs['SPEC-001'].round, 1);
    assert.equal(existsSync(store.paths.receipts('SPEC-001')), false);
  } finally {
    await p.cleanup();
  }
});

/**
 * Persists a `verifying` entry as step 1 does.
 * @param {Store} store @param {Partial<import('../../../packages/core/src/types.mjs').Verifying> & {preVerifyHead: string}} v
 */
async function persistVerifying(store, v) {
  const s = await readState(store);
  s.verifying = { spec: 'SPEC-001', round: 1, verdict: 'fail', note: 'n', by: BY, reopened: [], ...v };
  await store.writeState(s);
}

test('crash before the commit rolls back without git clean, keeping an untracked human file', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    const head = /** @type {string} */ (await headSha(p.dir));
    await persistVerifying(store, { preVerifyHead: head });
    await p.write('specs/SPEC-001.md', (await p.read('specs/SPEC-001.md')).replace('status: built', 'status: ready'));
    await p.git('add', '-A');
    await p.write('notes/after-crash.txt', 'written by the human after the crash\n');
    /** @type {string[]} */
    const lines = [];
    const startup = await sharedStartup({ repo: p.dir, store, config: await loadConfig(p.dir), log: (l) => lines.push(l) });
    await startup.release();
    assert.ok(lines.some((l) => /SPEC-001: rolledBack/.test(l)), lines.join('\n'));
    assert.equal(startup.state?.verifying, null);
    assert.equal(await headSha(p.dir), head);
    assert.equal(await statusOf(p, 'SPEC-001'), 'built');
    assert.equal(await p.git('diff', '--cached', '--name-only'), '');
    assert.equal(await p.exists('notes/after-crash.txt'), true);
    assert.equal(existsSync(store.paths.receipts('SPEC-001')), false);
  } finally {
    await p.cleanup();
  }
});

test('crash after the commit replays idempotently', async () => {
  const earlier = { spec: 'SPEC-001', round: 1, note: 'first try' };
  const roundTwo = { round: 2, roundStart: { iterations: 2, tokens: 10, costUsd: 0.1 }, iterations: 4, tokens: 30, costUsd: 0.3, reopenFeedback: [earlier] };
  const { p, store } = await verifyProject([
    { id: 'SPEC-001', status: 'built', extra: roundTwo },
    { id: 'SPEC-002', status: 'built', dependsOn: ['SPEC-001'], extra: roundTwo },
  ]);
  try {
    const crashing = { ...store, writeVerificationReceipt: async () => { throw new Error('crash after the commit'); } };
    await assert.rejects(recordVerdict({ ...(await context(p, store)), store: crashing, specId: 'SPEC-001', verdict: 'fail', note: 'second try', by: BY }), /crash after the commit/);
    const config = await loadConfig(p.dir);
    assert.notEqual((await readState(store)).verifying, null, 'the crash left the entry behind');
    assert.equal(await reconcileVerifying({ repo: p.dir, store, config, state: await readState(store) }), 'replayed');
    assert.equal(await reconcileVerifying({ repo: p.dir, store, config, state: await readState(store) }), 'none');
    const s = await readState(store);
    const added = { spec: 'SPEC-001', round: 2, note: 'second try' };
    for (const id of ['SPEC-001', 'SPEC-002']) {
      assert.equal(s.specs[id].round, 3, id);
      assert.deepEqual(s.specs[id].reopenFeedback, [earlier, added], id);
      assert.deepEqual(s.specs[id].roundStart, { iterations: 4, tokens: 30, costUsd: 0.3 }, id);
    }
    assert.equal(s.verifying, null);
    assert.equal(s.status, 'idle');
    const receipt = await readVerification(store, 'SPEC-001', 2);
    assert.equal(receipt.commit, await headSha(p.dir));
    assert.deepEqual(receipt.reopened, ['SPEC-002']);
  } finally {
    await p.cleanup();
  }
});

test('replay after a crash between the receipt and the state write, for pass, fail and diamond verdicts', async () => {
  /** @param {Store} store */
  const crashAtStep5 = (store) => ({ ...store, writeState: async (/** @type {State} */ s) => {
    if (s.verifying === null) throw new Error('crash before step 5');
    return store.writeState(s);
  } });
  {
    const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
    try {
      await assert.rejects(recordVerdict({ ...(await context(p, store)), store: crashAtStep5(store), specId: 'SPEC-001', verdict: 'pass', note: 'fine', by: BY }), /crash before step 5/);
      assert.equal((await readVerification(store, 'SPEC-001', 1)).verdict, 'pass', 'step 4 ran');
      assert.equal(await reconcileVerifying({ repo: p.dir, store, config: await loadConfig(p.dir), state: await readState(store) }), 'replayed');
      const s = await readState(store);
      assert.deepEqual([s.specs['SPEC-001'].status, s.status, s.verifying], ['done', 'done', null]);
      assert.equal((await readVerification(store, 'SPEC-001', 1)).commit, await headSha(p.dir));
    } finally {
      await p.cleanup();
    }
  }
  {
    const { p, store } = await verifyProject([
      { id: 'SPEC-001', status: 'done' },
      { id: 'SPEC-002', status: 'built', dependsOn: ['SPEC-001'] },
      { id: 'SPEC-003', status: 'built', dependsOn: ['SPEC-001'] },
      { id: 'SPEC-004', status: 'built', dependsOn: ['SPEC-002', 'SPEC-003'] },
    ]);
    try {
      await recordVerdict({ ...(await context(p, store)), specId: 'SPEC-002', verdict: 'fail', note: 'B is wrong', by: BY });
      await assert.rejects(recordVerdict({ ...(await context(p, store)), store: crashAtStep5(store), specId: 'SPEC-003', verdict: 'fail', note: 'C is wrong', by: BY }), /crash before step 5/);
      const config = await loadConfig(p.dir);
      assert.equal(await reconcileVerifying({ repo: p.dir, store, config, state: await readState(store) }), 'replayed');
      assert.equal(await reconcileVerifying({ repo: p.dir, store, config, state: await readState(store) }), 'none');
      const s = await readState(store);
      assert.equal(s.specs['SPEC-003'].round, 2);
      assert.deepEqual(s.specs['SPEC-003'].reopenFeedback, [{ spec: 'SPEC-003', round: 1, note: 'C is wrong' }]);
      assert.equal(s.specs['SPEC-004'].round, 2, 'the diamond dependent is not bumped again');
      assert.deepEqual(s.specs['SPEC-004'].reopenFeedback, [{ spec: 'SPEC-002', round: 1, note: 'B is wrong' }, { spec: 'SPEC-003', round: 1, note: 'C is wrong' }]);
    } finally {
      await p.cleanup();
    }
  }
});

test('a pending verdict on another branch is refused without touching that branch', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    await persistVerifying(store, { preVerifyHead: /** @type {string} */ (await headSha(p.dir)) });
    await p.git('switch', '-q', '-c', 'elsewhere');
    await p.write('work.txt', 'committed elsewhere\n');
    await p.git('add', '-A');
    await p.git('commit', '-qm', 'feat: work elsewhere');
    const elsewhere = await headSha(p.dir);
    await p.write('work.txt', 'uncommitted edit\n');
    await assert.rejects(sharedStartup({ repo: p.dir, store, config: await loadConfig(p.dir) }), refusal(/switch back to main/));
    assert.equal(await headSha(p.dir), elsewhere);
    assert.equal(await p.read('work.txt'), 'uncommitted edit\n');
    assert.notEqual((await readState(store)).verifying, null, 'the entry waits for the right branch');
    assert.equal(existsSync(store.paths.lock), false, 'the lock is released');
    const run = await runGoal({ cwd: p.dir, log: () => {} });
    assert.equal(run.exitCode, 1);
    assert.match(run.message, /interrupted on main: switch back to main/, 'run reconciles the pending verdict first, through the shared startup');
    assert.equal(await headSha(p.dir), elsewhere, 'run does not reset the branch either');
  } finally {
    await p.cleanup();
  }
});

test('a commit on top of preVerifyHead while a verdict is pending is refused, not reset', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    await persistVerifying(store, { preVerifyHead: /** @type {string} */ (await headSha(p.dir)) });
    await p.write('human.txt', 'a human commit after the crash\n');
    await p.git('add', '-A');
    await p.git('commit', '-qm', 'feat: human work');
    const head = await headSha(p.dir);
    const preVerifyHead = await p.git('rev-parse', 'HEAD~1');
    assert.equal((await readState(store)).verifying?.preVerifyHead, preVerifyHead);
    await assert.rejects(
      reconcileVerifying({ repo: p.dir, store, config: await loadConfig(p.dir), state: await readState(store) }),
      refusal(new RegExp(`HEAD moved[\\s\\S]*reset main to ${preVerifyHead} yourself and run the command again`)),
    );
    assert.equal(await headSha(p.dir), head);
    assert.equal(await p.exists('human.txt'), true);
    assert.notEqual((await readState(store)).verifying, null, 'the entry stays for the next attempt');
  } finally {
    await p.cleanup();
  }
});

test('a human commit on top of the verdict commit still replays it', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    const crashing = { ...store, writeVerificationReceipt: async () => { throw new Error('crash after the commit'); } };
    await assert.rejects(recordVerdict({ ...(await context(p, store)), store: crashing, specId: 'SPEC-001', verdict: 'pass', note: '', by: BY }), /crash after the commit/);
    const verdictCommit = await headSha(p.dir);
    await p.write('human.txt', 'committed after the crash\n');
    await p.git('add', '-A');
    await p.git('commit', '-qm', 'feat: human work');
    const head = await headSha(p.dir);
    assert.equal(await reconcileVerifying({ repo: p.dir, store, config: await loadConfig(p.dir), state: await readState(store) }), 'replayed');
    assert.equal(await headSha(p.dir), head);
    assert.equal((await readVerification(store, 'SPEC-001', 1)).commit, verdictCommit);
    assert.equal((await readState(store)).specs['SPEC-001'].status, 'done');
  } finally {
    await p.cleanup();
  }
});

test('rollback before the commit restores only the specs and keeps other tracked edits', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    await persistVerifying(store, { preVerifyHead: /** @type {string} */ (await headSha(p.dir)) });
    await p.write('specs/SPEC-001.md', (await p.read('specs/SPEC-001.md')).replace('status: built', 'status: ready'));
    await p.git('add', '-A');
    await p.write('.gitignore', '.nyitl/\nnode_modules/\n');
    assert.equal(await reconcileVerifying({ repo: p.dir, store, config: await loadConfig(p.dir), state: await readState(store) }), 'rolledBack');
    assert.equal(await statusOf(p, 'SPEC-001'), 'built');
    assert.equal(await p.git('diff', '--cached', '--name-only'), '');
    assert.equal(await p.read('.gitignore'), '.nyitl/\nnode_modules/\n', 'a tracked edit outside the specs survives');
  } finally {
    await p.cleanup();
  }
});

test('crash before the commit of a fail rolls back every reopened spec, even a half-written one', async () => {
  for (const named of [true, false]) {
    const { p, store } = await verifyProject([
      { id: 'SPEC-001', status: 'built' },
      { id: 'SPEC-002', status: 'built', dependsOn: ['SPEC-001'] },
      { id: 'SPEC-003', status: 'built', dependsOn: ['SPEC-002'] },
      { id: 'SPEC-004', status: 'built' },
    ]);
    try {
      const files = ['specs/SPEC-001.md', 'specs/SPEC-002.md', 'specs/SPEC-003.md'];
      // As recordVerdict leaves it; an entry from before `files` existed restores the whole folder.
      await persistVerifying(store, { verdict: 'fail', preVerifyHead: /** @type {string} */ (await headSha(p.dir)), reopened: ['SPEC-002', 'SPEC-003'], ...(named ? { files } : {}) });
      for (const f of files.slice(0, 2)) await p.write(f, (await p.read(f)).replace('status: built', 'status: ready'));
      await p.write(files[2], (await p.read(files[2])).slice(0, 20));
      // The human's own staged edits, one of them inside the specs folder.
      const other = `${await p.read('specs/SPEC-004.md')}\nA note the human added.\n`;
      await p.write('specs/SPEC-004.md', other);
      await p.write('.gitignore', '.nyitl/\nnode_modules/\n');
      await p.git('add', '-A');
      assert.equal(await reconcileVerifying({ repo: p.dir, store, config: await loadConfig(p.dir), state: await readState(store) }), 'rolledBack');
      for (const id of ['SPEC-001', 'SPEC-002', 'SPEC-003']) assert.equal(await statusOf(p, id), 'built', `${id} (files named: ${named})`);
      assert.equal(await p.git('status', '--porcelain', '--', ...files), '', 'restored on disk and in the index');
      if (named) {
        assert.equal(await p.read('specs/SPEC-004.md'), other, 'a spec outside the entry is left alone');
        assert.equal(await p.git('diff', '--cached', '--name-only'), '.gitignore\nspecs/SPEC-004.md');
      } else {
        assert.equal(await p.git('diff', '--cached', '--name-only'), '.gitignore', 'an older entry restores the whole folder');
      }
      assert.equal(await p.read('.gitignore'), '.nyitl/\nnode_modules/\n', 'a tracked edit outside the specs survives');
      const s = await readState(store);
      assert.equal(s.verifying, null);
      assert.equal(s.status, 'awaiting-verification');
      for (const id of ['SPEC-001', 'SPEC-002', 'SPEC-003']) assert.deepEqual([s.specs[id].status, s.specs[id].round, s.specs[id].reopenFeedback], ['built', 1, []], id);
    } finally {
      await p.cleanup();
    }
  }
});

test('a replay through the shared startup runs onSpecVerified and keeps its failure in the receipt', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    const crashing = { ...store, writeVerificationReceipt: async () => { throw new Error('crash after the commit'); } };
    await assert.rejects(recordVerdict({ ...(await context(p, store)), store: crashing, specId: 'SPEC-001', verdict: 'pass', note: '', by: BY }), /crash after the commit/);
    const config = await loadConfig(p.dir);
    /** @type {string[]} */
    const calls = [];
    config.hooks.onSpecVerified = (/** @type {any} */ ctx, /** @type {any} */ receipt) => {
      calls.push(`${ctx.spec} ${receipt.verdict}`);
      throw new Error('notifier down');
    };
    /** @type {string[]} */
    const lines = [];
    const startup = await sharedStartup({ repo: p.dir, store, config, log: (l) => lines.push(l) });
    await startup.release();
    assert.ok(lines.some((l) => /SPEC-001: replayed/.test(l)), lines.join('\n'));
    assert.deepEqual(calls, ['SPEC-001 pass']);
    assert.equal(startup.state?.verifying, null, 'the startup hands back the state after the replay');
    assert.equal(startup.state?.status, 'done');
    assert.equal(startup.state?.specs['SPEC-001'].status, 'done');
    const onDisk = await readState(store);
    assert.deepEqual([onDisk.verifying, onDisk.status, onDisk.specs['SPEC-001'].status], [null, 'done', 'done']);
    const receipt = await readVerification(store, 'SPEC-001', 1);
    assert.equal(receipt.commit, await headSha(p.dir));
    assert.deepEqual(receipt.warnings, ['hook onSpecVerified failed: notifier down']);
  } finally {
    await p.cleanup();
  }
});

test('recordVerdict refuses a dirty tree, a wrong branch or a pending verdict without touching files', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    await writeHook(p, 'commit-msg', '#!/bin/sh\nexit 1\n');
    const head = await headSha(p.dir);
    await p.write('notes.txt', 'written while checking the objective\n');
    await assert.rejects(recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'fail', note: 'the chart is empty', by: BY }), refusal(/working tree[\s\S]*the chart is empty/));
    assert.equal(await p.read('notes.txt'), 'written while checking the objective\n');
    await rm(join(p.dir, 'notes.txt'));
    await p.git('switch', '-q', '-c', 'elsewhere');
    await assert.rejects(recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'pass', note: '', by: BY }), refusal(/runs on main/));
    await p.git('switch', '-q', 'main');
    await persistVerifying(store, { preVerifyHead: /** @type {string} */ (head) });
    await assert.rejects(recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'pass', note: '', by: BY }), refusal(/pending/));
    assert.equal(await headSha(p.dir), head);
    assert.equal(await statusOf(p, 'SPEC-001'), 'built');
  } finally {
    await p.cleanup();
  }
});

test('a half-written spec file does not block rollback', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    const head = /** @type {string} */ (await headSha(p.dir));
    const committed = await p.read('specs/SPEC-001.md');
    await persistVerifying(store, { preVerifyHead: head });
    await p.write('specs/SPEC-001.md', '---\nid: SPEC-0');
    assert.equal(await reconcileVerifying({ repo: p.dir, store, config: await loadConfig(p.dir), state: await readState(store) }), 'rolledBack');
    assert.equal(await p.read('specs/SPEC-001.md'), committed);
    assert.equal((await readState(store)).verifying, null);
  } finally {
    await p.cleanup();
  }
});

test('findBuiltCommit picks the closure commit of the right spec and round when several specs were built', async () => {
  const { p } = await verifyProject([{ id: 'SPEC-001', status: 'built' }, { id: 'SPEC-002', status: 'built' }]);
  try {
    /** @param {string} message */
    const commit = async (message) => {
      await p.git('commit', '-q', '--allow-empty', '-m', message);
      return p.git('rev-parse', 'HEAD');
    };
    const one1 = await commit('feat: one\n\nNyitl-Spec: SPEC-001\nNyitl-Round: 1\nNyitl-Iterations: 2');
    const two1 = await commit('feat: two\n\nNyitl-Spec: SPEC-002\nNyitl-Round: 1\nNyitl-Iterations: 1');
    await commit('chore: reopen SPEC-001 after human verification\n\nNyitl-Spec: SPEC-001\nNyitl-Round: 1\nNyitl-Verification: fail');
    const one2 = await commit('feat: one again\n\nNyitl-Spec: SPEC-001\nNyitl-Round: 2\nNyitl-Iterations: 1');
    await commit('chore: verify SPEC-002\n\nNyitl-Spec: SPEC-002\nNyitl-Round: 1\nNyitl-Verification: pass');
    assert.equal(await findBuiltCommit(p.dir, 'SPEC-001', 1), one1);
    assert.equal(await findBuiltCommit(p.dir, 'SPEC-001', 2), one2);
    assert.equal(await findBuiltCommit(p.dir, 'SPEC-002', 1), two1);
    assert.equal(await findBuiltCommit(p.dir, 'SPEC-002', 2), null);
    assert.equal(await findBuiltCommit(p.dir, 'SPEC-003', 1), null);
  } finally {
    await p.cleanup();
  }
});

/**
 * Builds a spec, fails its verification, then runs the reopened round with a
 * spy auditor: the real path from a verdict to the next prompt.
 * @param {string} note
 */
async function reopenAndRebuild(note) {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const firstPromptFile = join(probeDir, 'first-prompt.md');
  const promptFile = join(probeDir, 'prompt.md');
  /** @type {TestProject|undefined} */
  let p;
  const cleanup = async () => {
    await p?.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  };
  try {
    p = await makeProject({
      specs: [specText({ allow: ['src/**'], verifyTest: OK })],
      // Round 1 builds; round 2 fails once, then passes with a prompt that has a last receipt.
      scenario: { iterations: [
        [{ write: 'src/value.txt', content: 'ok' }, { usage: { inputTokens: 100, outputTokens: 0, costUsd: 1 } }],
        [{ savePrompt: firstPromptFile }, { write: 'src/value.txt', content: 'no' }, { usage: { inputTokens: 10, outputTokens: 0, costUsd: 0.1 } }],
        [{ savePrompt: promptFile }, { write: 'src/value.txt', content: 'ok' }, { write: 'src/extra.txt', content: 'fixed' }, { usage: { inputTokens: 20, outputTokens: 0, costUsd: 0.2 } }],
      ] },
    });
    const store = createStore(p.dir);
    const built = await runGoal({ cwd: p.dir, log: () => {} });
    assert.equal(built.exitCode, 4, built.message);
    await recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'fail', note, by: BY });
    /** @type {unknown[]} */
    const seen = [];
    /** @type {import('../../../packages/core/src/types.mjs').Gate} */
    const auditorGate = { name: 'auditor', run: async (ctx) => { seen.push({ round: ctx.round, reopenFeedback: ctx.reopenFeedback }); return { status: 'skip', details: 'spy' }; } };
    const again = await runGoal({ cwd: p.dir, log: () => {}, deps: { auditorGate } });
    assert.equal(again.exitCode, 4, again.message);
    return { p, store, seen, firstPrompt: await readFile(firstPromptFile, 'utf8'), prompt: await readFile(promptFile, 'utf8'), cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

test('the next iteration prompt of a reopened spec starts with the note, and the gate ctx carries it', async () => {
  const note = 'The value shows up blank on the status page.';
  const r = await reopenAndRebuild(note);
  try {
    // Design §5.4: the feedback part follows the execution context and opens with the notes.
    const sections = r.prompt.split('\n').filter((l) => /^# /.test(l));
    const contextAt = sections.findIndex((l) => l.startsWith('# Execution context'));
    assert.ok(contextAt >= 0, sections.join(' | '));
    assert.equal(sections[contextAt + 1], '# HUMAN VERIFICATION FAILED', 'the feedback starts with the human note');
    assert.equal(sections[contextAt + 2], '# Last receipt', 'the machine receipt comes after it');
    assert.ok(r.prompt.includes(`## SPEC-001, round 1\n\n${note}`), 'the note is verbatim');
    // The first prompt of the new round has the note and no machine receipt: round 1's never leaks in.
    const first = r.firstPrompt.split('\n').filter((l) => /^# /.test(l));
    assert.equal(first[first.findIndex((l) => l.startsWith('# Execution context')) + 1], '# HUMAN VERIFICATION FAILED');
    assert.ok(!first.includes('# Last receipt'), first.join(' | '));
    assert.ok(r.firstPrompt.includes(`## SPEC-001, round 1\n\n${note}`));
    assert.ok(r.seen.length >= 1);
    for (const fb of r.seen) assert.deepEqual(fb, { round: 2, reopenFeedback: [{ spec: 'SPEC-001', round: 1, note }] });
  } finally {
    await r.cleanup();
  }
});

test('reopenFeedback is cleared when the spec is built again', async () => {
  const r = await reopenAndRebuild('Still wrong.');
  try {
    const s = await readState(r.store);
    assert.equal(s.specs['SPEC-001'].status, 'built');
    assert.equal(s.specs['SPEC-001'].round, 2);
    assert.deepEqual(s.specs['SPEC-001'].reopenFeedback, []);
    assert.equal(s.specs['SPEC-001'].builtCommit, await headSha(r.p.dir));
    assert.equal(await findBuiltCommit(r.p.dir, 'SPEC-001', 2), await headSha(r.p.dir));
    // Iteration numbers keep counting across rounds; receipts and refs never collide.
    assert.equal(s.specs['SPEC-001'].iterations, 3);
    assert.deepEqual((await readdir(r.store.paths.receipts('SPEC-001'))).sort(), ['0001.json', '0002.json', '0003.json', 'verification-1.json']);
    for (const n of [1, 2, 3]) assert.ok(await r.p.git('rev-parse', '--verify', `refs/nyitl/checkpoints/SPEC-001/iter-${n}`), `iter-${n}`);
    const refs = await Promise.all([1, 2, 3].map((n) => r.p.git('rev-parse', `refs/nyitl/checkpoints/SPEC-001/iter-${n}`)));
    assert.equal(new Set(refs).size, 3);
    const rounds = await Promise.all(['0001.json', '0002.json', '0003.json'].map(async (f) => JSON.parse(await readFile(join(r.store.paths.receipts('SPEC-001'), f), 'utf8')).round));
    assert.deepEqual(rounds, [1, 2, 2]);
    const trailers = await commitTrailers(r.p.dir, /** @type {string} */ (await headSha(r.p.dir)));
    assert.deepEqual(
      [trailers['Nyitl-Round'], trailers['Nyitl-Iterations'], trailers['Nyitl-Tokens'], trailers['Nyitl-Cost-USD']],
      [['2'], ['2'], ['30'], ['0.3']],
      'the closure counts the current round only',
    );
    assert.deepEqual([s.specs['SPEC-001'].tokens, Number(s.specs['SPEC-001'].costUsd.toFixed(4))], [130, 1.3], 'the state keeps the whole spec');
  } finally {
    await r.cleanup();
  }
});

test('a reopened dependent hears the upstream note under the upstream spec name', async () => {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const promptFile = join(probeDir, 'dependent.md');
  /** @type {TestProject|undefined} */
  let p;
  try {
    p = await makeProject({
      specs: [specText({ id: 'SPEC-001', allow: ['src/a/**'], verifyTest: 'true' }), specText({ id: 'SPEC-002', allow: ['src/b/**'], dependsOn: ['SPEC-001'], verifyTest: 'true' })],
      scenario: { iterations: [
        [{ write: 'src/a/x.txt', content: '1' }], [{ write: 'src/b/x.txt', content: '1' }],
        [{ write: 'src/a/x.txt', content: '2' }], [{ savePrompt: promptFile }, { write: 'src/b/x.txt', content: '2' }],
      ] },
    });
    const store = createStore(p.dir);
    assert.equal((await runGoal({ cwd: p.dir, log: () => {} })).exitCode, 4);
    const note = 'The first feature breaks the second one.';
    const r = await recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'fail', note, by: BY });
    assert.deepEqual(r.reopened, ['SPEC-002']);
    assert.equal((await runGoal({ cwd: p.dir, log: () => {} })).exitCode, 4);
    const prompt = await readFile(promptFile, 'utf8');
    assert.ok(prompt.includes(`## SPEC-001, round 1\n\n${note}`), prompt);
    assert.ok(!prompt.includes('## SPEC-002, round'), 'the note is attributed to the spec that failed');
  } finally {
    await p?.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  }
});

test('onSpecVerified exceptions land in the verification receipt', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }, { id: 'SPEC-002', status: 'built' }]);
  try {
    const ctx = await context(p, store);
    /** @type {unknown[][]} */
    const calls = [];
    ctx.config = { ...ctx.config, hooks: { ...ctx.config.hooks, onSpecVerified: (c, receipt) => { calls.push([c.spec, receipt.verdict]); } } };
    await recordVerdict({ ...ctx, specId: 'SPEC-001', verdict: 'pass', note: '', by: BY });
    assert.deepEqual(calls, [['SPEC-001', 'pass']]);
    assert.deepEqual((await readVerification(store, 'SPEC-001', 1)).warnings, []);
    const next = await context(p, store);
    next.config = { ...next.config, hooks: { ...next.config.hooks, onSpecVerified: () => { throw new Error('boom'); } } };
    await recordVerdict({ ...next, specId: 'SPEC-002', verdict: 'pass', note: '', by: BY });
    assert.deepEqual((await readVerification(store, 'SPEC-002', 1)).warnings, ['hook onSpecVerified failed: boom']);
    const s = await readState(store);
    assert.equal(s.specs['SPEC-002'].status, 'done', 'the verdict stands');
    assert.equal(s.status, 'done');
  } finally {
    await p.cleanup();
  }
});

test('a built spec waits for every transitive dependency, not only its direct ones', async () => {
  const { p, store } = await verifyProject([
    { id: 'SPEC-001', status: 'built' },
    { id: 'SPEC-002', status: 'done', dependsOn: ['SPEC-001'] },
    { id: 'SPEC-003', status: 'built', dependsOn: ['SPEC-002'] },
  ]);
  try {
    const { index, goal } = await context(p, store);
    const c = verificationCandidates(index, goal);
    assert.deepEqual(c.eligible, ['SPEC-001']);
    assert.deepEqual(c.waiting, [{ id: 'SPEC-003', blockedBy: ['SPEC-001'] }]);
    assert.match(String(verificationProblem(index, goal, 'SPEC-003')), /SPEC-001 \(built\)/);
  } finally {
    await p.cleanup();
  }
});

test('a verdict other than pass or fail is refused before anything is written', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    const before = await headSha(p.dir);
    await assert.rejects(recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: /** @type {any} */ ('maybe'), note: 'hmm', by: BY }), VerifyRefusal);
    assert.equal(await headSha(p.dir), before);
    assert.equal(await statusOf(p, 'SPEC-001'), 'built');
    assert.equal((await readState(store)).verifying, null);
  } finally {
    await p.cleanup();
  }
});

test('a spec file that no longer reads built is refused before verifying is persisted or any file changes', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }, { id: 'SPEC-002', status: 'built', dependsOn: ['SPEC-001'] }]);
  try {
    const ctx = await context(p, store);
    // The dependent changed on disk (and was committed) after the session loaded the index.
    await p.write('specs/SPEC-002.md', (await p.read('specs/SPEC-002.md')).replace('status: built', 'status: ready'));
    await p.git('commit', '-qam', 'chore: a human edit during the check');
    const before = await headSha(p.dir);
    await assert.rejects(recordVerdict({ ...ctx, specId: 'SPEC-001', verdict: 'fail', note: 'broken', by: BY }));
    assert.equal(await headSha(p.dir), before);
    assert.equal(await p.git('status', '--porcelain'), '', 'no file was left rewritten');
    assert.equal((await readState(store)).verifying, null, 'no pending verdict was left behind');
  } finally {
    await p.cleanup();
  }
});

test('a pending verdict under a merge whose first parent is an unrelated root is refused, not a crash', async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    const pre = /** @type {string} */ (await headSha(p.dir));
    await persistVerifying(store, { preVerifyHead: pre });
    await p.git('switch', '-q', '--orphan', 'unrelated');
    await p.write('other.txt', 'unrelated history\n');
    await p.git('add', 'other.txt');
    await p.git('commit', '-qm', 'chore: unrelated root');
    await p.git('merge', '-q', '--allow-unrelated-histories', '-m', 'merge main', 'main');
    const merged = await headSha(p.dir);
    await p.git('switch', '-q', 'main');
    await p.git('reset', '-q', '--hard', 'unrelated');
    await assert.rejects(reconcileVerifying({ repo: p.dir, store, config: await loadConfig(p.dir), state: await readState(store) }), refusal(/HEAD moved/));
    assert.equal(await headSha(p.dir), merged);
    assert.notEqual((await readState(store)).verifying, null, 'the refusal keeps the pending verdict');
  } finally {
    await p.cleanup();
  }
});

test('a pending verdict names the spec files it rewrites', async () => {
  const { p, store } = await verifyProject([
    { id: 'SPEC-001', status: 'built' }, { id: 'SPEC-002', status: 'built', dependsOn: ['SPEC-001'] }, { id: 'SPEC-003', status: 'built', dependsOn: ['SPEC-002'] },
  ]);
  try {
    await writeHook(p, 'pre-commit', '#!/bin/sh\ncp .nyitl/state.json .git/state-during-commit.json\n');
    await recordVerdict({ ...(await context(p, store)), specId: 'SPEC-001', verdict: 'fail', note: 'the page is blank', by: BY });
    const during = JSON.parse(await readFile(join(p.dir, '.git', 'state-during-commit.json'), 'utf8'));
    assert.deepEqual(during.verifying.files, ['specs/SPEC-001.md', 'specs/SPEC-002.md', 'specs/SPEC-003.md'], 'the transitive dependents too');
  } finally {
    await p.cleanup();
  }
});

test("crash before the commit restores only the spec files the verdict rewrote, keeping the human's other spec edits", async () => {
  const { p, store } = await verifyProject([{ id: 'SPEC-001', status: 'built' }, { id: 'SPEC-002', status: 'built' }]);
  try {
    const head = /** @type {string} */ (await headSha(p.dir));
    await persistVerifying(store, { preVerifyHead: head, files: ['specs/SPEC-001.md'] });
    await p.write('specs/SPEC-001.md', (await p.read('specs/SPEC-001.md')).replace('status: built', 'status: ready'));
    await p.git('add', '-A');
    const edited = `${await p.read('specs/SPEC-002.md')}\nA note the human added after the crash.\n`;
    await p.write('specs/SPEC-002.md', edited);
    await p.git('add', 'specs/SPEC-002.md');
    assert.equal(await reconcileVerifying({ repo: p.dir, store, config: await loadConfig(p.dir), state: await readState(store) }), 'rolledBack');
    assert.equal(await statusOf(p, 'SPEC-001'), 'built');
    assert.equal(await p.read('specs/SPEC-002.md'), edited);
    assert.equal(await p.git('diff', '--cached', '--name-only'), 'specs/SPEC-002.md');
  } finally {
    await p.cleanup();
  }
});
