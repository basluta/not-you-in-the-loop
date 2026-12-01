// SPEC-009 locked acceptance tests: binary plugins over NDJSON.
// The fake plugin is a Node script written at runtime from this file into a
// temp dir outside the repository (or, as an executable, into the throwaway
// repository), so a builder cannot rewrite it. The handshake's options steer
// it, and so does the text of each compressLog call (`sleep:<ms>`, `crash`,
// `split`, `error`, `garbage`, `json-null`, `wrong-id`, `stderr-fake`). It
// handles one line at a time and marks a call that arrives before the reply
// to the previous one. Every runtime is disposed, every plugin process is
// checked dead, and whatever a failing implementation leaves is killed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath, chmod } from 'node:fs/promises';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRepo } from '../../helpers/repo.mjs';
import * as core from '../../../packages/core/src/index.mjs';
import * as proc from '../../../packages/core/src/process.mjs';

const { loadConfig, ConfigError } = /** @type {any} */ (core);
const { loadPlugins, serializeGateCtx, PluginProtocolError } = /** @type {any} */ (core);
const { terminateProcessGroup } = /** @type {any} */ (proc);

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FAKE_PLUGIN = `
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, writeSync } from 'node:fs';
import { spawn } from 'node:child_process';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let opts = {};
let handshakeParams = null;
let child = null;
let pending = 0;
let inFlight = 0;
let stdinClosed = false;
let chain = Promise.resolve();
const log = (line) => { if (opts.log) appendFileSync(opts.log, line + '\\n'); };
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const exitClean = () => process.stdout.write('', () => process.exit(0));
const maybeExit = () => { if (stdinClosed && inFlight === 0 && !opts.stubborn) exitClean(); };
const RESULT = {
  'compressor.compressLog': (i) => ({ output: JSON.stringify(i) }),
  'compressor.sliceDiff': (i) => ({ diff: JSON.stringify(i) }),
  'gate.run': (i) => ({ status: 'pass', details: JSON.stringify(i) }),
  'decision.evaluate': (i) => ({ answers: {}, usage: null, latencyMs: 0, details: JSON.stringify(i) }),
  'stall.assess': (i) => ({ stalled: false, reason: JSON.stringify(i) }),
};
async function handle(req, overlap) {
  if (req.method === 'handshake') {
    opts = req.params.options ?? {};
    handshakeParams = req.params;
    log('handshake ' + process.pid + ' ' + JSON.stringify(req.params));
    if (opts.grandchild) { child = spawn('sleep', ['60'], { stdio: 'ignore' }); log('grandchild ' + child.pid); }
    if (opts.stderr) { writeSync(2, opts.stderr); await sleep(30); }
    if (opts.handshake === 'error' || (opts.failIfExists && existsSync(opts.failIfExists))) {
      return send({ id: req.id, ok: false, error: { code: 'BROKEN', message: 'handshake refused' } });
    }
    if (opts.handshake === 'hang') return new Promise(() => {});
    return send({ id: req.id, ok: true, result: { name: opts.name ?? 'fake', version: '0.1.0', apiVersion: opts.apiVersion ?? 1, capabilities: opts.capabilities ?? ['compressor.compressLog'] } });
  }
  if (req.method === 'shutdown') { log('shutdown ' + process.pid); if (!opts.stubborn) exitClean(); return; }
  const cmd = typeof req.params?.rawOutput === 'string' ? req.params.rawOutput : '';
  log('call ' + process.pid + ' ' + req.method + ' ' + cmd);
  await sleep(cmd.startsWith('sleep:') ? Number(cmd.slice(6)) : 30);
  if (cmd === 'crash') process.exit(7);
  if (cmd === 'error') return send({ id: req.id, ok: false, error: { code: 'NOPE', message: 'plugin said no' } });
  if (cmd === 'garbage') return process.stdout.write('this is not json\\n');
  if (cmd === 'json-null') return process.stdout.write('null\\n');
  if (cmd === 'wrong-id') return send({ id: req.id + 100, ok: true, result: { output: 'x' } });
  if (cmd === 'stderr-fake') { writeSync(2, JSON.stringify({ id: req.id, ok: true, result: { output: 'FAKE' } }) + '\\n'); await sleep(50); }
  const info = { pid: process.pid, child: child ? child.pid : null, params: req.params, overlap, cwd: process.cwd(), prompt: process.env.GIT_TERMINAL_PROMPT ?? null, argv: process.argv.slice(2), handshakeParams };
  const text = JSON.stringify({ id: req.id, ok: true, result: RESULT[req.method](info) }) + '\\n';
  if (cmd === 'split') {
    const mid = Math.floor(text.length / 2);
    process.stdout.write(text.slice(0, mid));
    await sleep(60);
    process.stdout.write(text.slice(mid));
  } else process.stdout.write(text);
}
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  const isCall = req.method !== 'handshake' && req.method !== 'shutdown';
  const overlap = isCall && pending > 0;
  if (isCall) pending++;
  inFlight++;
  chain = chain.then(() => handle(req, overlap)).catch(() => {}).finally(() => { if (isCall) pending--; inFlight--; maybeExit(); });
});
rl.on('close', () => { log('stdin-closed ' + process.pid); stdinClosed = true; maybeExit(); });
`;

