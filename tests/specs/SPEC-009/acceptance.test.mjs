// SPEC-009 locked acceptance tests: binary plugins over NDJSON.
// The fake plugin is a Node script written at runtime from this file into a
// temp dir outside the repository, so a builder cannot rewrite it. The
// handshake's options steer it, and so does the text of each compressLog
// call (`sleep:<ms>`, `crash`, `split`, `error`, `garbage`, `wrong-id`,
// `stderr-fake`). Every runtime is disposed and every process checked dead.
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
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let opts = {};
let busy = 0;
let child = null;
const log = (line) => { if (opts.log) appendFileSync(opts.log, line + '\\n'); };
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const RESULT = {
  'compressor.compressLog': (i) => ({ output: JSON.stringify(i) }),
  'compressor.sliceDiff': (i) => ({ diff: JSON.stringify(i) }),
  'gate.run': (i) => ({ status: 'pass', details: JSON.stringify(i) }),
  'decision.evaluate': (i) => ({ answers: {}, usage: null, latencyMs: 0, details: JSON.stringify(i) }),
  'stall.assess': (i) => ({ stalled: false, reason: JSON.stringify(i) }),
};
const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const req = JSON.parse(line);
  if (req.method === 'handshake') {
    opts = req.params.options ?? {};
    log('handshake ' + process.pid + ' ' + JSON.stringify(req.params));
    if (opts.grandchild) { child = spawn('sleep', ['60'], { stdio: 'ignore' }); log('grandchild ' + child.pid); }
    if (opts.stderr) process.stderr.write(opts.stderr);
    if (opts.handshake === 'error') return send({ id: req.id, ok: false, error: { code: 'BROKEN', message: 'handshake refused' } });
    if (opts.handshake === 'hang') return;
    return send({ id: req.id, ok: true, result: { name: opts.name ?? 'fake', version: '0.1.0', apiVersion: opts.apiVersion ?? 1, capabilities: opts.capabilities ?? ['compressor.compressLog'] } });
  }
  if (req.method === 'shutdown') { log('shutdown ' + process.pid); if (!opts.stubborn) process.exit(0); return; }
  busy++;
  const overlap = busy > 1;
  const cmd = typeof req.params?.rawOutput === 'string' ? req.params.rawOutput : '';
  log('call ' + process.pid + ' ' + req.method + ' ' + cmd);
  try {
    await sleep(cmd.startsWith('sleep:') ? Number(cmd.slice(6)) : 30);
    if (cmd === 'crash') process.exit(7);
    if (cmd === 'error') return send({ id: req.id, ok: false, error: { code: 'NOPE', message: 'plugin said no' } });
    if (cmd === 'garbage') return process.stdout.write('this is not json\\n');
    if (cmd === 'wrong-id') return send({ id: req.id + 100, ok: true, result: { output: 'x' } });
    if (cmd === 'stderr-fake') process.stderr.write(JSON.stringify({ id: req.id, ok: true, result: { output: 'FAKE' } }) + '\\n');
    const info = { pid: process.pid, child: child ? child.pid : null, params: req.params, overlap, cwd: process.cwd(), prompt: process.env.GIT_TERMINAL_PROMPT ?? null, argv: process.argv.slice(2) };
    const text = JSON.stringify({ id: req.id, ok: true, result: RESULT[req.method](info) }) + '\\n';
    if (cmd === 'split') {
      const mid = Math.floor(text.length / 2);
      process.stdout.write(text.slice(0, mid));
      await sleep(60);
      process.stdout.write(text.slice(mid));
    } else process.stdout.write(text);
  } finally { busy--; }
});
rl.on('close', () => { log('stdin-closed ' + process.pid); if (!opts.stubborn) process.exit(0); });
`;

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {NodeJS.ErrnoException} */ (e).code === 'EPERM';
  }
}

/** Waits up to `ms` for a process to be gone. @param {number} pid @param {number} [ms] */
async function gone(pid, ms = 3000) {
  const end = Date.now() + ms;
  while (alive(pid) && Date.now() < end) await sleep(25);
  return !alive(pid);
}

/**
 * @typedef {object} Ctx
 * @property {import('../../helpers/repo.mjs').TestRepo} repo
 * @property {string} plugin path of the fake plugin
 * @property {string} logFile
 * @property {(plugins: unknown[], extra?: Record<string, unknown>) => Promise<any>} load
 * @property {(entry?: Record<string, any>, options?: Record<string, any>) => Record<string, any>} entry a binary entry running the fake plugin
 * @property {() => Promise<string[]>} logLines
 */

/**
 * Runs `fn` with a throwaway repository and the fake plugin outside it.
 * @param {(c: Ctx) => Promise<void>} fn
 * @param {Record<string, string>} [files]
 */
async function withPlugin(fn, files = {}) {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-spec009-')));
  const repo = await makeRepo({ files });
  try {
    const plugin = join(outside, 'plugin.mjs');
    const logFile = join(outside, 'plugin.log');
    await writeFile(plugin, FAKE_PLUGIN);
    await writeFile(logFile, '');
    const base = await loadConfig(repo.dir);
    await fn({
      repo,
      plugin,
      logFile,
      load: (plugins, extra = {}) => loadPlugins({ ...base, ...extra, plugins }, { repoRoot: repo.dir, signal: new AbortController().signal }),
      entry: (e = {}, options = {}) => ({ binary: process.execPath, args: [plugin], mode: 'worker', timeout_ms: 10000, ...e, options: { log: logFile, ...options } }),
      logLines: async () => (await readFile(logFile, 'utf8')).split('\n').filter(Boolean),
    });
  } finally {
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

/** Pids of the handshakes the log recorded. @param {string[]} lines */
const handshakePids = (lines) => lines.filter((l) => l.startsWith('handshake ')).map((l) => Number(l.split(' ')[1]));

test('REQ-009-01 a binary plugin runs without a shell, in its own process group, in the repository root, with GIT_TERMINAL_PROMPT=0', () =>
  withPlugin(async ({ repo, plugin, entry, load }) => {
    await repo.write('bin/plugin.mjs', `#!/usr/bin/env node\n${await readFile(plugin, 'utf8')}`);
    await chmod(join(repo.dir, 'bin/plugin.mjs'), 0o755);
    const args = ['$HOME', 'a b', ';echo hi', '`id`'];
    await withRuntime(load([{ ...entry(), binary: './bin/plugin.mjs', args }]), async (runtime) => {
      const info = await compress(runtime, 'pid');
      assert.deepEqual(info.argv, args, 'arguments arrive literally, with no shell');
      assert.equal(info.cwd, repo.dir);
      assert.equal(info.prompt, '0');
      const pgid = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(info.pid)], { encoding: 'utf8' }).trim());
      assert.equal(pgid, info.pid, 'the plugin leads its own process group');
    });
  }));

