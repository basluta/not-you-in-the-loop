import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath, readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { writeFileAtomic, writeJsonAtomic, readJsonOrNull } from '../../../packages/core/src/fs-atomic.mjs';
import { createStore, newSpecState, newState, LockHeldError, isPidAlive } from '../../../packages/core/src/state-store.mjs';

/** @param {(dir: string) => Promise<void>} fn */
async function inTempDir(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-store-')));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * @param {Partial<import('../../../packages/core/src/types.mjs').Receipt>} o
 * @returns {import('../../../packages/core/src/types.mjs').Receipt}
 */
const receipt = (o) => ({
  spec: 'SPEC-001', round: 1, iteration: 1, startedAt: 't0', endedAt: 't1',
  builder: { adapter: 'command', exitCode: 0, timedOut: false, usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null } },
  diff: { files: [], insertions: 0, deletions: 0, treeHash: 'x' },
  violations: [], gates: [], failureSignature: null, verdict: 'fail', checkpoint: null, warnings: [],
  ...o,
});

test('atomic write leaves no temp file and replaces content', async () => {
  await inTempDir(async (dir) => {
    const file = join(dir, 'nested', 'a.json');
    await writeJsonAtomic(file, { a: 1 });
    assert.deepEqual(await readJsonOrNull(file), { a: 1 });
    await writeFileAtomic(file, '{"a":2}\n');
    assert.equal(await readFile(file, 'utf8'), '{"a":2}\n');
    assert.deepEqual(await readdir(join(dir, 'nested')), ['a.json']);
    assert.equal(await readJsonOrNull(join(dir, 'missing.json')), null);
  });
});

test('new spec state starts at round 1', () => {
  assert.deepEqual(newSpecState(), {
    status: 'ready', round: 1, roundStart: { iterations: 0, tokens: 0, costUsd: 0 }, baseSha: null,
    iterations: 0, tokens: 0, costUsd: 0, roundNullUsage: { tokens: 0, costUsd: 0 },
    stallCount: 0, lastFailureSignature: null, reopenFeedback: [], builtCommit: null,
  });
  const runOptions = { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null };
  const s = newState({ goalId: 'GOAL-1', branch: 'nyitl/GOAL-1', runOptions });
  assert.equal(s.version, 1);
  assert.equal(s.status, 'running');
  assert.equal(s.mode, 'autonomous');
  assert.equal(s.closing, null);
  assert.equal(s.verifying, null);
  assert.equal(s.currentSpec, null);
  assert.deepEqual(s.specs, {});
  assert.deepEqual(s.totals, { iterations: 0, tokens: 0, costUsd: 0 });
  assert.deepEqual(s.runOptions, runOptions);
});

test('state round-trips through the store', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    assert.equal(store.paths.dir, join(dir, '.nyitl'));
    assert.equal(await store.readState(), null);
    const s = newState({ goalId: 'G', branch: 'b', runOptions: { goalPath: 'g', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null } });
    s.specs['SPEC-001'] = newSpecState();
    await store.writeState(s);
    assert.deepEqual(await store.readState(), s);
  });
});

test('lock is exclusive while the holder lives', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    const lock = await store.acquireLock();
    assert.equal(lock.staleTakeover, false);
    assert.equal((await store.readLock())?.pid, process.pid);
    await assert.rejects(createStore(dir).acquireLock(), (/** @type {any} */ e) => e instanceof LockHeldError && e.pid === process.pid);
    await lock.release();
  });
});

test('stale lock of a dead pid is taken over', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    assert.equal(isPidAlive(2147483646), false);
    assert.equal(isPidAlive(process.pid), true);
    await mkdir(store.paths.dir, { recursive: true });
    await writeFile(store.paths.lock, JSON.stringify({ pid: 2147483646, startedAt: 'long ago' }));
    const lock = await store.acquireLock();
    assert.equal(lock.staleTakeover, true);
    assert.equal((await store.readLock())?.pid, process.pid);
    await lock.release();
  });
});

test('release removes the lock', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    const lock = await store.acquireLock();
    await lock.release();
    assert.equal(existsSync(store.paths.lock), false);
    const again = await store.acquireLock();
    assert.equal(again.staleTakeover, false);
    await again.release();
  });
});

