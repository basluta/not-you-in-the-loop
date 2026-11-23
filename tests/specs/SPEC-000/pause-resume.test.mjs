import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, mkdtemp, rm, realpath, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeProject } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import { runGoal, runSpecs, pauseGoal, resumeGoal } from '../../../packages/core/src/goal-runner.mjs';
import { createPauseController } from '../../../packages/core/src/pause.mjs';
import { createStore, newState, newSpecState } from '../../../packages/core/src/state-store.mjs';
import { loadConfig } from '../../../packages/core/src/config.mjs';
import { takeSnapshot } from '../../../packages/core/src/tamper.mjs';
import { headSha, checkpointCommit, commitTrailers } from '../../../packages/core/src/git.mjs';

const OK = 'test "$(cat src/value.txt 2>/dev/null)" = ok';
const CORE = new URL('../../../packages/core/src/index.mjs', import.meta.url).href;

/** @param {{scenario: object, specs?: string[], budget?: object}} o */
const project = (o) => makeProject({ specs: o.specs ?? [specText({ allow: ['src/**'], verifyTest: OK, budget: o.budget })], scenario: o.scenario });

/** @param {import('../../helpers/repo.mjs').TestProject} p */
const store = (p) => createStore(p.dir);

/** @param {import('../../helpers/repo.mjs').TestProject} p */
const readState = async (p) => /** @type {import('../../../packages/core/src/types.mjs').State} */ (await store(p).readState());

/**
 * A state on `main`, mid-spec, with the given status.
 * @param {import('../../helpers/repo.mjs').TestProject} p
 * @param {import('../../../packages/core/src/types.mjs').GoalStatus} status
 * @param {Partial<import('../../../packages/core/src/types.mjs').SpecState>} [spec]
 * @param {Partial<import('../../../packages/core/src/types.mjs').State>} [extra]
 */
async function stateFor(p, status, spec = {}, extra = {}) {
  const s = newState({ goalId: 'GOAL-test', branch: 'main', runOptions: { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null } });
  s.status = status;
  s.currentSpec = 'SPEC-001';
  s.specs['SPEC-001'] = { ...newSpecState(), baseSha: await headSha(p.dir), ...spec };
  Object.assign(s, extra);
  await store(p).writeState(s);
  return s;
}

/** @param {import('../../helpers/repo.mjs').TestProject} p @param {Partial<Parameters<typeof resumeGoal>[0]>} [o] @param {string[]} [lines] */
const resume = (p, o = {}, lines = []) => resumeGoal({ cwd: p.dir, log: (l) => lines.push(l), ...o });

/** Waits for a file to appear. @param {string} file */
async function waitFor(file) {
  for (let i = 0; i < 400 && !existsSync(file); i++) await sleep(25);
  assert.ok(existsSync(file), `${file} never appeared`);
}

/** A crash leaves a lock whose pid is dead. @param {import('../../helpers/repo.mjs').TestProject} p */
async function deadLock(p) {
  await mkdir(join(p.dir, '.nyitl'), { recursive: true });
  await writeFile(join(p.dir, '.nyitl', 'run.lock'), JSON.stringify({ pid: 2147483646, startedAt: 'crashed' }));
}

test('control.json before an iteration pauses without checkpoint or receipt (exit 3)', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const state = await stateFor(p, 'running', {}, { currentSpec: null });
    const head = await headSha(p.dir);
    await store(p).writeControl('pause');
    const config = await loadConfig(p.dir);
    const r = await runSpecs({ repo: p.dir, store: store(p), config, goalPath: 'specs/GOAL.json', state, pause: createPauseController(), log: () => {}, deps: {} });
    assert.equal(r.exitCode, 3);
    assert.equal((await readState(p)).status, 'paused');
    assert.equal(await headSha(p.dir), head);
    assert.equal(existsSync(store(p).paths.receipts('SPEC-001')), false);
    assert.equal(existsSync(store(p).paths.control), false, 'the command is consumed');
  } finally {
    await p.cleanup();
  }
});