test('REQ-009-02 one JSON object per line, lines split across chunks reassembled, stderr never parsed', () =>
  withPlugin(async ({ entry, load }) => {
    await withRuntime(load([entry()]), async (runtime) => {
      const split = await compress(runtime, 'split');
      assert.equal(split.params.rawOutput, 'split', 'a reply written in two chunks arrives whole');
      const noisy = await runtime.compressors.log.compressLog({ gateName: 'test', rawOutput: 'stderr-fake', maxBytes: 4096, signal: new AbortController().signal });
      assert.notEqual(noisy.output, 'FAKE', 'a reply-shaped line on stderr is not a reply');
      assert.equal(JSON.parse(noisy.output).params.rawOutput, 'stderr-fake');
    });
  }));

test('REQ-009-03 the handshake sends apiVersion 1 and the options; a wrong reply is a ConfigError holding the stderr tail', () =>
  withPlugin(async ({ entry, load, logLines }) => {
    await withRuntime(load([entry({}, { flavour: 'mint' })]), async () => {
      const handshake = (await logLines()).find((l) => l.startsWith('handshake '));
      assert.ok(handshake, 'a handshake was sent');
      const params = JSON.parse(handshake.slice(handshake.indexOf('{')));
      assert.equal(params.apiVersion, 1);
      assert.equal(params.options.flavour, 'mint');
    });
    await assert.rejects(load([entry({}, { apiVersion: 2 })]), ConfigError, 'apiVersion 2');
    await assert.rejects(load([entry({}, { handshake: 'error', stderr: 'diagnostic: model file missing\n' })]), (/** @type {any} */ e) => {
      assert.ok(e instanceof ConfigError, String(e));
      assert.ok(e.message.includes('diagnostic: model file missing'), `the stderr tail is in the error: ${e.message}`);
      return true;
    });
    await assert.rejects(load([entry({}, { capabilities: ['compressor.compressLog', 'telepathy.read'] })]), (/** @type {any} */ e) => {
      assert.ok(e instanceof ConfigError && e.message.includes('telepathy.read'), String(e));
      return true;
    });
    await assert.rejects(load([entry({ timeout_ms: 1500 }, { handshake: 'hang' })]), ConfigError, 'a handshake that never answers');
    await assert.rejects(load([{ binary: './bin/no-such-plugin' }]), ConfigError, 'a binary that cannot start');
    for (const pid of handshakePids(await logLines())) assert.ok(await gone(pid), `handshake process ${pid} is gone`);
  }));