test('control.json is consumed once', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    assert.equal(await store.consumeControl(), null);
    await store.writeControl('pause');
    const c = await store.consumeControl();
    assert.equal(c?.command, 'pause');
    assert.equal(typeof c?.at, 'string');
    assert.equal(await store.consumeControl(), null);
    assert.equal(existsSync(store.paths.control), false);
    await store.writeControl('pause');
    await store.deleteControl();
    assert.equal(await store.consumeControl(), null);
  });
});

test('paused receipts never become last-receipt', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    const p1 = await store.writeReceipt(receipt({ iteration: 1, verdict: 'fail' }));
    assert.equal(p1, join(store.paths.receipts('SPEC-001'), '0001.json'));
    await store.writeReceipt(receipt({ iteration: 2, verdict: 'paused' }));
    assert.equal((await readJsonOrNull(store.paths.lastReceipt))?.iteration, 1);
    assert.equal((await readJsonOrNull(join(store.paths.receipts('SPEC-001'), '0002.json')))?.verdict, 'paused');
  });
});

test('latestMachineReceipt filters by round and skips paused', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    assert.equal(await store.latestMachineReceipt('SPEC-001', 1), null);
    await store.writeReceipt(receipt({ iteration: 1, round: 1, verdict: 'fail' }));
    await store.writeReceipt(receipt({ iteration: 2, round: 1, verdict: 'fail', failureSignature: 'second' }));
    await store.writeReceipt(receipt({ iteration: 3, round: 1, verdict: 'paused' }));
    await store.writeReceipt(receipt({ iteration: 9, round: 2, verdict: 'fail' }));
    await store.writeReceipt(receipt({ iteration: 10, round: 2, verdict: 'paused' }));
    await store.writeVerificationReceipt({ spec: 'SPEC-001', kind: 'human-verification', round: 1, verdict: 'fail', note: 'n', by: 'b', at: 'a', commit: 'c', reopened: [], warnings: [] });
    const r1 = await store.latestMachineReceipt('SPEC-001', 1);
    assert.equal(r1?.iteration, 2);
    assert.equal(r1?.failureSignature, 'second');
    assert.equal((await store.latestMachineReceipt('SPEC-001', 2))?.iteration, 9);
    assert.equal(await store.latestMachineReceipt('SPEC-001', 3), null);
  });
});

test('verification receipts are named by round and rewriting is idempotent', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    /** @type {import('../../../packages/core/src/types.mjs').VerificationReceipt} */
    const v = { spec: 'SPEC-001', kind: 'human-verification', round: 2, verdict: 'pass', note: '', by: 'Ann <a@x>', at: 't', commit: 'abc', reopened: [], warnings: [] };
    const p = await store.writeVerificationReceipt(v);
    assert.equal(p, join(store.paths.receipts('SPEC-001'), 'verification-2.json'));
    await store.writeVerificationReceipt(v);
    assert.deepEqual(await readdir(store.paths.receipts('SPEC-001')), ['verification-2.json']);
    assert.deepEqual(await readJsonOrNull(p), v);
    assert.equal(existsSync(store.paths.lastReceipt), false);
  });
});

test('active iteration round-trips and clears', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    assert.equal(await store.readActiveIteration(), null);
    /** @type {import('../../../packages/core/src/types.mjs').Snapshot} */
    const snap = { spec: 'SPEC-001', iteration: 3, preIterHead: 'abc', branch: 'nyitl/G', inProgress: [], fingerprints: { nyitl: { 'state.json': 'h' } }, stateCopy: '{}' };
    await store.writeActiveIteration(snap);
    assert.deepEqual(await store.readActiveIteration(), snap);
    await store.clearActiveIteration();
    assert.equal(await store.readActiveIteration(), null);
    await store.clearActiveIteration();
  });
});

test('isPidAlive: EPERM is alive, non-positive and out-of-range pids are not', () => {
  assert.equal(isPidAlive(1), true, 'pid 1 belongs to root: EPERM means alive');
  // 2 ** 31 and 2 ** 32 - 1 wrap to negative pids in kill(2): -1 would signal every process.
  for (const pid of [0, -1, 2 ** 31, 2 ** 32 - 1, 2 ** 32, 1.5, Number.NaN]) assert.equal(isPidAlive(pid), false, String(pid));
});

test('a corrupt, empty or out-of-range lock is taken over without leftovers', async () => {
  for (const content of ['', 'not json', '{"pid":0}', '{"pid":-1}', '{"pid":4294967296}']) {
    await inTempDir(async (dir) => {
      const store = createStore(dir);
      await mkdir(store.paths.dir, { recursive: true });
      await writeFile(store.paths.lock, content);
      const lock = await store.acquireLock();
      assert.equal(lock.staleTakeover, true, JSON.stringify(content));
      assert.equal((await store.readLock())?.pid, process.pid);
      assert.deepEqual(await readdir(store.paths.dir), ['run.lock']);
      await lock.release();
    });
  }
});