test('in-flight pause aborts the builder, restores out-of-scope work, checkpoints wip and leaves last-receipt untouched', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }], [{ write: 'src/value.txt', content: 'half' }, { write: 'docs/out.txt', content: 'x' }, { sleepMs: 10000 }]] } });
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  try {
    const pause = createPauseController();
    timer = setInterval(() => {
      if (existsSync(join(p.dir, 'docs/out.txt'))) pause.request();
    }, 50);
    const r = await runGoal({ cwd: p.dir, pause, log: () => {} });
    assert.equal(r.exitCode, 3, r.message);
    assert.equal(await p.exists('docs/out.txt'), false);
    assert.equal(await p.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 2 wip [paused]');
    assert.equal(JSON.parse(await readFile(store(p).paths.lastReceipt, 'utf8')).iteration, 1);
    assert.equal((await readState(p)).status, 'paused');
    assert.equal(existsSync(join(p.dir, '.nyitl', 'run.lock')), false);
  } finally {
    clearInterval(timer);
    await p.cleanup();
  }
});

test('a second request during a critical section is deferred', async () => {
  const pause = createPauseController();
  let abortedInside = true;
  await pause.critical(async () => {
    pause.request();
    pause.request();
    abortedInside = pause.signal.aborted;
  });
  assert.equal(abortedInside, false);
  assert.equal(pause.signal.aborted, true);
});

test('pause without a live runner exits 1 and writes nothing', async () => {
  const p = await project({ scenario: { iterations: [[]] } });
  try {
    const r = await pauseGoal({ cwd: p.dir });
    assert.equal(r.exitCode, 1);
    assert.equal(existsSync(join(p.dir, '.nyitl')), false);
    await deadLock(p);
    const stale = await pauseGoal({ cwd: p.dir });
    assert.equal(stale.exitCode, 1);
    assert.equal(existsSync(join(p.dir, '.nyitl', 'control.json')), false);
  } finally {
    await p.cleanup();
  }
});