test('REQ-009-04 every capability becomes the matching extension and each call sends its input', () =>
  withPlugin(async ({ entry, load }) => {
    const capabilities = ['compressor.compressLog', 'compressor.sliceDiff', 'gate.run:lint', 'gate.run:screen:pre-auditor', 'decision.evaluate:local', 'stall.assess'];
    await withRuntime(load([entry({}, { name: 'engine', capabilities })], { decision: { provider: 'local' } }), async (runtime) => {
      const signal = new AbortController().signal;
      assert.equal(runtime.compressors.log.name, 'engine');
      assert.equal(runtime.compressors.diff.name, 'engine');
      assert.deepEqual(runtime.gates.postTest.map((/** @type {any} */ x) => x.name), ['lint']);
      assert.deepEqual(runtime.gates.preAuditor.map((/** @type {any} */ x) => x.name), ['screen']);
      assert.deepEqual(runtime.stallDetectors.map((/** @type {any} */ x) => x.name), ['engine']);

      const log = JSON.parse((await runtime.compressors.log.compressLog({ gateName: 'test', rawOutput: 'out', maxBytes: 10, signal })).output);
      assert.deepEqual(log.params, { gateName: 'test', rawOutput: 'out', maxBytes: 10 });
      const requirements = [{ id: 'REQ-042-01', kind: 'ubiquitous', text: 'THE SYSTEM SHALL work.', tracedTo: null }];
      const slice = JSON.parse((await runtime.compressors.diff.sliceDiff({ fullDiff: 'diff', requirements, changedFiles: [{ status: 'M', path: 'a.js' }], maxBytes: 99, signal })).diff);
      assert.deepEqual(slice.params, { fullDiff: 'diff', requirements, changedFiles: [{ status: 'M', path: 'a.js' }], maxBytes: 99 });

      const ctx = gateCtx();
      const gateResult = await runtime.gates.postTest[0].run(ctx);
      assert.equal(gateResult.status, 'pass');
      const sent = JSON.parse(gateResult.details).params;
      assert.equal(sent.gate, 'lint');
      assert.deepEqual(sent.ctx, await serializeGateCtx(ctx));

      const decision = await runtime.decision.evaluate({ state: { step: 3 }, questions: [{ id: 'q', type: 'noul', instructions: 'Is it done?' }], signal, timeoutMs: 500 });
      assert.deepEqual(JSON.parse(decision.details).params, { provider: 'local', state: { step: 3 }, questions: [{ id: 'q', type: 'noul', instructions: 'Is it done?' }], timeoutMs: 500 });

      const receipt = { spec: 'SPEC-042', round: 1, iteration: 2 };
      const stall = await runtime.stallDetectors[0].assess({ specId: 'SPEC-042', round: 1, recentReceipts: [receipt], currentReceipt: receipt, signal });
      assert.equal(stall.stalled, false);
      assert.deepEqual(JSON.parse(stall.reason).params, { specId: 'SPEC-042', round: 1, recentReceipts: [receipt], currentReceipt: receipt });
    });
  }));

