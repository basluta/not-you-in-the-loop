import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, mkdtemp, rm, realpath, mkdir, rename, readdir, symlink, chmod } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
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
import { isCaseInsensitive } from '../../../packages/core/src/gates/scope.mjs';
import { recordVerdict } from '../../../packages/core/src/verification.mjs';
import { loadSpecIndex, loadGoal } from '../../../packages/core/src/spec-index.mjs';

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

test('control.json between two iterations of a spec pauses before the next one', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }], [{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const control = store(p).paths.control;
    const r = await runGoal({ cwd: p.dir, log: (l) => { if (/iteration 1: fail/.test(l)) writeFileSync(control, JSON.stringify({ command: 'pause', at: 'test' })); } });
    assert.equal(r.exitCode, 3, r.message);
    const s = await readState(p);
    assert.equal(s.status, 'paused');
    assert.equal(s.currentSpec, 'SPEC-001');
    assert.equal(s.specs['SPEC-001'].iterations, 1);
    assert.match(await p.git('log', '-1', '--format=%s'), /^chore\(nyitl\): checkpoint SPEC-001 iter 1 fail/);
    assert.equal(await p.git('show', 'HEAD:src/value.txt'), 'no', 'iteration 2 never ran');
    assert.equal(existsSync(control), false);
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
    // As `nyitl pause` does it: control.json first, then the signal.
    timer = setInterval(() => {
      if (existsSync(join(p.dir, 'docs/out.txt')) && !pause.requested) {
        writeFileSync(store(p).paths.control, JSON.stringify({ command: 'pause', at: 'test' }));
        pause.request();
      }
    }, 50);
    const r = await runGoal({ cwd: p.dir, pause, log: () => {} });
    assert.equal(r.exitCode, 3, r.message);
    assert.equal(existsSync(store(p).paths.control), false, 'the command is consumed, and was never taken for tamper');
    assert.equal(await p.exists('docs/out.txt'), false);
    assert.equal(await p.git('log', '-1', '--format=%s'), 'chore(nyitl): checkpoint SPEC-001 iter 2 wip [paused]');
    assert.equal(await p.git('show', 'HEAD:src/value.txt'), 'half', 'in-scope work is kept in the wip checkpoint');
    assert.equal(JSON.parse(await readFile(join(store(p).paths.receipts('SPEC-001'), '0002.json'), 'utf8')).verdict, 'paused');
    assert.equal(JSON.parse(await readFile(store(p).paths.lastReceipt, 'utf8')).iteration, 1);
    assert.equal((await readState(p)).status, 'paused');
    assert.deepEqual([(await readState(p)).specs['SPEC-001'].iterations, (await readState(p)).totals.iterations], [2, 2], 'a paused iteration still counts');
    assert.equal(existsSync(join(p.dir, '.nyitl', 'run.lock')), false);
  } finally {
    clearInterval(timer);
    await p.cleanup();
  }
});

test('control.json written during an iteration is not tamper and is consumed by the pause', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'half' }, { sleepMs: 10000 }]] } });
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  try {
    const pause = createPauseController();
    timer = setInterval(() => {
      if (existsSync(join(p.dir, 'src/value.txt')) && !pause.requested) {
        writeFileSync(store(p).paths.control, JSON.stringify({ command: 'pause', at: 'test' }));
        pause.request();
      }
    }, 50);
    const r = await runGoal({ cwd: p.dir, pause, log: () => {} });
    assert.equal(r.exitCode, 3, r.message);
    const receipt = JSON.parse(await readFile(join(store(p).paths.receipts('SPEC-001'), '0001.json'), 'utf8'));
    assert.equal(receipt.verdict, 'paused');
    assert.deepEqual(receipt.violations, []);
    assert.equal(receipt.gates.find((/** @type {any} */ g) => g.name === 'scope')?.status, 'pass');
    assert.equal(existsSync(store(p).paths.control), false);
  } finally {
    clearInterval(timer);
    await p.cleanup();
  }
});