/** @param {number} pid */
function alive(pid) {
  assert.ok(Number.isInteger(pid) && pid > 0, `expected a pid, got ${pid}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw e;
  }
}

/** Waits up to `ms` for a process to be gone. @param {number} pid @param {number} [ms] */
async function gone(pid, ms = 3000) {
  const end = Date.now() + ms;
  while (alive(pid) && Date.now() < end) await sleep(25);
  return !alive(pid);
}

/** @param {string[]} lines @param {string} kind */
const pidsOf = (lines, kind) => lines.filter((l) => l.startsWith(`${kind} `)).map((l) => Number(l.split(' ')[1]));

/**
 * @typedef {object} Ctx
 * @property {import('../../helpers/repo.mjs').TestRepo} repo
 * @property {string} plugin path of the fake plugin, outside the repository
 * @property {string} outside
 * @property {(plugins: unknown[], extra?: Record<string, unknown>) => Promise<any>} load
 * @property {(entry?: Record<string, any>, options?: Record<string, any>) => Record<string, any>} entry a worker entry running the fake plugin with node
 * @property {() => Promise<string[]>} logLines
 * @property {() => Promise<void>} allGone asserts that every logged plugin process and grandchild is gone
 * @property {() => Promise<void>} installBin writes the fake plugin as the executable bin/plugin.mjs in the repository
 */

/**
 * Runs `fn` with a throwaway repository and the fake plugin outside it.
 * @param {(c: Ctx) => Promise<void>} fn
 */
async function withPlugin(fn) {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-spec009-')));
  const repo = await makeRepo();
  const plugin = join(outside, 'plugin.mjs');
  const logFile = join(outside, 'plugin.log');
  const logLines = async () => (await readFile(logFile, 'utf8')).split('\n').filter(Boolean);
  try {
    await writeFile(plugin, FAKE_PLUGIN);
    await writeFile(logFile, '');
    const base = await loadConfig(repo.dir);
    await fn({
      repo,
      plugin,
      outside,
      load: (plugins, extra = {}) => loadPlugins({ ...base, ...extra, plugins }, { repoRoot: repo.dir, signal: new AbortController().signal }),
      entry: (e = {}, options = {}) => ({ binary: process.execPath, args: [plugin], mode: 'worker', timeout_ms: 10000, ...e, options: { log: logFile, ...options } }),
      logLines,
      allGone: async () => {
        const lines = await logLines();
        for (const pid of [...pidsOf(lines, 'handshake'), ...pidsOf(lines, 'grandchild')]) assert.ok(await gone(pid), `process ${pid} is gone`);
      },
      installBin: async () => {
        await repo.write('bin/plugin.mjs', `#!/usr/bin/env node\n${FAKE_PLUGIN}`);
        await chmod(join(repo.dir, 'bin/plugin.mjs'), 0o755);
      },
    });
  } finally {
    try {
      const lines = await logLines();
      for (const pid of pidsOf(lines, 'handshake')) {
        try { process.kill(-pid, 'SIGKILL'); } catch {}
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
      for (const pid of pidsOf(lines, 'grandchild')) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    } catch {}
    await repo.cleanup();
    await rm(outside, { recursive: true, force: true });
  }
}