test('REQ-009-05 a worker serves every call from one process, one call at a time', () =>
  withPlugin(async ({ entry, load, logLines }) => {
    await withRuntime(load([entry()]), async (runtime) => {
      const first = await compress(runtime, 'one');
      const second = await compress(runtime, 'two');
      assert.equal(first.pid, second.pid, 'the same process answers');
      const together = await Promise.all([compress(runtime, 'sleep:150'), compress(runtime, 'sleep:150'), compress(runtime, 'three')]);
      assert.ok(together.every((i) => i.pid === first.pid && i.overlap === false), `calls never overlap: ${JSON.stringify(together.map((i) => i.overlap))}`);
      assert.equal(handshakePids(await logLines()).length, 1, 'one handshake for the whole run');
    });
  }));

test('REQ-009-06 a oneshot plugin starts one process per call and ends its process group after each', () =>
  withPlugin(async ({ entry, load, logLines }) => {
    await withRuntime(load([entry({ mode: 'oneshot' }, { grandchild: true })]), async (runtime) => {
      const [loadTime] = handshakePids(await logLines());
      assert.ok(await gone(loadTime), 'the load-time handshake process is gone');
      const first = await compress(runtime, 'one');
      const second = await compress(runtime, 'two');
      assert.notEqual(first.pid, second.pid, 'one process per call');
      for (const info of [first, second]) {
        assert.ok(await gone(info.pid), `call process ${info.pid} is gone`);
        assert.ok(await gone(info.child), `its group (${info.child}) is gone`);
      }
      assert.equal(handshakePids(await logLines()).length, 3, 'each call handshakes again');
      const grandchildren = (await logLines()).filter((l) => l.startsWith('grandchild ')).map((l) => Number(l.split(' ')[1]));
      assert.equal(grandchildren.length, 3);
      for (const pid of grandchildren) assert.ok(await gone(pid), `grandchild ${pid} is gone`);
    });
  }));

test('REQ-009-07 a timeout or an abort ends the process group and rejects with TIMEOUT or ABORTED', () =>
  withPlugin(async ({ entry, load }) => {
    assert.equal(typeof PluginProtocolError, 'function', 'PluginProtocolError is exported');
    await withRuntime(load([entry({ timeout_ms: 1500 }, { grandchild: true })]), async (runtime) => {
      const before = await compress(runtime, 'pid');
      const started = Date.now();
      await assert.rejects(compress(runtime, 'sleep:20000'), protocolError('TIMEOUT'));
      assert.ok(Date.now() - started < 8000, 'the timeout ends the call');
      assert.ok(await gone(before.pid) && await gone(before.child), 'the worker and its group are gone');
      const after = await compress(runtime, 'pid');
      assert.notEqual(after.pid, before.pid, 'a terminated worker restarts for the next call');

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 150);
      await assert.rejects(compress(runtime, 'sleep:20000', controller.signal), protocolError('ABORTED'));
      assert.ok(await gone(after.pid) && await gone(after.child), 'an abort ends the group too');
    });
  }));

test('REQ-009-08 a worker that exits fails its call once, restarts once with a warning, and then gives up', () =>
  withPlugin(async ({ entry, load, logLines }) => {
    await withRuntime(load([entry()]), async (runtime) => {
      const first = await compress(runtime, 'pid');
      await assert.rejects(compress(runtime, 'crash'), protocolError('EXITED'));
      assert.equal(runtime.warnings.length, 1, `a warning records the exit: ${runtime.warnings}`);
      const second = await compress(runtime, 'pid');
      assert.notEqual(second.pid, first.pid, 'the worker restarted');
      assert.equal((await logLines()).filter((l) => l.endsWith(' crash')).length, 1, 'the failed call is not retried');
      await assert.rejects(compress(runtime, 'crash'), protocolError('EXITED'));
      await assert.rejects(compress(runtime, 'pid'), (/** @type {any} */ e) => e instanceof PluginProtocolError, 'no second restart');
      assert.equal(handshakePids(await logLines()).length, 2, 'exactly one restart');
    });
  }));