test('a second request during a critical section is deferred', async () => {
  const pause = createPauseController();
  let aborts = 0;
  pause.signal.addEventListener('abort', () => aborts++);
  /** @type {boolean[]} */
  const seen = [];
  await pause.critical(async () => {
    pause.request();
    await pause.critical(async () => {
      pause.request();
    });
    seen.push(pause.signal.aborted);
  });
  assert.deepEqual(seen, [false], 'the abort waits for the outermost critical section');
  assert.equal(pause.signal.aborted, true);
  assert.equal(aborts, 1);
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

/** Signalling pid 1 fails with EPERM only for a non-root user who does not own it. */
async function pid1IsForeign() {
  if (typeof process.getuid !== 'function' || process.getuid() === 0) return false;
  if (process.platform === 'darwin') return true;
  try {
    const status = await readFile('/proc/1/status', 'utf8');
    return Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) !== process.getuid();
  } catch {
    return false;
  }
}

test('pause removes control.json when the runner cannot be signalled', { skip: !(await pid1IsForeign()) && 'pid 1 could be signalled here' }, async () => {
  const p = await project({ scenario: { iterations: [[]] } });
  try {
    await mkdir(join(p.dir, '.nyitl'), { recursive: true });
    await writeFile(join(p.dir, '.nyitl', 'run.lock'), JSON.stringify({ pid: 1, startedAt: 'foreign' }));
    const r = await pauseGoal({ cwd: p.dir });
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /cannot signal/);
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
    assert.equal(s.specs['SPEC-001'].iterations, 2, 'the stall tripped on the first resumed iteration');
    assert.equal(s.specs['SPEC-001'].stallCount, 3);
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

test('only the first prompt after a pause lists the files changed manually, committed and merged ones included', async () => {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const first = join(probeDir, 'first.md');
  const second = join(probeDir, 'second.md');
  const p = await project({ scenario: { iterations: [[{ savePrompt: first }, { write: 'src/value.txt', content: 'still no' }], [{ savePrompt: second }, { write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const base = /** @type {string} */ (await headSha(p.dir));
    await p.write('src/value.txt', 'no');
    await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '1', 'Nyitl-Checkpoint': 'agent' } });
    await stateFor(p, 'paused', { iterations: 1, baseSha: base });
    await p.git('switch', '-q', '-c', 'side');
    await p.write('src/side.txt', 'side\n');
    await p.git('add', '-A');
    await p.git('commit', '-qm', 'feat: side work');
    await p.git('switch', '-q', 'main');
    await p.git('merge', '-q', '--no-ff', '--no-commit', 'side');
    await p.write('src/merge-only.txt', 'resolved in the merge\n');
    await p.git('add', '-A');
    await p.git('commit', '-qm', 'merge side');
    await p.write('src/manual.txt', 'by hand\n');
    const r = await resume(p);
    assert.equal(r.exitCode, 4, r.message);
    const prompt = await readFile(first, 'utf8');
    assert.ok(prompt.includes('# Manual changes'));
    const section = prompt.split('# Manual changes')[1].split('\n# ')[0];
    for (const f of ['src/manual.txt', 'src/side.txt', 'src/merge-only.txt']) assert.ok(section.includes(f), f);
    assert.ok(!section.includes('src/value.txt'), 'agent checkpoints are not manual changes');
    assert.ok(!(await readFile(second, 'utf8')).includes('# Manual changes'), 'the second resumed iteration has none');
  } finally {
    await p.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  }
});

test('resume after a failure or a tamper breaker passes human commits as manual changes', async () => {
  for (const [status, extra, o] of /** @type {const} */ ([['failed', {}, {}], ['breaker', { breakerReason: 'tamper' }, { ackTamper: true }]])) {
    const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
    const promptFile = join(probeDir, 'prompt.md');
    const p = await project({ scenario: { iterations: [[{ savePrompt: promptFile }, { write: 'src/value.txt', content: 'ok' }]] } });
    try {
      const base = /** @type {string} */ (await headSha(p.dir));
      await p.write('src/value.txt', 'no');
      await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '1', 'Nyitl-Checkpoint': 'agent' } });
      await stateFor(p, status, { iterations: 1, baseSha: base }, extra);
      await p.write('src/fix.txt', 'a human fix\n');
      await p.git('add', '-A');
      await p.git('commit', '-qm', 'fix: a human fix');
      const lines = /** @type {string[]} */ ([]);
      const r = await resume(p, o, lines);
      assert.equal(r.exitCode, 4, `${status}: ${r.message}`);
      const prompt = await readFile(promptFile, 'utf8');
      assert.ok(prompt.includes('# Manual changes') && prompt.includes('src/fix.txt'), status);
      assert.ok(lines.some((l) => /human commits/.test(l)), `${status}: ${lines.join('\n')}`);
    } finally {
      await p.cleanup();
      await rm(probeDir, { recursive: true, force: true });
    }
  }
});

test('resume between specs wraps human edits into a manual checkpoint and starts the next spec', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await stateFor(p, 'paused', { baseSha: null }, { currentSpec: null });
    await p.write('README.md', 'a human edit between specs\n');
    const r = await resume(p);
    assert.equal(r.exitCode, 4, r.message);
    const manual = (await p.git('log', '--format=%H', '--grep=manual changes during pause')).split('\n')[0];
    assert.ok(manual, 'a manual checkpoint exists');
    assert.equal(await p.git('log', '-1', '--format=%s', manual), 'chore(nyitl): manual changes during pause');
    assert.deepEqual({ ...(await commitTrailers(p.dir, manual)) }, { 'Nyitl-Checkpoint': ['manual'] });
    assert.equal(await p.git('show', 'HEAD:README.md'), 'a human edit between specs', 'the human edit is never restored');
    assert.equal(await p.git('rev-parse', 'HEAD^'), manual, 'the spec starts after the manual checkpoint');
  } finally {
    await p.cleanup();
  }
  const clean = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await stateFor(clean, 'paused', { baseSha: null }, { currentSpec: null });
    const r = await resume(clean);
    assert.equal(r.exitCode, 4, r.message);
    assert.doesNotMatch(await clean.git('log', '--format=%s'), /manual changes/);
  } finally {
    await clean.cleanup();
  }
});