/**
 * Loads, runs `fn` on the runtime, and always disposes of it.
 * @param {Promise<any>} loading
 * @param {(runtime: any) => Promise<void>|void} fn
 */
async function withRuntime(loading, fn) {
  const runtime = await loading;
  try {
    await fn(runtime);
  } finally {
    await runtime.dispose();
  }
}

/**
 * Calls the binary compressor with `cmd` and parses what the plugin reported.
 * @param {any} runtime
 * @param {string} cmd
 * @param {AbortSignal} [signal]
 */
async function compress(runtime, cmd, signal = new AbortController().signal) {
  const result = await runtime.compressors.log.compressLog({ gateName: 'test', rawOutput: cmd, maxBytes: 4096, signal });
  return JSON.parse(result.output);
}

/** @param {string} code */
const protocolError = (code) => (/** @type {any} */ e) => {
  assert.ok(PluginProtocolError && e instanceof PluginProtocolError, `expected a PluginProtocolError, got ${e}`);
  assert.equal(e.code, code);
  return true;
};
const anyProtocolError = (/** @type {any} */ e) => {
  assert.ok(PluginProtocolError && e instanceof PluginProtocolError, `expected a PluginProtocolError, got ${e}`);
  return true;
};

/**
 * Asserts a ConfigError whose message contains `text`.
 * @param {string} text
 */
const configErrorWith = (text) => (/** @type {any} */ e) => {
  assert.ok(e instanceof ConfigError, `expected a ConfigError, got ${e}`);
  assert.ok(e.message.includes(text), `the error holds ${JSON.stringify(text)}: ${e.message}`);
  return true;
};

test('REQ-009-01 a binary plugin runs without a shell, in its own process group, in the repository root, with GIT_TERMINAL_PROMPT=0', () =>
  withPlugin(async ({ repo, entry, load, installBin, allGone }) => {
    await installBin();
    const saved = process.env.GIT_TERMINAL_PROMPT;
    process.env.GIT_TERMINAL_PROMPT = '1';
    try {
      const args = ['$HOME', 'a b', ';echo hi', '`id`'];
      await withRuntime(load([{ ...entry(), binary: 'bin/plugin.mjs', args }]), async (runtime) => {
        const info = await compress(runtime, 'pid');
        assert.deepEqual(info.argv, args, 'arguments arrive literally, with no shell');
        assert.equal(info.cwd, repo.dir);
        assert.equal(info.prompt, '0', 'set for the plugin, not inherited');
        const pgid = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(info.pid)], { encoding: 'utf8' }).trim());
        assert.equal(pgid, info.pid, 'the plugin leads its own process group');
      });
      await withRuntime(load([entry({ binary: 'node' })]), async (runtime) => {
        const info = await compress(runtime, 'pid');
        assert.equal(info.cwd, repo.dir, 'a bare binary name is found on PATH');
        assert.equal(info.prompt, '0');
      });
    } finally {
      if (saved === undefined) delete process.env.GIT_TERMINAL_PROMPT;
      else process.env.GIT_TERMINAL_PROMPT = saved;
    }
    await allGone();
  }));

test('REQ-009-02 one JSON object per line, lines split across chunks reassembled, stderr never parsed', () =>
  withPlugin(async ({ entry, load }) => {
    await withRuntime(load([entry()]), async (runtime) => {
      const split = await compress(runtime, 'split');
      assert.equal(split.params.rawOutput, 'split', 'a reply written in two chunks arrives whole');
      const noisy = await runtime.compressors.log.compressLog({ gateName: 'test', rawOutput: 'stderr-fake', maxBytes: 4096, signal: new AbortController().signal });
      assert.notEqual(noisy.output, 'FAKE', 'a reply-shaped line on stderr, written first, is not a reply');
      assert.equal(JSON.parse(noisy.output).params.rawOutput, 'stderr-fake');
    });
  }));