test('REQ-009-09 dispose sends shutdown, closes stdin, and ends a worker that stays after 2 seconds', () =>
  withPlugin(async ({ entry, load, logLines }) => {
    const polite = await load([entry()]);
    const info = await compress(polite, 'pid');
    await polite.dispose();
    const lines = await logLines();
    assert.ok(lines.includes(`shutdown ${info.pid}`), 'shutdown was sent');
    assert.ok(await gone(info.pid), 'the worker exited');

    const stubborn = await load([entry({}, { stubborn: true, grandchild: true })]);
    const held = await compress(stubborn, 'pid');
    const started = Date.now();
    await stubborn.dispose();
    const took = Date.now() - started;
    assert.ok((await logLines()).includes(`stdin-closed ${held.pid}`), 'stdin was closed');
    assert.ok(took >= 1500 && took < 9000, `the group is ended about 2 seconds after shutdown (${took} ms)`);
    assert.ok(!alive(held.pid) && await gone(held.child), 'nothing of the group is left');
  }));

test('REQ-009-10 the binary client documents that a plugin must exit when its stdin closes', async () => {
  const source = await readFile(new URL('../../../packages/core/src/plugins/binary-client.mjs', import.meta.url), 'utf8');
  const docs = (source.match(/\/\*\*[\s\S]*?\*\//g) ?? []).join('\n');
  assert.match(docs, /must exit when its stdin (is )?closes?/i);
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

test('REQ-009-12 terminateProcessGroup ends a whole group, killing it after the grace period', async () => {
  assert.equal(typeof terminateProcessGroup, 'function');
  const polite = spawn('sh', ['-c', 'sleep 30 & sleep 30'], { detached: true, stdio: 'ignore' });
  const politePid = /** @type {number} */ (polite.pid);
  await sleep(100);
  let started = Date.now();
  await terminateProcessGroup(politePid, { graceMs: 5000 });
  assert.ok(Date.now() - started < 2000, 'a group that obeys SIGTERM ends at once');
  assert.throws(() => process.kill(-politePid, 0), { code: 'ESRCH' });

  const stubborn = spawn('sh', ['-c', 'trap "" TERM; sleep 30 & sleep 30'], { detached: true, stdio: 'ignore' });
  const stubbornPid = /** @type {number} */ (stubborn.pid);
  await sleep(100);
  started = Date.now();
  await terminateProcessGroup(stubbornPid, { graceMs: 300 });
  const took = Date.now() - started;
  assert.ok(took >= 250 && took < 4000, `SIGKILL follows the grace period (${took} ms)`);
  assert.throws(() => process.kill(-stubbornPid, 0), { code: 'ESRCH' });
});

test('REQ-009-13 an error reply keeps its code; a line that is not JSON or answers another id is a PROTOCOL error', () =>
  withPlugin(async ({ entry, load }) => {
    await withRuntime(load([entry()]), async (runtime) => {
      await assert.rejects(compress(runtime, 'error'), (/** @type {any} */ e) => {
        protocolError('NOPE')(e);
        assert.ok(e.message.includes('plugin said no'), e.message);
        return true;
      });
      for (const cmd of ['garbage', 'wrong-id']) {
        const before = await compress(runtime, 'pid');
        await assert.rejects(compress(runtime, cmd), protocolError('PROTOCOL'));
        assert.ok(await gone(before.pid), `${cmd}: the plugin's group is ended`);
      }
    });
  }));

test('REQ-009-14 an optional binary plugin that cannot start or fails its handshake is a warning; a wrong version is not', () =>
  withPlugin(async ({ entry, load }) => {
    await withRuntime(
      load([
        { binary: './bin/no-such-plugin', optional: true },
        entry({ optional: true }, { handshake: 'error' }),
        entry({ optional: true, timeout_ms: 1500 }, { handshake: 'hang' }),
        entry({}, { name: 'kept' }),
      ]),
      (runtime) => {
        assert.equal(runtime.warnings.length, 3, `one warning per failed optional plugin: ${runtime.warnings}`);
        assert.ok(runtime.warnings.some((/** @type {string} */ w) => w.includes('no-such-plugin')), `${runtime.warnings}`);
        assert.ok(runtime.warnings.filter((/** @type {string} */ w) => w.includes(process.execPath)).length === 2, `${runtime.warnings}`);
        assert.equal(runtime.compressors.log.name, 'kept', 'loading continues');
      },
    );
    await assert.rejects(load([entry({ optional: true }, { apiVersion: 2 })]), ConfigError);
    await assert.rejects(load([entry({ optional: true }, { capabilities: ['telepathy.read'] })]), ConfigError);
  }));