test('an unreadable lock is an error, not a stale lock', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    await mkdir(store.paths.lock, { recursive: true });
    await assert.rejects(store.acquireLock(), (/** @type {any} */ e) => !(e instanceof LockHeldError) && e.code === 'EISDIR');
  });
});

test('release is idempotent and never deletes another acquisition', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    const first = await store.acquireLock();
    await first.release();
    const second = await store.acquireLock();
    await first.release();
    assert.equal(existsSync(store.paths.lock), true, 'a stale release handle must not remove the new lock');
    await writeFile(store.paths.lock, JSON.stringify({ pid: process.pid + 1, startedAt: 'x', token: 'other' }));
    await second.release();
    assert.equal(existsSync(store.paths.lock), true, 'a lock owned by someone else is left alone');
  });
});

test('concurrent acquisitions: exactly one wins', async () => {
  await inTempDir(async (dir) => {
    await mkdir(join(dir, '.nyitl'), { recursive: true });
    await writeFile(join(dir, '.nyitl', 'run.lock'), JSON.stringify({ pid: 2147483646, startedAt: 'dead' }));
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => createStore(dir).acquireLock()));
    const won = results.filter((r) => r.status === 'fulfilled');
    assert.equal(won.length, 1);
    assert.ok(results.filter((r) => r.status === 'rejected').every((r) => /** @type {any} */ (r).reason instanceof LockHeldError));
  });
});

const LOCK_CHILD = fileURLToPath(new URL('../../helpers/lock-child.mjs', import.meta.url));
const LOCK_PAUSE = fileURLToPath(new URL('../../helpers/lock-pause.mjs', import.meta.url));

/** @typedef {{won: boolean, staleTakeover?: boolean, error?: string, message?: string, pid?: number}} TakerResult */

/** Kills the takers still running, so a failed test leaves no process behind. */
const runningTakers = new Set();
const killTakers = () => Promise.all([...runningTakers].map((kill) => kill()));

/**
 * A separate process taking `<dir>/.nyitl/run.lock`, returned once it has
 * paused where `on` says (see lock-pause.mjs).
 * @param {string} dir
 * @param {'created'|'replacing'|'read-pid'} on
 * @param {number} [pid] for 'read-pid'
 */