test('REQ-009-03 the handshake sends apiVersion 1 and the options; any failure is a ConfigError holding the stderr tail, with nothing left running', () =>
  withPlugin(async ({ entry, load, logLines, installBin, allGone }) => {
    await withRuntime(load([entry({}, { flavour: 'mint' })]), async () => {
      const handshake = (await logLines()).find((l) => l.startsWith('handshake '));
      assert.ok(handshake, 'a handshake was sent');
      const params = JSON.parse(handshake.slice(handshake.indexOf('{')));
      assert.equal(params.apiVersion, 1);
      assert.equal(params.options.flavour, 'mint');
    });
    await installBin();
    await withRuntime(load([{ binary: './bin/plugin.mjs' }]), async (runtime) => {
      const info = await compress(runtime, 'sleep:150');
      assert.equal(info.handshakeParams.apiVersion, 1);
      assert.deepEqual(info.handshakeParams.options, {}, 'options default to {}');
      assert.deepEqual(info.argv, [], 'args default to none');
      assert.ok(await gone(info.pid));
    });

    await assert.rejects(load([entry({}, { apiVersion: 2, grandchild: true })]), ConfigError, 'apiVersion 2');
    await assert.rejects(load([entry({}, { handshake: 'error', grandchild: true, stderr: 'diagnostic: model file missing\n' })]), configErrorWith('diagnostic: model file missing'));
    await assert.rejects(load([entry({ timeout_ms: 1500 }, { handshake: 'hang', grandchild: true, stderr: 'diagnostic: stalled on init\n' })]), configErrorWith('diagnostic: stalled on init'));
    for (const capability of ['telepathy.read', 'gate.run:', 'gate.run:lint:', 'gate.run::post-test', 'gate.run:lint:bogus', 'gate.run:lint:post-test:extra', 'decision.evaluate:']) {
      await assert.rejects(load([entry({}, { capabilities: ['compressor.compressLog', capability] })]), configErrorWith(capability));
    }
    await assert.rejects(load([{ binary: './bin/no-such-plugin' }]), ConfigError, 'a binary that cannot start');
    await assert.rejects(load([entry({}, { name: 'first', grandchild: true }), entry({}, { handshake: 'error' })]), ConfigError, 'a later failure');
    await allGone();
  }));

test('REQ-009-04 every capability becomes the matching extension, served by one worker, and each call sends its input', () =>
  withPlugin(async ({ entry, load, logLines }) => {
    const capabilities = ['compressor.compressLog', 'compressor.sliceDiff', 'gate.run:lint', 'gate.run:check:post-test', 'gate.run:screen:pre-auditor', 'decision.evaluate:local', 'stall.assess'];
    await withRuntime(load([entry({}, { name: 'engine', capabilities })], { decision: { provider: 'local' } }), async (runtime) => {
      const signal = new AbortController().signal;
      assert.equal(runtime.compressors.log.name, 'engine');
      assert.equal(runtime.compressors.diff.name, 'engine');
      assert.deepEqual(runtime.gates.postTest.map((/** @type {any} */ x) => x.name), ['lint', 'check']);
      assert.deepEqual(runtime.gates.preAuditor.map((/** @type {any} */ x) => x.name), ['screen']);
      assert.deepEqual(runtime.stallDetectors.map((/** @type {any} */ x) => x.name), ['engine']);

      const log = JSON.parse((await runtime.compressors.log.compressLog({ gateName: 'test', rawOutput: 'out', maxBytes: 10, signal })).output);
      assert.deepEqual(log.params, { gateName: 'test', rawOutput: 'out', maxBytes: 10 });
      const requirements = [{ id: 'REQ-042-01', kind: 'ubiquitous', text: 'THE SYSTEM SHALL work.', tracedTo: null }];
      const slice = JSON.parse((await runtime.compressors.diff.sliceDiff({ fullDiff: 'diff', requirements, changedFiles: [{ status: 'M', path: 'a.js' }], maxBytes: 99, signal })).diff);
      assert.deepEqual(slice.params, { fullDiff: 'diff', requirements, changedFiles: [{ status: 'M', path: 'a.js' }], maxBytes: 99 });

      const ctx = gateCtx();
      const post = await runtime.gates.postTest[0].run(ctx);
      assert.equal(post.status, 'pass');
      const postInfo = JSON.parse(post.details);
      assert.equal(postInfo.params.gate, 'lint');
      assert.deepEqual(postInfo.params.ctx, await serializeGateCtx(ctx));
      const preInfo = JSON.parse((await runtime.gates.preAuditor[0].run(ctx)).details);
      assert.equal(preInfo.params.gate, 'screen', 'the gate name, without its phase');
      assert.equal(JSON.parse((await runtime.gates.postTest[1].run(ctx)).details).params.gate, 'check');

      const decision = await runtime.decision.evaluate({ state: { step: 3 }, questions: [{ id: 'q', type: 'noul', instructions: 'Is it done?' }], signal, timeoutMs: 500 });
      const decisionInfo = JSON.parse(decision.details);
      assert.deepEqual(decisionInfo.params, { provider: 'local', state: { step: 3 }, questions: [{ id: 'q', type: 'noul', instructions: 'Is it done?' }], timeoutMs: 500 });

      const receipt = { spec: 'SPEC-042', round: 1, iteration: 2 };
      const stall = await runtime.stallDetectors[0].assess({ specId: 'SPEC-042', round: 1, recentReceipts: [receipt], currentReceipt: receipt, signal });
      assert.equal(stall.stalled, false);
      const stallInfo = JSON.parse(stall.reason);
      assert.deepEqual(stallInfo.params, { specId: 'SPEC-042', round: 1, recentReceipts: [receipt], currentReceipt: receipt });

      const pids = new Set([log.pid, slice.pid, postInfo.pid, preInfo.pid, decisionInfo.pid, stallInfo.pid]);
      assert.equal(pids.size, 1, 'every capability is served by the one worker');
      assert.equal(pidsOf(await logLines(), 'handshake').length, 1);
    });
    await withRuntime(load([entry({}, { capabilities: ['compressor.compressLog'] })]), (runtime) => {
      assert.equal(runtime.compressors.log.name, 'fake');
      assert.equal(runtime.compressors.diff, null, 'only the declared method');
    });
    await withRuntime(load([entry({}, { capabilities: ['compressor.sliceDiff'] })]), (runtime) => {
      assert.equal(runtime.compressors.log, null, 'only the declared method');
      assert.equal(runtime.compressors.diff.name, 'fake');
    });
  }));