test('resume checks the stored status again under the lock', async () => {
  for (const [changed, expected] of /** @type {const} */ ([[{ status: 'awaiting-verification' }, /nyitl verify/], [{ goalId: 'GOAL-other' }, /changed/]])) {
    const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
    try {
      const head = /** @type {string} */ (await headSha(p.dir));
      await stateFor(p, 'paused', {}, { verifying: { spec: 'SPEC-001', round: 1, verdict: 'pass', note: 'n', by: 'h', reopened: [], preVerifyHead: head } });
      /** @type {import('../../../packages/core/src/startup.mjs').ReconcileVerifying} */
      const reconcileVerifying = async ({ store: st, state }) => {
        Object.assign(state, { verifying: null }, changed);
        await st.writeState(state);
        return 'replayed';
      };
      const r = await resume(p, { deps: { reconcileVerifying } });
      assert.equal(r.exitCode, 1, r.message);
      assert.match(r.message, expected);
      assert.equal(await headSha(p.dir), head);
      assert.deepEqual({ status: (await readState(p)).status }, { status: changed.status ?? 'paused' });
    } finally {
      await p.cleanup();
    }
  }
});

test('resume validates CLI budgets before touching git or the state', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await stateFor(p, 'paused', { iterations: 1 });
    await p.write('src/manual.txt', 'by hand\n');
    const head = await headSha(p.dir);
    const bad = await resume(p, { maxIterations: 0 });
    assert.equal(bad.exitCode, 1);
    assert.match(bad.message, /--max-iterations/);
    assert.equal(await headSha(p.dir), head, 'no manual checkpoint before validation');
    assert.match(await p.git('status', '--porcelain', '--untracked-files=all'), /src\/manual\.txt/);
    await stateFor(p, 'paused', { baseSha: null }, { currentSpec: null });
    const between = await resume(p, { maxIterations: 1.5 });
    assert.equal(between.exitCode, 1);
    const s = await readState(p);
    assert.equal(s.status, 'paused');
    assert.equal(s.runOptions.maxIterations, null);
    assert.equal(await headSha(p.dir), head);
  } finally {
    await p.cleanup();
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
  const s = await stateFor(p, 'running', { iterations: 1 }, { totals: { iterations: 1, tokens: 0, costUsd: 0 } });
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
    const crash = await p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-2');
    assert.equal(await p.git('log', '-1', '--format=%s', crash), 'chore(nyitl): checkpoint SPEC-001 iter 2 wip [crash]');
    assert.deepEqual({ ...(await commitTrailers(p.dir, crash)) }, { 'Nyitl-Spec': ['SPEC-001'], 'Nyitl-Iteration': ['2'], 'Nyitl-Checkpoint': ['agent'] });
    assert.equal(await p.git('show', `${crash}:src/agent.txt`), 'agent', 'in-scope agent work survives');
    const s = await readState(p);
    assert.equal(s.specs['SPEC-001'].iterations, 3);
    assert.equal(s.totals.iterations, 3, 'the recovered iteration is counted in the goal totals too');
  } finally {
    await p.cleanup();
  }
});