async function pausedTaker(dir, on, pid) {
  const ctl = await mkdtemp(join(dir, 'ctl-'));
  const env = { ...process.env, NYITL_LOCK_PAUSE: JSON.stringify({ lock: join(dir, '.nyitl', 'run.lock'), ctl, on, pid }) };
  const child = spawn(process.execPath, ['--import', LOCK_PAUSE, LOCK_CHILD, dir], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  let closed = false;
  const close = new Promise((resolve) => child.on('close', () => resolve((closed = true))));
  const kill = async () => {
    child.kill('SIGKILL');
    await close;
  };
  runningTakers.add(kill);
  close.then(() => runningTakers.delete(kill));
  const deadline = Date.now() + 10_000;
  while (!existsSync(join(ctl, 'paused'))) {
    if (closed) throw new Error(`the ${on} taker exited before pausing: ${out}`);
    if (Date.now() > deadline) {
      await kill();
      throw new Error(`the ${on} taker never paused`);
    }
    await sleep(10);
  }
  return {
    pid: /** @type {number} */ (child.pid),
    kill,
    /** @returns {Promise<TakerResult>} */
    async go() {
      await writeFile(join(ctl, 'go'), '');
      await close;
      return JSON.parse(out);
    },
  };
}

test('a lock still being created is held, not corrupt', async () => {
  await inTempDir(async (dir) => {
    try {
      const holder = await pausedTaker(dir, 'created');
      const seen = await createStore(dir).acquireLock().then(async (l) => { await l.release(); return 'won'; }, (e) => e);
      assert.deepEqual(await holder.go(), { won: true, staleTakeover: false });
      assert.ok(seen instanceof LockHeldError && seen.pid === holder.pid, `the second taker got ${seen}`);
      assert.equal((await createStore(dir).readLock())?.pid, holder.pid);
    } finally {
      await killTakers();
    }
  });
});

test('a takeover never removes the sentinel of a live taker, even past a crashed one', async () => {
  await inTempDir(async (dir) => {
    try {
      await mkdir(join(dir, '.nyitl'), { recursive: true });
      await writeFile(join(dir, '.nyitl', 'run.lock'), JSON.stringify({ pid: 2147483646, startedAt: 'dead' }));
      const crashed = await pausedTaker(dir, 'replacing');
      await crashed.kill();
      const late = await pausedTaker(dir, 'read-pid', crashed.pid);
      const inside = await pausedTaker(dir, 'replacing');
      const [lateResult, insideResult] = [await late.go(), await inside.go()];
      assert.equal(lateResult.error, 'LockHeldError', JSON.stringify(lateResult));
      assert.equal(lateResult.pid, inside.pid, 'the late taker is refused for the live one inside the takeover');
      assert.deepEqual(insideResult, { won: true, staleTakeover: true });
      assert.equal((await createStore(dir).readLock())?.pid, inside.pid);
      assert.deepEqual((await readdir(join(dir, '.nyitl'))).filter((n) => n.endsWith('.takeover')), []);
    } finally {
      await killTakers();
    }
  });
});

test('without hard links the lock is still created and taken over exclusively', async () => {
  const fsp = createRequire(import.meta.url)('node:fs/promises');
  const realLink = fsp.link;
  fsp.link = async () => {
    throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' });
  };
  syncBuiltinESMExports();
  try {
    await inTempDir(async (dir) => {
      const store = createStore(dir);
      const lock = await store.acquireLock();
      assert.equal(lock.staleTakeover, false);
      assert.equal((await store.readLock())?.pid, process.pid);
      await assert.rejects(createStore(dir).acquireLock(), (/** @type {any} */ e) => e instanceof LockHeldError && e.pid === process.pid);
      await lock.release();
      await writeFile(store.paths.lock, JSON.stringify({ pid: 2147483646, startedAt: 'dead' }));
      const again = await store.acquireLock();
      assert.equal(again.staleTakeover, true);
      assert.deepEqual(await readdir(store.paths.dir), ['run.lock']);
      await again.release();
    });
  } finally {
    fsp.link = realLink;
    syncBuiltinESMExports();
  }
});

test('control.json: corrupt content is null and nothing is left behind', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    await mkdir(store.paths.dir, { recursive: true });
    for (const bad of ['not json', '123', '{}', '{"command":"pause"}']) {
      await writeFile(store.paths.control, bad);
      assert.equal(await store.consumeControl(), null, bad);
      assert.deepEqual(await readdir(store.paths.dir), [], bad);
    }
    await store.writeControl('pause');
    const [a, b] = await Promise.all([store.consumeControl(), store.consumeControl()]);
    assert.equal([a, b].filter(Boolean).length, 1);
  });
});

test('receipts with unusual padding are still found; a first paused receipt leaves last-receipt absent', async () => {
  await inTempDir(async (dir) => {
    const store = createStore(dir);
    await store.writeReceipt(receipt({ iteration: 1, verdict: 'paused' }));
    assert.equal(existsSync(store.paths.lastReceipt), false);
    await writeJsonAtomic(join(store.paths.receipts('SPEC-001'), '7.json'), receipt({ iteration: 7, verdict: 'fail', failureSignature: 'seven' }));
    await writeJsonAtomic(join(store.paths.receipts('SPEC-001'), '00012.json'), receipt({ iteration: 12, verdict: 'fail', failureSignature: 'twelve' }));
    assert.equal((await store.latestMachineReceipt('SPEC-001', 1))?.failureSignature, 'twelve');
  });
});

test('atomic JSON refuses unserializable values and cleans up a failed rename', async () => {
  await inTempDir(async (dir) => {
    await assert.rejects(writeJsonAtomic(join(dir, 'u.json'), undefined), TypeError);
    assert.equal(existsSync(join(dir, 'u.json')), false);
    await mkdir(join(dir, 'target', 'occupied'), { recursive: true });
    await assert.rejects(writeFileAtomic(join(dir, 'target'), 'x'));
    assert.deepEqual(await readdir(dir), ['target']);
  });
});

test('newState records goal and branch', () => {
  const s = newState({ goalId: 'G-9', branch: 'nyitl/G-9', runOptions: { goalPath: 'g', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null } });
  assert.equal(s.goalId, 'G-9');
  assert.equal(s.branch, 'nyitl/G-9');
  assert.equal(s.breakerReason, null);
});