test('REQ-009-05 a worker serves every call from one process, one call at a time', () =>
  withPlugin(async ({ entry, load, logLines }) => {
    await withRuntime(load([entry()]), async (runtime) => {
      const first = await compress(runtime, 'one');
      const second = await compress(runtime, 'two');
      assert.equal(first.pid, second.pid, 'the same process answers');
      assert.equal(first.pid, pidsOf(await logLines(), 'handshake')[0], 'the process loadPlugins started');
      const together = await Promise.all([compress(runtime, 'sleep:150'), compress(runtime, 'sleep:150'), compress(runtime, 'three')]);
      assert.ok(together.every((i) => i.pid === first.pid && i.overlap === false), `no call is sent before the previous reply: ${JSON.stringify(together.map((i) => i.overlap))}`);
      assert.equal(pidsOf(await logLines(), 'handshake').length, 1, 'one handshake for the whole run');
    });
  }));

test('REQ-009-06 oneshot, the default, starts one process per call, ends its group after each, and fails a call, not the run', () =>
  withPlugin(async ({ repo, entry, load, logLines, outside, installBin, allGone }) => {
    const marker = join(outside, 'refuse-handshakes');
    await withRuntime(load([entry({ mode: 'oneshot' }, { grandchild: true, failIfExists: marker })]), async (runtime) => {
      const [loadTime] = pidsOf(await logLines(), 'handshake');
      assert.ok(await gone(loadTime), 'the load-time handshake process is gone');
      const first = await compress(runtime, 'one');
      const second = await compress(runtime, 'two');
      assert.notEqual(first.pid, second.pid, 'one process per call');
      for (const info of [first, second]) {
        assert.ok(await gone(info.pid), `call process ${info.pid} is gone`);
        assert.ok(await gone(info.child), `its group (${info.child}) is gone`);
      }
      assert.equal(pidsOf(await logLines(), 'handshake').length, 3, 'each call handshakes again');
      await assert.rejects(compress(runtime, 'crash'), anyProtocolError, 'a process that exits fails the call');
      await writeFile(marker, '');
      await assert.rejects(compress(runtime, 'three'), anyProtocolError, 'a failed per-call handshake fails the call');
    });
    await allGone();
    await installBin();
    await withRuntime(load([{ binary: './bin/plugin.mjs' }]), async (runtime) => {
      const a = await compress(runtime, 'one');
      const b = await compress(runtime, 'two');
      assert.notEqual(a.pid, b.pid, 'oneshot is the default mode');
      await rm(join(repo.dir, 'bin/plugin.mjs'));
      await assert.rejects(compress(runtime, 'three'), anyProtocolError, 'a call whose process cannot start fails, not the run');
    });
  }));