test('a crash before the snapshot checkpoints a dirty tree as the next iteration', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await deadLock(p);
    const base = /** @type {string} */ (await headSha(p.dir));
    await p.write('src/value.txt', 'no');
    const iter1 = /** @type {string} */ (await checkpointCommit(p.dir, { message: 'chore(nyitl): checkpoint SPEC-001 iter 1 fail [test]', trailers: { 'Nyitl-Spec': 'SPEC-001', 'Nyitl-Iteration': '1', 'Nyitl-Checkpoint': 'agent' } }));
    await p.git('update-ref', 'refs/nyitl/checkpoints/SPEC-001/iter-1', iter1);
    await stateFor(p, 'running', { iterations: 1, baseSha: base }, { totals: { iterations: 1, tokens: 0, costUsd: 0 } });
    await p.write('src/left.txt', 'left behind\n');
    const r = await resume(p);
    assert.equal(r.exitCode, 4, r.message);
    assert.equal(await p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-1'), iter1, 'a finished iteration keeps its ref');
    const crash = await p.git('rev-parse', 'refs/nyitl/checkpoints/SPEC-001/iter-2');
    assert.equal(await p.git('log', '-1', '--format=%s', crash), 'chore(nyitl): checkpoint SPEC-001 iter 2 wip [crash]');
    const s = await readState(p);
    assert.equal(s.specs['SPEC-001'].iterations, 3);
    assert.equal(s.totals.iterations, 3);
  } finally {
    await p.cleanup();
  }
});

test('a tamper found during crash recovery stops with exit 2 and drops the stale snapshot', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await crashDuringIteration(p, async (q) => {
      await q.git('config', 'nyitl.probe', 'tampered');
    });
    const r = await resume(p, { maxIterations: 5 });
    assert.equal(r.exitCode, 2, r.message);
    assert.match(r.message, /git-config/);
    const s = await readState(p);
    assert.equal(s.status, 'breaker');
    assert.equal(s.breakerReason, 'tamper');
    assert.equal(s.runOptions.maxIterations, null, 'CLI overrides wait until the run goes on');
    assert.equal(existsSync(store(p).paths.activeIteration), false);
    const acked = await resume(p, { ackTamper: true });
    assert.equal(acked.exitCode, 4, acked.message);
  } finally {
    await p.cleanup();
  }
});

test('crash recovery validates CLI budgets before recovering anything', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await crashDuringIteration(p, async (q) => {
      await q.write('src/agent.txt', 'agent\n');
    });
    const head = await headSha(p.dir);
    const r = await resume(p, { maxUsd: -1 });
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /--max-usd/);
    assert.equal(existsSync(store(p).paths.activeIteration), true, 'the snapshot is still there for the next resume');
    assert.equal(await headSha(p.dir), head);
    assert.doesNotMatch(await p.git('log', '--all', '--format=%s'), /wip \[crash\]/);
    const s = await readState(p);
    assert.equal(s.status, 'running');
    assert.equal(s.specs['SPEC-001'].iterations, 1);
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
    const r = await resume(p, { maxIterations: 5, maxUsd: 9 });
    assert.equal(r.exitCode, 4, r.message);
    const s = await readState(p);
    assert.equal(s.breakerReason, null);
    assert.equal(s.runOptions.maxIterations, 5, 'CLI overrides do not upset the tamper check of state.json');
    assert.equal(s.runOptions.maxUsd, 9);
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