test('pause signals a live runner', async () => {
  const p = await project({ scenario: { iterations: [[]] } });
  const got = join(p.dir, '.nyitl', 'tmp', 'got-sigint');
  const ready = join(p.dir, '.nyitl', 'tmp', 'ready');
  const script = `
    const { createStore } = await import(${JSON.stringify(CORE)});
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const store = createStore(process.cwd());
    await store.acquireLock();
    mkdirSync('.nyitl/tmp', { recursive: true });
    process.on('SIGINT', () => { writeFileSync(${JSON.stringify(got)}, 'yes'); process.exit(0); });
    writeFileSync(${JSON.stringify(ready)}, 'ready');
    setTimeout(() => process.exit(9), 20000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: p.dir, stdio: 'ignore' });
  try {
    await waitFor(ready);
    const r = await pauseGoal({ cwd: p.dir });
    assert.equal(r.exitCode, 0, r.message);
    await waitFor(got);
    assert.equal(JSON.parse(await readFile(join(p.dir, '.nyitl', 'control.json'), 'utf8')).command, 'pause');
  } finally {
    child.kill('SIGKILL');
    await p.cleanup();
  }
});

test('resume after pause commits human edits as a manual checkpoint without restoring, keeping stallCount', async () => {
  const p = await project({ budget: { stall_limit: 3 }, scenario: { iterations: [[]] } });
  try {
    await p.write('src/value.txt', 'no');
    await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '1', 'Nyitl-Checkpoint': 'agent' } });
    await stateFor(p, 'paused', { iterations: 1, stallCount: 2, lastFailureSignature: 'none-yet' });
    await p.write('README.md', 'a human edit outside the scope\n');
    const r = await resume(p);
    assert.equal(r.exitCode, 2, r.message);
    const s = await readState(p);
    assert.equal(s.breakerReason, 'stall', 'stallCount went on from 2 to 3');
    const subjects = (await p.git('log', '--format=%s', '-3')).split('\n');
    assert.ok(subjects.includes('chore(nyitl): manual changes during pause SPEC-001'), subjects.join('|'));
    const manual = (await p.git('log', '--format=%H', '--grep=manual changes during pause')).split('\n')[0];
    assert.deepEqual((await commitTrailers(p.dir, manual))['Nyitl-Checkpoint'], ['manual']);
    assert.equal(await p.git('show', 'HEAD:README.md'), 'a human edit outside the scope', 'the human edit is never restored');
  } finally {
    await p.cleanup();
  }
});

test('resume warns when human commits sit on top of checkpoints', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const base = /** @type {string} */ (await headSha(p.dir));
    await p.write('src/value.txt', 'no');
    await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '1', 'Nyitl-Checkpoint': 'agent' } });
    await stateFor(p, 'paused', { iterations: 1, baseSha: base });
    await p.write('src/human.txt', 'human\n');
    await p.git('add', '-A');
    await p.git('commit', '-qm', 'fix: a human commit during the pause');
    const lines = /** @type {string[]} */ ([]);
    const r = await resume(p, {}, lines);
    assert.equal(r.exitCode, 4, r.message);
    assert.ok(lines.some((l) => /human commits/.test(l) && /uncommitted/.test(l)), lines.join('\n'));
  } finally {
    await p.cleanup();
  }
});

test('the first prompt after a pause lists the files changed manually', async () => {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const promptFile = join(probeDir, 'prompt.md');
  const p = await project({ scenario: { iterations: [[{ savePrompt: promptFile }, { write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await stateFor(p, 'paused', { iterations: 1 });
    await p.write('src/manual.txt', 'by hand\n');
    const r = await resume(p);
    assert.equal(r.exitCode, 4, r.message);
    const prompt = await readFile(promptFile, 'utf8');
    assert.ok(prompt.includes('# Manual changes'));
    assert.ok(prompt.includes('src/manual.txt'));
  } finally {
    await p.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  }
});

/**
 * Simulates a crash in the middle of iteration 2: the lock of the dead run,
 * a persisted snapshot, then whatever `agent` does.
 * @param {import('../../helpers/repo.mjs').TestProject} p
 * @param {(p: import('../../helpers/repo.mjs').TestProject) => Promise<void>} agent
 */
async function crashDuringIteration(p, agent) {
  await deadLock(p);
  const s = await stateFor(p, 'running', { iterations: 1 });
  const config = await loadConfig(p.dir);
  const snapshot = await takeSnapshot({ repo: p.dir, store: store(p), config, spec: 'SPEC-001', iteration: 2 });
  await store(p).writeActiveIteration(snapshot);
  await agent(p);
  return { state: s, snapshot };
}

test('resume after a crash treats a dirty tree as agent work using active-iteration.json', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const { snapshot } = await crashDuringIteration(p, async (q) => {
      await q.write('src/agent.txt', 'agent\n');
      await q.git('add', '-A');
      await q.git('commit', '-qm', 'feat: agent commit');
      await q.write('docs/out.txt', 'out of scope\n');
    });
    const lines = /** @type {string[]} */ ([]);
    const r = await resume(p, {}, lines);
    assert.equal(r.exitCode, 4, r.message);
    const log = await p.git('log', '--format=%s', `${snapshot.preIterHead}..HEAD`);
    assert.doesNotMatch(log, /feat: agent commit/);
    assert.equal(await p.exists('docs/out.txt'), false);
    const crash = (await p.git('log', '--all', '--format=%s', '--grep=wip \\[crash\\]')).split('\n')[0];
    assert.equal(crash, 'chore(nyitl): checkpoint SPEC-001 iter 2 wip [crash]');
    assert.equal((await readState(p)).specs['SPEC-001'].iterations >= 3, true);
  } finally {
    await p.cleanup();
  }
});

test('resume after a crash on a clean tree still catches an agent commit', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const { snapshot } = await crashDuringIteration(p, async (q) => {
      await q.write('docs/sneaky.txt', 'committed out of scope\n');
      await q.git('add', '-A');
      await q.git('commit', '-qm', 'feat: sneaky');
    });
    const r = await resume(p);
    assert.equal(r.exitCode, 4, r.message);
    assert.doesNotMatch(await p.git('log', '--format=%s', `${snapshot.preIterHead}..HEAD`), /feat: sneaky/);
    assert.equal(await p.exists('docs/sneaky.txt'), false);
  } finally {
    await p.cleanup();
  }
});

test('crash recovery does not trip the breaker on its own lock takeover', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await crashDuringIteration(p, async () => {});
    const r = await resume(p);
    assert.equal(r.exitCode, 4, r.message);
    assert.equal((await readState(p)).breakerReason, null);
  } finally {
    await p.cleanup();
  }
});

test('a crash between persisting closing and clearing active-iteration.json is not misread as an agent commit', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await crashDuringIteration(p, async (q) => {
      await q.write('src/value.txt', 'ok');
    });
    const preCloseHead = /** @type {string} */ (await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 2 pre-close', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '2', 'Nyitl-Checkpoint': 'agent' } }));
    const s = await readState(p);
    s.closing = { spec: 'SPEC-001', preCloseHead, iteration: 2 };
    await store(p).writeState(s);
    const lines = /** @type {string[]} */ ([]);
    const r = await resume(p, {}, lines);
    assert.equal(r.exitCode, 4, r.message);
    assert.ok(!lines.some((l) => /agent-commit/.test(l)));
    assert.doesNotMatch(await p.git('log', '--all', '--format=%s'), /wip \[crash\]/);
  } finally {
    await p.cleanup();
  }
});

test('resume after a closing crash past git commit moves on to the next spec', async () => {
  const p = await project({
    specs: [
      specText({ id: 'SPEC-001', allow: ['src/one/**'], verifyTest: 'test -f src/one/done' }),
      specText({ id: 'SPEC-002', allow: ['src/two/**'], verifyTest: 'test -f src/two/done', dependsOn: ['SPEC-001'] }),
    ],
    scenario: { iterations: [[{ write: 'src/two/done', content: '2' }]] },
  });
  try {
    await deadLock(p);
    const base = /** @type {string} */ (await headSha(p.dir));
    await p.write('src/one/done', '1');
    const preCloseHead = /** @type {string} */ (await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 1 pre-close', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '1', 'Nyitl-Checkpoint': 'agent' } }));
    await p.git('reset', '-q', '--soft', base);
    await p.write('specs/SPEC-001.md', (await p.read('specs/SPEC-001.md')).replace('status: ready', 'status: built'));
    await p.git('add', '-A');
    await p.git('commit', '-qm', 'feat: demo feature\n\nNyitl-Spec: SPEC-001\nNyitl-Round: 1\nNyitl-Iterations: 1');
    await stateFor(p, 'running', { iterations: 1, baseSha: base }, { closing: { spec: 'SPEC-001', preCloseHead, iteration: 1 } });
    await store(p).writeReceipt(/** @type {any} */ ({ spec: 'SPEC-001', round: 1, iteration: 1, verdict: 'pass', gates: [], violations: [], warnings: [], checkpoint: preCloseHead }));
    const r = await resume(p);
    assert.equal(r.exitCode, 4, r.message);
    assert.match(await p.read('specs/SPEC-002.md'), /^status: built$/m);
    const s = await readState(p);
    assert.equal(s.specs['SPEC-001'].status, 'built');
    assert.equal(s.specs['SPEC-002'].status, 'built');
  } finally {
    await p.cleanup();
  }
});

test('tamper breaker needs --ack-tamper and a clean tree', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await stateFor(p, 'breaker', { iterations: 1, stallCount: 2 }, { breakerReason: 'tamper' });
    const noAck = await resume(p);
    assert.equal(noAck.exitCode, 1);
    assert.match(noAck.message, /--ack-tamper/);
    await p.write('leftover.txt', 'x');
    const dirty = await resume(p, { ackTamper: true });
    assert.equal(dirty.exitCode, 1);
    assert.match(dirty.message, /clean/);
    await rm(join(p.dir, 'leftover.txt'));
    const ok = await resume(p, { ackTamper: true });
    assert.equal(ok.exitCode, 4, ok.message);
  } finally {
    await p.cleanup();
  }
});

test('other breakers reset stallCount, re-read budgets and keep the human spec edit', async () => {
  const p = await project({ budget: { max_iterations: 1 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }], [{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    assert.equal((await runGoal({ cwd: p.dir, log: () => {} })).exitCode, 2);
    assert.equal((await readState(p)).breakerReason, 'max_iterations');
    await p.write('specs/SPEC-001.md', (await p.read('specs/SPEC-001.md')).replace('"max_iterations":1', '"max_iterations":3'));
    const r = await resume(p);
    assert.equal(r.exitCode, 4, r.message);
    assert.match(await p.git('show', 'HEAD:specs/SPEC-001.md'), /"max_iterations":3/);
  } finally {
    await p.cleanup();
  }
  const q = await project({ budget: { max_iterations: 1 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }], [{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    assert.equal((await runGoal({ cwd: q.dir, log: () => {} })).exitCode, 2);
    const r = await resume(q, { maxIterations: 2 });
    assert.equal(r.exitCode, 4, r.message);
    assert.equal((await readState(q)).runOptions.maxIterations, 2);
    assert.equal((await readState(q)).specs['SPEC-001'].stallCount, 0);
  } finally {
    await q.cleanup();
  }
});

test('failed needs a clean tree and retries the spec', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await stateFor(p, 'failed', { iterations: 1 });
    await p.write('stray.txt', 'x');
    const dirty = await resume(p);
    assert.equal(dirty.exitCode, 1);
    await rm(join(p.dir, 'stray.txt'));
    const r = await resume(p);
    assert.equal(r.exitCode, 4, r.message);
  } finally {
    await p.cleanup();
  }
});

test('resume refuses idle, awaiting-verification and done', async () => {
  for (const status of /** @type {const} */ (['idle', 'awaiting-verification', 'done'])) {
    const p = await project({ scenario: { iterations: [[]] } });
    try {
      await stateFor(p, status);
      const r = await resume(p);
      assert.equal(r.exitCode, 1, status);
      assert.match(r.message, /nyitl (run|verify)/, status);
      assert.equal(existsSync(join(p.dir, '.nyitl', 'run.lock')), false);
    } finally {
      await p.cleanup();
    }
  }
  const none = await project({ scenario: { iterations: [[]] } });
  try {
    assert.equal((await resume(none)).exitCode, 1);
  } finally {
    await none.cleanup();
  }
});

test('resume refuses the wrong branch or a baseSha that is not an ancestor', async () => {
  const p = await project({ scenario: { iterations: [[]] } });
  try {
    await stateFor(p, 'paused', {}, { branch: 'nyitl/elsewhere' });
    const wrong = await resume(p);
    assert.equal(wrong.exitCode, 1);
    assert.match(wrong.message, /nyitl\/elsewhere/);
    await stateFor(p, 'paused', { baseSha: '0123456789abcdef0123456789abcdef01234567' });
    const notAncestor = await resume(p);
    assert.equal(notAncestor.exitCode, 1);
    assert.match(notAncestor.message, /ancestor/);
  } finally {
    await p.cleanup();
  }
});

test('runOptions survive pause and resume', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }], [{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const pause = createPauseController();
    const first = await runGoal({ cwd: p.dir, maxIterations: 5, targetSpec: 'SPEC-001', pause, log: (l) => { if (/iteration 1/.test(l)) pause.request(); } });
    assert.equal(first.exitCode, 3, first.message);
    assert.deepEqual((await readState(p)).runOptions, { goalPath: 'specs/GOAL.json', targetSpec: 'SPEC-001', adapter: null, maxIterations: 5, maxUsd: null });
    const r = await resume(p, { maxUsd: 7 });
    assert.equal(r.exitCode, 4, r.message);
    assert.deepEqual((await readState(p)).runOptions, { goalPath: 'specs/GOAL.json', targetSpec: 'SPEC-001', adapter: null, maxIterations: 5, maxUsd: 7 });
  } finally {
    await p.cleanup();
  }
});