test('REQ-009-07 a timeout or an abort ends the process group, rejects with TIMEOUT or ABORTED, and counts as an exit', () =>
  withPlugin(async ({ entry, load, allGone }) => {
    assert.equal(typeof PluginProtocolError, 'function', 'PluginProtocolError is exported');
    await withRuntime(load([entry({ timeout_ms: 1500 }, { grandchild: true })]), async (runtime) => {
      const before = await compress(runtime, 'pid');
      const started = Date.now();
      await assert.rejects(compress(runtime, 'sleep:20000'), protocolError('TIMEOUT'));
      assert.ok(Date.now() - started < 8000, 'the timeout ends the call');
      assert.ok(await gone(before.pid) && await gone(before.child), 'the worker and its group are gone');
      assert.equal(runtime.warnings.length, 1, `the termination is a warning: ${runtime.warnings}`);
      const after = await compress(runtime, 'pid');
      assert.notEqual(after.pid, before.pid, 'a terminated worker restarts for the next call');

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 150);
      await assert.rejects(compress(runtime, 'sleep:20000', controller.signal), protocolError('ABORTED'));
      assert.ok(await gone(after.pid) && await gone(after.child), 'an abort ends the group too');
      assert.equal(runtime.warnings.length, 2);
      await assert.rejects(compress(runtime, 'pid'), anyProtocolError, 'the single restart is used up');
    });
    await withRuntime(load([entry({ mode: 'oneshot', timeout_ms: 1500 }, { grandchild: true })]), async (runtime) => {
      await assert.rejects(compress(runtime, 'sleep:20000'), protocolError('TIMEOUT'));
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 450);
      await assert.rejects(compress(runtime, 'sleep:20000', controller.signal), protocolError('ABORTED'));
    });
    await allGone();
  }));

test('REQ-009-08 a worker that exits fails its call once, restarts once with a warning, and then gives up', () =>
  withPlugin(async ({ entry, load, logLines, outside, allGone }) => {
    await withRuntime(load([entry({}, { grandchild: true })]), async (runtime) => {
      const first = await compress(runtime, 'pid');
      await assert.rejects(compress(runtime, 'crash'), protocolError('EXITED'));
      assert.ok(await gone(first.child), 'what is left of the exited group is ended');
      assert.equal(runtime.warnings.length, 1, `a warning records the exit: ${runtime.warnings}`);
      const second = await compress(runtime, 'pid');
      assert.notEqual(second.pid, first.pid, 'the worker restarted');
      assert.equal((await logLines()).filter((l) => l.endsWith(' crash')).length, 1, 'the failed call is not retried');
      await assert.rejects(compress(runtime, 'crash'), protocolError('EXITED'));
      await assert.rejects(compress(runtime, 'pid'), anyProtocolError, 'no second restart');
      assert.equal(pidsOf(await logLines(), 'handshake').length, 2, 'exactly one restart');
    });
    const marker = join(outside, 'refuse-restart');
    await withRuntime(load([entry({}, { failIfExists: marker })]), async (runtime) => {
      await compress(runtime, 'pid');
      await writeFile(marker, '');
      await assert.rejects(compress(runtime, 'crash'), protocolError('EXITED'));
      await assert.rejects(compress(runtime, 'pid'), anyProtocolError, 'a failed restart fails the call, never with a ConfigError');
    });
    await allGone();
  }));