test('resume refuses while a git merge is in progress, before any manual checkpoint', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await stateFor(p, 'paused');
    const head = await headSha(p.dir);
    await writeFile(join(p.dir, '.git', 'MERGE_HEAD'), `${head}\n`);
    await p.write('src/human.txt', 'a pause-time edit\n');
    const r = await resume(p);
    assert.equal(r.exitCode, 1, r.message);
    assert.match(r.message, /git operation is in progress \(MERGE_HEAD\)/);
    assert.equal(await headSha(p.dir), head, 'no checkpoint concluded the merge');
    assert.equal(existsSync(join(p.dir, '.git', 'MERGE_HEAD')), true);
  } finally {
    await p.cleanup();
  }
});

test('after a crash, resume refuses a git operation in progress unless the iteration snapshot can blame it', async () => {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const ran = join(probeDir, 'builder-ran');
  const scenario = { iterations: [[{ write: ran, content: 'x' }, { write: 'src/value.txt', content: 'ok' }]] };
  try {
    // A crash during closure, before its commit: the rollback would reset the merge away.
    const closing = await project({ scenario });
    try {
      // Closure persists `closing` before it deletes the snapshot: a crash between leaves both.
      await crashDuringIteration(closing, async () => {});
      const head = /** @type {string} */ (await headSha(closing.dir));
      const s = await readState(closing);
      s.closing = { spec: 'SPEC-001', preCloseHead: head, iteration: 2 };
      await store(closing).writeState(s);
      assert.notEqual(await store(closing).readActiveIteration(), null);
      await writeFile(join(closing.dir, '.git', 'MERGE_HEAD'), `${head}\n`);
      const r = await resume(closing);
      assert.equal(r.exitCode, 1, r.message);
      assert.match(r.message, /git operation is in progress \(MERGE_HEAD\)/);
      assert.equal(existsSync(join(closing.dir, '.git', 'MERGE_HEAD')), true, 'the merge is left for the human');
      assert.notEqual((await readState(closing)).closing, null);
    } finally {
      await closing.cleanup();
    }
    // A crash between iterations: no snapshot, so the builder would run before anything noticed.
    const between = await project({ scenario });
    try {
      await deadLock(between);
      await stateFor(between, 'running', { iterations: 1 });
      await writeFile(join(between.dir, '.git', 'MERGE_HEAD'), `${await headSha(between.dir)}\n`);
      const r = await resume(between);
      assert.equal(r.exitCode, 1, r.message);
      assert.match(r.message, /git operation is in progress/);
      assert.equal(existsSync(ran), false, 'the builder never ran');
    } finally {
      await between.cleanup();
    }
    // A crash mid-iteration, on a clean tree: the snapshot shows the agent left it, so it is tamper.
    const mid = await project({ scenario });
    try {
      await crashDuringIteration(mid, async (q) => writeFile(join(q.dir, '.git', 'MERGE_HEAD'), `${await headSha(q.dir)}\n`));
      const r = await resume(mid);
      assert.equal(r.exitCode, 2, r.message);
      assert.match(r.message, /in-progress:MERGE_HEAD/);
      assert.equal(existsSync(ran), false, 'the builder never ran');
    } finally {
      await mid.cleanup();
    }
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
});

test('resume deletes a stale control.json instead of pausing again', async () => {
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await stateFor(p, 'paused');
    await store(p).writeControl('pause');
    const r = await resume(p);
    assert.equal(r.exitCode, 4, r.message);
    assert.equal(existsSync(store(p).paths.control), false);
  } finally {
    await p.cleanup();
  }
});