test('REQ-009-09 dispose sends shutdown, closes stdin, and ends a worker that stays after 2 seconds', () =>
  withPlugin(async ({ entry, load, logLines }) => {
    const polite = await load([entry()]);
    let info;
    try {
      info = await compress(polite, 'pid');
    } finally {
      await polite.dispose();
    }
    assert.ok((await logLines()).includes(`shutdown ${info.pid}`), 'shutdown was sent');
    assert.ok(await gone(info.pid), 'the worker exited');

    const stubborn = await load([entry({}, { stubborn: true, grandchild: true })]);
    let held;
    let took;
    try {
      held = await compress(stubborn, 'pid');
    } finally {
      const started = Date.now();
      await stubborn.dispose();
      took = Date.now() - started;
    }
    assert.ok((await logLines()).includes(`stdin-closed ${held.pid}`), 'stdin was closed');
    assert.ok(took >= 1500 && took < 9000, `the group is ended about 2 seconds after shutdown (${took} ms)`);
    assert.ok(!alive(held.pid) && await gone(held.child), 'nothing of the group is left');
  }));

test('REQ-009-10 the binary client documents that a plugin must exit when its stdin closes', async () => {
  const source = await readFile(new URL('../../../packages/core/src/plugins/binary-client.mjs', import.meta.url), 'utf8');
  const blocks = (source.match(/\/\*\*[\s\S]*?\*\//g) ?? []).map((b) =>
    b.replace(/\/\*\*|\*\//g, ' ').replace(/^\s*\*\s?/gm, ' ').replace(/\s+/g, ' '),
  );
  assert.ok(
    blocks.some((b) => /must\s+(?:exit|terminate)\b/i.test(b) && /\bstdin\b[\s\S]*\b(?:close[ds]?|eof)\b|\b(?:close[ds]?|eof)\b[\s\S]*\bstdin\b/i.test(b)),
    'one JSDoc block says a plugin must exit when its stdin closes',
  );
});

/**
 * A gate context as the loop engine builds it.
 * @returns {any}
 */
function gateCtx() {
  const requirements = [{ id: 'REQ-042-01', kind: 'ubiquitous', text: 'THE SYSTEM SHALL work.', tracedTo: null }];
  return {
    repoRoot: '/repo',
    spec: { id: 'SPEC-042', path: 'specs/SPEC-042.md', text: '# SPEC-042\n', parsed: { frontmatter: { id: 'SPEC-042' }, requirements } },
    config: { hooks: { afterGates() {} } },
    constitution: '# Constitution\n',
    changedFiles: [{ status: 'M', path: 'src/a.js' }],
    baseSha: 'abc123',
    preIterHead: 'def456',
    round: 2,
    reopenFeedback: [{ spec: 'SPEC-042', round: 1, note: 'redo it' }],
    builder: { adapter: 'command', model: null },
    signal: new AbortController().signal,
    fullDiff: async () => 'diff --git a/src/a.js b/src/a.js\n',
  };
}

test('REQ-009-11 serializeGateCtx keeps the data a binary gate needs and nothing else', async () => {
  assert.equal(typeof serializeGateCtx, 'function');
  const ctx = gateCtx();
  const out = await serializeGateCtx(ctx);
  assert.deepEqual(out, {
    spec: { id: 'SPEC-042', path: 'specs/SPEC-042.md', text: '# SPEC-042\n', requirements: ctx.spec.parsed.requirements },
    changedFiles: ctx.changedFiles,
    baseSha: 'abc123',
    round: 2,
    reopenFeedback: ctx.reopenFeedback,
    constitution: '# Constitution\n',
    diff: 'diff --git a/src/a.js b/src/a.js\n',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out, 'plain data: no function, no signal');
});

/**
 * Starts `sh -c script` in its own group and waits for the pid it prints.
 * @param {string} script prints the pid of a background member, then keeps running
 */
async function spawnReadyGroup(script) {
  const child = spawn('sh', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const pid = /** @type {number} */ (child.pid);
  const member = await new Promise((resolve, reject) => {
    let buf = '';
    child.once('error', reject);
    child.once('exit', () => reject(new Error('the group exited before it was ready')));
    /** @type {import('node:stream').Readable} */ (child.stdout).on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        /** @type {import('node:stream').Readable} */ (child.stdout).destroy();
        resolve(Number(buf.slice(0, nl).trim()));
      }
    });
  });
  return { pid, member: /** @type {number} */ (member) };
}

test('REQ-009-12 terminateProcessGroup ends a whole group, killing it after the grace period', async () => {
  assert.equal(typeof terminateProcessGroup, 'function');
  /** @type {number[]} */
  const groups = [];
  try {
    const polite = await spawnReadyGroup('sleep 30 >/dev/null & echo $!; exec sleep 30 >/dev/null');
    groups.push(polite.pid);
    let started = Date.now();
    await terminateProcessGroup(polite.pid);
    assert.ok(Date.now() - started < 2000, 'a group that obeys SIGTERM ends at once, with the default grace');
    assert.throws(() => process.kill(-polite.pid, 0), { code: 'ESRCH' });
    assert.ok(!alive(polite.member), 'its background member is gone');

    const stubborn = await spawnReadyGroup('trap "" TERM; sleep 30 >/dev/null & echo $!; exec sleep 30 >/dev/null');
    groups.push(stubborn.pid);
    started = Date.now();
    await terminateProcessGroup(stubborn.pid, { graceMs: 300 });
    const took = Date.now() - started;
    assert.ok(took >= 250 && took < 4000, `SIGKILL follows the grace period (${took} ms)`);
    assert.throws(() => process.kill(-stubborn.pid, 0), { code: 'ESRCH' });
    assert.ok(!alive(stubborn.member), 'its background member is gone');
  } finally {
    for (const pid of groups) {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
    }
  }
});

test('REQ-009-13 an error reply keeps its code; a line that is not a JSON object or answers another id is a PROTOCOL error', () =>
  withPlugin(async ({ entry, load, allGone }) => {
    await withRuntime(load([entry({}, { grandchild: true })]), async (runtime) => {
      const kept = await compress(runtime, 'pid');
      await assert.rejects(compress(runtime, 'error'), (/** @type {any} */ e) => {
        protocolError('NOPE')(e);
        assert.ok(e.message.includes('plugin said no'), e.message);
        return true;
      });
      assert.equal((await compress(runtime, 'pid')).pid, kept.pid, 'an error reply leaves the worker running');
      for (const cmd of ['garbage', 'wrong-id']) {
        const before = await compress(runtime, 'pid');
        await assert.rejects(compress(runtime, cmd), protocolError('PROTOCOL'));
        assert.ok(await gone(before.pid) && await gone(before.child), `${cmd}: the plugin's group is ended`);
      }
      await assert.rejects(compress(runtime, 'pid'), anyProtocolError, 'the terminations used up the single restart');
    });
    await withRuntime(load([entry({}, { grandchild: true })]), async (runtime) => {
      const before = await compress(runtime, 'pid');
      await assert.rejects(compress(runtime, 'json-null'), protocolError('PROTOCOL'));
      assert.ok(await gone(before.pid) && await gone(before.child), 'json-null: the plugin\'s group is ended');
    });
    await allGone();
  }));

test('REQ-009-14 an optional binary plugin that cannot start or fails its handshake is a warning; a wrong version is not', () =>
  withPlugin(async ({ entry, load, allGone }) => {
    await withRuntime(
      load([
        { binary: './bin/no-such-plugin', optional: true },
        entry({ optional: true }, { handshake: 'error', grandchild: true }),
        entry({ optional: true, timeout_ms: 1500 }, { handshake: 'hang', grandchild: true }),
        entry({}, { name: 'kept' }),
      ]),
      (runtime) => {
        assert.equal(runtime.warnings.length, 3, `one warning per failed optional plugin: ${runtime.warnings}`);
        assert.ok(runtime.warnings.some((/** @type {string} */ w) => w.includes('no-such-plugin')), `${runtime.warnings}`);
        assert.equal(runtime.warnings.filter((/** @type {string} */ w) => w.includes(process.execPath)).length, 2, `${runtime.warnings}`);
        assert.equal(runtime.compressors.log.name, 'kept', 'loading continues');
      },
    );
    await assert.rejects(load([entry({ optional: true }, { apiVersion: 2, grandchild: true })]), ConfigError);
    await assert.rejects(load([entry({ optional: true }, { capabilities: ['telepathy.read'], grandchild: true })]), ConfigError);
    await allGone();
  }));