test('resuming any breaker resets stallCount', async () => {
  for (const [reason, o] of /** @type {const} */ ([['stall', {}], ['tamper', { ackTamper: true }], ['max_iterations', {}], ['max_usd', {}], ['max_tokens', {}]])) {
    const p = await project({ budget: { stall_limit: 2 }, scenario: { iterations: [[], [{ write: 'src/value.txt', content: 'ok' }]] } });
    try {
      await stateFor(p, 'breaker', { iterations: 1, stallCount: 2 }, { breakerReason: reason });
      const r = await resume(p, o);
      assert.equal(r.exitCode, 4, `${reason}: ${r.message}`);
      assert.equal((await readState(p)).specs['SPEC-001'].iterations, 3, 'one stalled iteration did not trip a limit of 2');
    } finally {
      await p.cleanup();
    }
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

/**
 * Rewrites the committed nyitl.config.mjs with extra source: `header` goes on
 * top, `fields` into the exported object; then commits it.
 * @param {import('../../helpers/repo.mjs').TestProject} p
 * @param {string} header
 * @param {string} fields
 */
async function extendConfig(p, header, fields) {
  const text = await p.read('nyitl.config.mjs');
  await p.write('nyitl.config.mjs', `${header}\n${text.replace(/\n};\s*$/, `,\n  ${fields}\n};\n`)}`);
  await p.git('commit', '-qam', 'chore: config hooks');
}

/** @param {import('../../helpers/repo.mjs').TestProject} p @param {string} body */
async function commitMsgHook(p, body) {
  const hook = join(p.dir, '.git', 'hooks', 'commit-msg');
  await mkdir(join(p.dir, '.git', 'hooks'), { recursive: true });
  await writeFile(hook, body);
  await chmod(hook, 0o755);
}

test('crash recovery restores a builder-edited config, goal and spec before reading them', async () => {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const marker = join(probeDir, 'config-ran');
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const goal = await p.read('specs/GOAL.json');
    const spec = await p.read('specs/SPEC-001.md');
    await crashDuringIteration(p, async (q) => {
      await q.write('nyitl.config.mjs', `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n${await q.read('nyitl.config.mjs')}`);
      await q.write('specs/SPEC-001.md', spec.replace('["src/**"]', '["**"]'));
      await q.write('specs/GOAL.json', '{ "id": ');
      await q.write('specs/SPEC-099.md', 'not a spec');
      await q.write('docs/out.txt', 'out of scope\n');
    });
    const lines = /** @type {string[]} */ ([]);
    const r = await resume(p, {}, lines);
    assert.equal(r.exitCode, 4, r.message);
    assert.equal(existsSync(marker), false, 'the edited config never ran');
    assert.equal(await p.read('specs/GOAL.json'), goal);
    assert.equal(await p.exists('specs/SPEC-099.md'), false);
    assert.equal(await p.exists('docs/out.txt'), false, 'Scope used the trusted spec');
    const restored = lines.find((l) => l.startsWith('crash recovery restored: ')) ?? '';
    for (const path of ['nyitl.config.mjs', 'specs/GOAL.json', 'specs/SPEC-001.md', 'specs/SPEC-099.md']) assert.ok(restored.includes(`${path} [global-deny]`), `${path}: ${restored}`);
  } finally {
    await p.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  }
});

test('crash recovery sees a case-only rename of a locked file', { skip: process.platform !== 'darwin' && process.platform !== 'win32' && 'needs a case-insensitive filesystem' }, async () => {
  const p = await makeProject({ specs: [specText({ allow: ['src/**'], locked: ['src/locked.txt'], verifyTest: OK })], files: { 'src/locked.txt': 'locked\n' }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    if (!(await isCaseInsensitive(p.dir))) return;
    await crashDuringIteration(p, async (q) => {
      await rename(join(q.dir, 'src', 'locked.txt'), join(q.dir, 'src', 'LOCKED.txt'));
    });
    const lines = /** @type {string[]} */ ([]);
    const r = await resume(p, {}, lines);
    assert.equal(r.exitCode, 4, r.message);
    assert.ok(lines.some((l) => /^crash recovery restored: .*\[locked\]/.test(l)), lines.join('\n'));
    assert.ok((await readdir(join(p.dir, 'src'))).includes('locked.txt'));
  } finally {
    await p.cleanup();
  }
});

test('resume preflights the closure message before the builder runs again', async () => {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const started = join(probeDir, 'started');
  const p = await project({ scenario: { iterations: [[{ savePrompt: started }, { write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await stateFor(p, 'paused', { iterations: 1 });
    await commitMsgHook(p, '#!/bin/sh\necho "subject rejected" >&2\nexit 1\n');
    const r = await resume(p);
    assert.equal(r.exitCode, 1);
    assert.match(r.message, /commit-msg rejects the closure message[\s\S]*subject rejected/);
    assert.equal(existsSync(started), false, 'no builder iteration was spent');
    assert.equal((await readState(p)).status, 'failed');
  } finally {
    await p.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  }
});

test('onBreaker runs on a crash-recovery tamper and its exception lands in the receipt', async () => {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const marker = join(probeDir, 'breaker');
  const p = await project({ scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    await extendConfig(p, "import { writeFileSync } from 'node:fs';", `hooks: { onBreaker(ctx, reason) { writeFileSync(${JSON.stringify(marker)}, String(reason)); } }`);
    await crashDuringIteration(p, async (q) => {
      await q.git('config', 'nyitl.probe', 'tampered');
    });
    assert.equal((await resume(p)).exitCode, 2);
    assert.equal(await readFile(marker, 'utf8'), 'tamper');
  } finally {
    await p.cleanup();
  }
  const q = await project({ budget: { max_iterations: 1 }, scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }]] } });
  try {
    await extendConfig(q, '', "hooks: { onBreaker() { throw new Error('boom'); } }");
    const lines = /** @type {string[]} */ ([]);
    assert.equal((await runGoal({ cwd: q.dir, log: (l) => lines.push(l) })).exitCode, 2);
    const receipt = JSON.parse(await readFile(join(store(q).paths.receipts('SPEC-001'), '0001.json'), 'utf8'));
    assert.ok(receipt.warnings.includes('hook onBreaker failed: boom'), receipt.warnings.join('; '));
    assert.ok(lines.some((l) => /onBreaker failed: boom/.test(l)));
  } finally {
    await q.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  }
});

test('a run of another goal first replays a verdict that crashed after its commit', async () => {
  const p = await makeProject({
    specs: [specText({ id: 'SPEC-001', status: 'built', allow: ['src/one/**'] }), specText({ id: 'SPEC-002', allow: ['src/**'], verifyTest: OK })],
    goal: { id: 'GOAL-test', specs: ['SPEC-001'] },
    files: { 'specs/GOAL-2.json': `${JSON.stringify({ id: 'GOAL-2', specs: ['SPEC-002'] })}\n` },
    scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] },
  });
  try {
    const s = await stateFor(p, 'awaiting-verification', { status: 'built' }, { currentSpec: null });
    const config = await loadConfig(p.dir);
    const crashing = { ...store(p), writeVerificationReceipt: async () => { throw new Error('crash after the commit'); } };
    await assert.rejects(recordVerdict({
      repo: p.dir, store: crashing, config, state: s, index: await loadSpecIndex(p.dir, 'specs'), goal: await loadGoal(p.dir, 'specs/GOAL.json'),
      specId: 'SPEC-001', verdict: 'pass', note: '', by: 'Test User <test@example.com>',
    }), /crash after the commit/);
    const r = await runGoal({ cwd: p.dir, goalPath: 'specs/GOAL-2.json', log: () => {} });
    assert.equal(r.exitCode, 4, r.message);
    assert.ok(existsSync(join(store(p).paths.receipts('SPEC-001'), 'verification-1.json')), 'the verdict was replayed');
    assert.equal((await readState(p)).goalId, 'GOAL-2');
  } finally {
    await p.cleanup();
  }
});

test('an absolute --goal through a symlink resolves inside the repository; one outside is refused', async () => {
  const p = await project({ scenario: { iterations: [[]] } });
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-link-')));
  try {
    const link = join(outside, 'repo');
    await symlink(p.dir, link);
    const via = await runGoal({ cwd: p.dir, goalPath: join(link, 'specs', 'GOAL.json'), dryRun: true });
    assert.equal(via.exitCode, 0, via.message);
    assert.match(via.message, /^goal GOAL-test \(specs\/GOAL\.json\)/);
    await writeFile(join(outside, 'GOAL.json'), await p.read('specs/GOAL.json'));
    const out = await runGoal({ cwd: p.dir, goalPath: join(outside, 'GOAL.json'), dryRun: true });
    assert.equal(out.exitCode, 1);
    assert.match(out.message, /inside the repository/);
  } finally {
    await p.cleanup();
    await rm(outside, { recursive: true, force: true });
  }
});
