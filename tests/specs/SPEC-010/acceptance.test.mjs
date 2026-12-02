// SPEC-010 locked acceptance tests: plugins inside the loop, the goal runner
// and the CLI. Every run uses a throwaway project whose builder is the fake
// builder (or an adapter a plugin registers) and the probe plugin below,
// committed at tools/probe.mjs and driven by its options. The probe appends
// what it sees to events.ndjson in a directory outside the repository. The
// Auditor is a fake injected through `deps`, so whether it ran is observable.
// The core is imported as a namespace, so a missing export fails one test,
// not the whole file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath, mkdir, readdir } from 'node:fs/promises';
import { existsSync, appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeProject, makeRepo } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import * as core from '../../../packages/core/src/index.mjs';
import { main, USAGE } from '../../../packages/cli/src/main.mjs';

const { runGoal, resumeGoal, goalStatus, createStore, newState } = /** @type {any} */ (core);

const BIN = fileURLToPath(new URL('../../../packages/cli/bin/nyitl.mjs', import.meta.url));
const FAKE_TTY = 'data:text/javascript,process.stdin.isTTY = true; process.stdout.isTTY = true;';
const OK = 'test "$(cat src/value.txt 2>/dev/null)" = ok';
// Its output differs from the command text, which the prompt also shows.
const NOISY = "printf 'raw %s line' failure; exit 1";
const FAILING = { iterations: [[{ write: 'src/value.txt', content: 'no 1' }], [{ write: 'src/value.txt', content: 'no 2' }], [{ write: 'src/value.txt', content: 'no 3' }]] };
const RUN_OPTIONS = { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null };

// The probe plugin. Options: out (events directory), gates, adapter,
// compressor, decision, stall and hooks, each described where it is read.
const PROBE = `// The probe plugin of SPEC-010's locked tests, driven by its options.
import { appendFileSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');

function goalStatus() {
  const file = join(repo, '.nyitl', 'state.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).status : null;
}

function hookArgs(name, args) {
  if (name === 'beforeIteration') return { spec: args[0] && args[0].spec ? args[0].spec.id : null };
  if (name === 'onBreaker') return { spec: args[0] ? args[0].spec : null, reason: args[1] };
  return { spec: args[1] ? args[1].spec : null, verdict: args[1] ? args[1].verdict : null };
}

export default {
  name: 'probe',
  setup(registry, o) {
    const log = (event, data) => appendFileSync(join(o.out, 'events.ndjson'), JSON.stringify({ event, ...data }) + '\\n');
    log('setup', {
      locked: existsSync(join(repo, '.nyitl', 'run.lock')),
      head: readFileSync(join(repo, '.git', 'HEAD'), 'utf8').trim(),
      status: goalStatus(),
    });

    // gates: [{ name, phase?, status?, meta?, output?, write?, ask?, slice?, throws?, invalid? }]
    for (const g of o.gates || []) {
      registry.registerGate({
        name: g.name,
        ...(g.phase ? { phase: g.phase } : {}),
        async run(ctx) {
          log('gate', { name: g.name, gateMeta: ctx.gateMeta === undefined ? 'absent' : ctx.gateMeta, decisionIsNull: ctx.decision === null });
          if (g.write) writeFileSync(join(ctx.repoRoot, g.write), 'changed by the gate ' + g.name + '\\n');
          for (let i = 0; i < (g.ask || 0); i++) {
            const result = await ctx.decision.evaluate({ state: { asked: g.name }, questions: [{ id: 'q' + i, type: 'noul', instructions: 'Is it done?' }] });
            log('answer', { result });
          }
          if (g.slice) log('sliced', { result: await ctx.slicedDiff(g.slice === true ? undefined : g.slice) });
          if (g.throws) throw new Error('gate ' + g.name + ' broke');
          if (g.invalid) return { status: 'maybe' };
          const result = { status: g.status || 'pass', details: g.name + ' says ' + (g.status || 'pass') };
          if (g.output) result.output = g.output;
          if (g.meta) result.meta = g.meta;
          return result;
        },
      });
    }

    // adapter: { name, write?: { path: text }, throws? }
    if (o.adapter) {
      registry.registerAdapter(o.adapter.name, (options) => ({
        async run(input) {
          log('adapter', { options, cwd: input.cwd });
          if (o.adapter.throws) throw new Error('adapter broke');
          for (const [path, text] of Object.entries(o.adapter.write || {})) {
            mkdirSync(dirname(join(input.cwd, path)), { recursive: true });
            writeFileSync(join(input.cwd, path), text);
          }
          return { exitCode: 0, timedOut: false, stdoutTail: '', stderrTail: '', usage: { inputTokens: 1, outputTokens: 1, cacheTokens: 0, costUsd: 0 }, resultText: 'done' };
        },
      }));
    }

    // compressor: { name, log?: true|'throw'|'invalid'|'huge', diff?: true|'throw'|'invalid' }
    if (o.compressor) {
      const c = o.compressor;
      let calls = 0;
      registry.registerCompressor({
        name: c.name,
        ...(c.log ? {
          async compressLog(input) {
            calls += 1;
            log('compressLog', { gateName: input.gateName, rawOutput: input.rawOutput, maxBytes: input.maxBytes, signal: input.signal instanceof AbortSignal });
            if (c.log === 'throw') throw new Error('compressor broke');
            if (c.log === 'invalid') return { output: 42 };
            if (c.log === 'huge') return { output: 'é'.repeat(6000) + 'END' };
            return { output: '[compressed #' + calls + '] ' + input.gateName };
          },
        } : {}),
        ...(c.diff ? {
          async sliceDiff(input) {
            log('sliceDiff', {
              fullDiff: input.fullDiff,
              requirements: input.requirements.map((r) => r.id),
              changedFiles: input.changedFiles.map((f) => f.path),
              maxBytes: input.maxBytes === undefined ? 'absent' : input.maxBytes,
              signal: input.signal instanceof AbortSignal,
            });
            if (c.diff === 'throw') throw new Error('slicer broke');
            if (c.diff === 'invalid') return { diff: null };
            return { diff: 'sliced', byRequirement: { 'REQ-001-01': 'the slice of REQ-001-01' } };
          },
        } : {}),
      });
    }

    // decision: { name, usage? }
    if (o.decision) {
      registry.registerDecisionProvider(o.decision.name, {
        name: o.decision.name,
        async evaluate(input) {
          log('evaluate', { state: input.state, questions: input.questions, timeoutMs: input.timeoutMs, signal: input.signal instanceof AbortSignal });
          return { answers: { q0: { type: 'noul', probability: 0.9 } }, usage: o.decision.usage || null, latencyMs: 3 };
        },
      });
    }

    // stall: [{ name, stalledFrom?: n (stalled from the n-th call on), reason?, throws?, malformed?: 'stalled'|'reason' }]
    for (const d of o.stall || []) {
      let asked = 0;
      registry.registerStallDetector({
        name: d.name,
        async assess(input) {
          asked += 1;
          log('assess', {
            name: d.name,
            specId: input.specId,
            round: input.round,
            recent: input.recentReceipts.map((r) => r.iteration),
            current: input.currentReceipt.iteration,
            signal: input.signal instanceof AbortSignal,
          });
          if (d.throws) throw new Error('detector ' + d.name + ' broke');
          if (d.malformed === 'stalled') return { stalled: 'yes', reason: 'not a boolean' };
          if (d.malformed === 'reason') return { stalled: true, reason: 7 };
          return { stalled: d.stalledFrom !== undefined && asked >= d.stalledFrom, reason: d.reason || 'still moving' };
        },
      });
    }

    // hooks: [{ name, tag?, throws? }]
    for (const h of o.hooks || []) {
      registry.registerHook(h.name, async (...args) => {
        log('hook', { name: h.name, tag: h.tag || null, ...hookArgs(h.name, args) });
        if (h.throws) throw new Error('hook ' + (h.tag || h.name) + ' broke');
      });
    }

    return () => log('teardown', {});
  },
};
`;

/**
 * The receipt's gate names in canonical order.
 * @param {string[]} postTest
 * @param {string[]} preAuditor
 */
const canonical = (postTest, preAuditor) => ['scope', 'builder', 'db', 'test', 'verify-side-effects', ...postTest, ...preAuditor, 'auditor'];
const CFG_PASS = "gates: [{ name: 'cfg', async run() { note({ event: 'gate', name: 'cfg' }); return { status: 'pass', details: 'cfg passed' }; } }]";

/** @param {string} prefix */
const tempDir = async (prefix) => realpath(await mkdtemp(join(tmpdir(), prefix)));

/**
 * The events the probe (and the fake Auditor, and configuration code) wrote.
 * @param {string} out
 * @returns {Promise<any[]>}
 */
async function eventsIn(out) {
  const file = join(out, 'events.ndjson');
  if (!existsSync(file)) return [];
  return (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/**
 * An Auditor stand-in that records the gate meta it was handed.
 * @param {string} out
 */
const fakeAuditor = (out) => ({
  name: 'auditor',
  /** @param {any} ctx */
  async run(ctx) {
    appendFileSync(join(out, 'events.ndjson'), `${JSON.stringify({ event: 'gate', name: 'auditor', gateMeta: ctx.gateMeta === undefined ? 'absent' : ctx.gateMeta })}\n`);
    return { status: 'pass', details: 'the fake auditor passed' };
  },
});

/**
 * @param {any} receipt
 * @param {string} name
 */
function gate(receipt, name) {
  const found = receipt.gates.find((/** @type {any} */ g) => g.name === name);
  assert.ok(found, `no ${name} entry in ${JSON.stringify(receipt.gates.map((/** @type {any} */ g) => g.name))}`);
  return found;
}

/** @param {import('../../helpers/repo.mjs').TestRepo} p */
async function gitState(p) {
  return {
    head: await p.git('rev-parse', 'HEAD'),
    branches: await p.git('branch', '--list'),
    refs: await p.git('for-each-ref'),
    status: await p.git('status', '--porcelain', '--untracked-files=all'),
  };
}

/**
 * An in-process io: scripted stdin, captured stdout and stderr.
 * @param {string} cwd
 * @param {{input?: string, isTTY?: boolean}} [o]
 */
function scriptedIo(cwd, { input = '', isTTY = false } = {}) {
  const out = { text: '' };
  const err = { text: '' };
  /** @param {{text: string}} sink */
  const collect = (sink) => new Writable({
    write(chunk, _encoding, done) {
      sink.text += chunk;
      done();
    },
  });
  const stdin = new PassThrough();
  stdin.end(input);
  return { io: { stdin, stdout: collect(out), stderr: collect(err), isTTY, cwd }, out, err };
}

/**
 * Runs the real CLI in a child process.
 * @param {string[]} args
 * @param {{cwd: string, env: NodeJS.ProcessEnv, input?: string, tty?: boolean}} o
 */
function cli(args, { cwd, env, input = '', tty = false }) {
  const pre = tty ? ['--import', FAKE_TTY] : [];
  return spawnSync(process.execPath, [...pre, BIN, ...args], { cwd, env, input, encoding: 'utf8', timeout: 120000 });
}

/**
 * The environment of a CLI child whose home is `home`, with the user layer on.
 * @param {string} home
 * @param {Record<string, string>} extra
 */
function userEnv(home, extra) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, HOME: home };
  delete env.NYITL_NO_USER_CONFIG;
  delete env.XDG_CONFIG_HOME;
  return { ...env, ...extra };
}

/**
 * @typedef {object} Fixture
 * @property {import('../../helpers/repo.mjs').TestProject} p
 * @property {string} out
 * @property {() => Promise<any[]>} events
 * @property {(o?: object) => Promise<{r: any, logs: string[]}>} run
 * @property {(o?: object) => Promise<{r: any, logs: string[]}>} resume
 * @property {(n: number) => Promise<any>} receipt
 * @property {() => Promise<any>} state
 */

/**
 * A throwaway project with the probe committed at tools/probe.mjs and, unless
 * `probe` is null, declared with `out` plus the given options.
 * @param {{probe?: object|null, plugins?: object[], spec?: object, scenario?: object|((out: string) => object), config?: object,
 *   goal?: object, files?: Record<string, string>, extra?: string}} o
 * @param {(f: Fixture) => Promise<void>} fn
 */
async function withProject(o, fn) {
  const out = await tempDir('nyitl-events-');
  /** @type {object[]} */
  const probe = o.probe === null ? [] : [{ module: './tools/probe.mjs', options: { out, ...(o.probe ?? {}) } }];
  const scenario = typeof o.scenario === 'function' ? o.scenario(out) : o.scenario;
  /** @type {import('../../helpers/repo.mjs').TestProject|undefined} */
  let p;
  try {
    p = await makeProject({
      specs: [specText({ allow: ['src/**'], verifyTest: OK, commit: { type: 'feat', scope: 'core' }, .../** @type {any} */ (o.spec ?? {}) })],
      scenario: scenario ?? { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] },
      config: { plugins: [...probe, ...(o.plugins ?? [])], ...(o.config ?? {}) },
      goal: /** @type {any} */ (o.goal),
      files: { 'tools/probe.mjs': PROBE, ...(o.files ?? {}) },
    });
    const project = p;
    if (o.extra) {
      // Configuration code that JSON cannot carry: `note(event)` appends to the events.
      const base = (await project.read('nyitl.config.mjs')).replace(/^export default /, '').replace(/;\s*$/, '');
      await project.write('nyitl.config.mjs', [
        "import { appendFileSync } from 'node:fs';",
        `const note = (event) => appendFileSync(${JSON.stringify(join(out, 'events.ndjson'))}, JSON.stringify(event) + '\\n');`,
        `const base = ${base};`,
        `export default { ...base, ${o.extra} };`,
        '',
      ].join('\n'));
      await project.git('commit', '-qam', 'test: extend the configuration');
    }
    /** @param {(opts: any) => Promise<any>} fnOf @param {object} [opts] */
    const call = async (fnOf, opts = {}) => {
      /** @type {string[]} */
      const logs = [];
      const r = await fnOf({ cwd: project.dir, log: (/** @type {string} */ line) => logs.push(line), deps: { auditorGate: fakeAuditor(out) }, ...opts });
      return { r, logs };
    };
    await fn({
      p: project,
      out,
      events: () => eventsIn(out),
      run: (opts) => call(runGoal, opts),
      resume: (opts) => call(resumeGoal, opts),
      receipt: async (n) => JSON.parse(await project.read(`.nyitl/receipts/SPEC-001/${String(n).padStart(4, '0')}.json`)),
      state: async () => JSON.parse(await project.read('.nyitl/state.json')),
    });
  } finally {
    await p?.cleanup();
    await rm(out, { recursive: true, force: true });
  }
}

test('REQ-010-01 gates run in the canonical order, configuration gates before plugin post-test gates and pre-auditor gates last', async () => {
  await withProject({
    // Registered pre-auditor first: the phase, not the registration order, places it.
    probe: { gates: [{ name: 'review', phase: 'pre-auditor' }, { name: 'lint' }], stall: [{ name: 'idle', stalledFrom: 1 }] },
    extra: CFG_PASS,
  }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 4, r.message);
    const events = await t.events();
    assert.deepEqual(events.filter((e) => e.event === 'gate').map((e) => e.name), ['cfg', 'lint', 'review', 'auditor']);
    const receipt = await t.receipt(1);
    assert.deepEqual(receipt.gates.map((/** @type {any} */ g) => g.name), canonical(['cfg', 'lint'], ['review']));
    for (const name of ['verify-side-effects', 'cfg', 'lint', 'review', 'auditor']) assert.equal(gate(receipt, name).status, 'pass', name);
    assert.equal(events.filter((e) => e.event === 'assess').length, 0, 'a passing iteration asks no stall detector');
    for (const e of events.filter((x) => x.event === 'gate' && (x.name === 'lint' || x.name === 'review'))) {
      assert.equal(e.decisionIsNull, true, 'without a configured provider ctx.decision is null');
    }
  });
  // A failing test, and a tamper breaker before any gate, list them all as skipped, in the same order.
  const cases = [
    { spec: { verifyTest: 'false', budget: { max_iterations: 1 } }, verdict: 'fail' },
    { scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { write: 'tools/probe.mjs', content: 'export default {};\n' }]] }, verdict: 'breaker' },
  ];
  for (const c of cases) {
    await withProject({ probe: { gates: [{ name: 'review', phase: 'pre-auditor' }, { name: 'lint' }] }, extra: CFG_PASS, spec: c.spec, scenario: c.scenario }, async (t) => {
      const { r } = await t.run();
      assert.equal(r.exitCode, 2, r.message);
      const receipt = await t.receipt(1);
      assert.equal(receipt.verdict, c.verdict);
      assert.deepEqual(receipt.gates.map((/** @type {any} */ g) => g.name), canonical(['cfg', 'lint'], ['review']), c.verdict);
      for (const name of ['cfg', 'lint', 'review', 'auditor']) assert.equal(gate(receipt, name).status, 'skip', `${c.verdict}: ${name}`);
      assert.deepEqual((await t.events()).filter((e) => e.event === 'gate'), [], c.verdict);
    });
  }
});

test('REQ-010-02 a plugin gate that fails, throws or returns an invalid result fails and skips the gates after it and the auditor', async () => {
  const cases = [
    { gates: [{ name: 'lint', status: 'fail' }, { name: 'review', phase: 'pre-auditor' }], failed: 'lint', skipped: ['review', 'auditor'] },
    { gates: [{ name: 'lint', invalid: true }, { name: 'review', phase: 'pre-auditor' }], failed: 'lint', skipped: ['review', 'auditor'] },
    { gates: [{ name: 'lint' }, { name: 'review', phase: 'pre-auditor', throws: true }, { name: 'second', phase: 'pre-auditor' }], failed: 'review', skipped: ['second', 'auditor'] },
    {
      gates: [{ name: 'lint' }, { name: 'review', phase: 'pre-auditor' }],
      extra: "gates: [{ name: 'cfg', async run() { note({ event: 'gate', name: 'cfg' }); return { status: 'fail', details: 'cfg failed' }; } }]",
      failed: 'cfg',
      skipped: ['lint', 'review', 'auditor'],
    },
  ];
  for (const c of cases) {
    await withProject({ probe: { gates: c.gates }, extra: c.extra, spec: { budget: { max_iterations: 1 } } }, async (t) => {
      const { r } = await t.run();
      assert.equal(r.exitCode, 2, r.message);
      const receipt = await t.receipt(1);
      assert.equal(receipt.verdict, 'fail');
      const preAuditor = c.gates.filter((g) => g.phase === 'pre-auditor').map((g) => g.name);
      const postTest = [...(c.extra ? ['cfg'] : []), ...c.gates.filter((g) => !g.phase).map((g) => g.name)];
      assert.deepEqual(receipt.gates.map((/** @type {any} */ g) => g.name), canonical(postTest, preAuditor));
      assert.equal(gate(receipt, c.failed).status, 'fail', c.failed);
      const ran = (await t.events()).filter((e) => e.event === 'gate').map((e) => e.name);
      for (const name of c.skipped) {
        assert.equal(gate(receipt, name).status, 'skip', name);
        assert.ok(!ran.includes(name), `${name} must not run`);
      }
    });
  }
});

test('REQ-010-03 a gate that changes a locked or out-of-scope path is undone, fails verify-side-effects and skips the gates after it', async () => {
  const files = { 'src/locked.txt': 'original\n', 'README.md': 'readme\n' };
  const cases = [
    { gates: [{ name: 'lint', write: 'README.md' }, { name: 'review', phase: 'pre-auditor' }], path: 'README.md', skipped: ['review', 'auditor'] },
    { gates: [{ name: 'lint' }, { name: 'review', phase: 'pre-auditor', write: 'src/locked.txt' }], path: 'src/locked.txt', skipped: ['auditor'] },
  ];
  for (const c of cases) {
    await withProject({ probe: { gates: c.gates }, files, spec: { locked: ['src/locked.txt'], budget: { max_iterations: 1 } } }, async (t) => {
      const { r } = await t.run();
      assert.equal(r.exitCode, 2, r.message);
      assert.equal(await t.p.read(c.path), files[/** @type {keyof typeof files} */ (c.path)], `${c.path} is restored`);
      const receipt = await t.receipt(1);
      assert.equal(receipt.verdict, 'fail');
      assert.equal(gate(receipt, 'verify-side-effects').status, 'fail');
      assert.deepEqual(receipt.gates.map((/** @type {any} */ g) => g.name), canonical(['lint'], ['review']), 'verify-side-effects is listed once');
      assert.ok(receipt.violations.some((/** @type {any} */ v) => v.path === c.path), JSON.stringify(receipt.violations));
      const ran = (await t.events()).filter((e) => e.event === 'gate').map((e) => e.name);
      for (const name of c.skipped) {
        assert.equal(gate(receipt, name).status, 'skip', name);
        assert.ok(!ran.includes(name), `${name} must not run`);
      }
    });
  }
});

test('REQ-010-04 a gate meta lands in its receipt entry and in ctx.gateMeta of the gates after it', async () => {
  await withProject({
    probe: { gates: [{ name: 'lint', meta: { lines: 3 } }, { name: 'lint2', meta: { ok: true } }, { name: 'review', phase: 'pre-auditor', status: 'fail', meta: { score: 0 } }] },
    spec: { budget: { max_iterations: 1 } },
  }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    const receipt = await t.receipt(1);
    assert.deepEqual(gate(receipt, 'lint').meta, { lines: 3 });
    assert.deepEqual(gate(receipt, 'review').meta, { score: 0 });
    assert.equal(gate(receipt, 'scope').meta ?? null, null, 'a gate without meta carries none');
    const ran = (await t.events()).filter((e) => e.event === 'gate');
    assert.deepEqual(ran.find((e) => e.name === 'lint').gateMeta, {}, 'empty before any meta');
    assert.deepEqual(ran.find((e) => e.name === 'lint2').gateMeta, { lint: { lines: 3 } }, 'within one phase');
    assert.deepEqual(ran.find((e) => e.name === 'review').gateMeta, { lint: { lines: 3 }, lint2: { ok: true } }, 'across phases');
  });
  // A passing pre-auditor screen hands its scores to the Auditor, and the closed receipt keeps them.
  await withProject({ probe: { gates: [{ name: 'review', phase: 'pre-auditor', meta: { score: 1 } }] } }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 4, r.message);
    const auditor = (await t.events()).find((e) => e.event === 'gate' && e.name === 'auditor');
    assert.deepEqual(auditor.gateMeta, { review: { score: 1 } });
    assert.deepEqual(gate(await t.receipt(1), 'review').meta, { score: 1 });
  });
});

test('REQ-010-05 a failed gate output passes through the log compressor, while the failure signature keeps the raw output', async () => {
  await withProject({
    probe: { compressor: { name: 'squeeze', log: true } },
    spec: { verifyTest: NOISY, budget: { max_iterations: 2 } },
    scenario: (out) => ({ iterations: [[{ write: 'src/a.txt', content: '1' }], [{ write: 'src/a.txt', content: '2' }, { savePrompt: join(out, 'prompt-2.txt') }]] }),
  }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    const [first, second] = [await t.receipt(1), await t.receipt(2)];
    assert.equal(gate(first, 'test').outputTail, '[compressed #1] test');
    assert.equal(gate(second, 'test').outputTail, '[compressed #2] test');
    assert.notEqual(first.failureSignature, null);
    assert.equal(first.failureSignature, second.failureSignature, 'the signature comes from the raw output');
    const calls = (await t.events()).filter((e) => e.event === 'compressLog');
    assert.equal(calls.length, 2, 'only the failed gate with output is compressed');
    for (const c of calls) {
      assert.equal(c.gateName, 'test');
      assert.match(c.rawOutput, /raw failure line/);
      assert.equal(c.maxBytes, 8192);
      assert.equal(c.signal, true);
    }
    const prompt = await readFile(join(t.out, 'prompt-2.txt'), 'utf8');
    assert.match(prompt, /\[compressed #1\] test/);
    assert.doesNotMatch(prompt, /raw failure line/);
  });
  // The receipt keeps the last 8 KiB of what the compressor returns.
  await withProject({ probe: { compressor: { name: 'squeeze', log: 'huge' } }, spec: { verifyTest: NOISY, budget: { max_iterations: 1 } } }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    const kept = gate(await t.receipt(1), 'test').outputTail;
    assert.ok(Buffer.byteLength(kept) <= 8192 && Buffer.byteLength(kept) > 8000, String(Buffer.byteLength(kept)));
    assert.ok(kept.endsWith('END'));
    assert.ok(kept.startsWith('é'), 'cut on a character boundary');
  });
  // Any failed gate with output, a plugin gate included; never a passing gate's output or a failure without output.
  await withProject({
    probe: { compressor: { name: 'squeeze', log: true }, gates: [{ name: 'noisy-pass', output: 'pass output' }, { name: 'noisy-fail', phase: 'pre-auditor', status: 'fail', output: 'pre-auditor raw' }] },
    spec: { budget: { max_iterations: 1 } },
  }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    const calls = (await t.events()).filter((e) => e.event === 'compressLog');
    assert.deepEqual(calls.map((c) => [c.gateName, c.rawOutput]), [['noisy-fail', 'pre-auditor raw']]);
    const receipt = await t.receipt(1);
    assert.equal(gate(receipt, 'noisy-fail').outputTail, '[compressed #1] noisy-fail');
    assert.equal(gate(receipt, 'noisy-pass').outputTail, 'pass output');
  });
  await withProject({ probe: { compressor: { name: 'squeeze', log: true }, gates: [{ name: 'quiet', status: 'fail' }] }, spec: { budget: { max_iterations: 1 } } }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    assert.equal(gate(await t.receipt(1), 'quiet').status, 'fail');
    assert.equal((await t.events()).filter((e) => e.event === 'compressLog').length, 0);
  });
});

test('REQ-010-06 a log compressor that throws or returns no string output falls back to the raw tail with a warning', async () => {
  for (const mode of ['throw', 'invalid']) {
    await withProject({ probe: { compressor: { name: 'squeeze', log: mode } }, spec: { verifyTest: NOISY, budget: { max_iterations: 1 } } }, async (t) => {
      const { r } = await t.run();
      assert.equal(r.exitCode, 2, r.message);
      const receipt = await t.receipt(1);
      assert.match(gate(receipt, 'test').outputTail, /raw failure line/, mode);
      assert.ok(receipt.warnings.some((/** @type {string} */ w) => w.includes('squeeze')), `${mode}: ${JSON.stringify(receipt.warnings)}`);
    });
  }
});

test('REQ-010-07 ctx.slicedDiff returns the diff compressor result, or the full diff when there is none or it fails', async () => {
  await withProject({ probe: { compressor: { name: 'slicer', diff: true }, gates: [{ name: 'lint', slice: { maxBytes: 1234 } }] } }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 4, r.message);
    const events = await t.events();
    const call = events.find((e) => e.event === 'sliceDiff');
    assert.match(call.fullDiff, /src\/value\.txt/);
    assert.deepEqual(call.requirements, ['REQ-001-01']);
    assert.deepEqual(call.changedFiles, ['src/value.txt']);
    assert.equal(call.maxBytes, 1234);
    assert.equal(call.signal, true);
    assert.deepEqual(events.find((e) => e.event === 'sliced').result, { diff: 'sliced', byRequirement: { 'REQ-001-01': 'the slice of REQ-001-01' } });
  });
  // No diff compressor: the full diff, without a warning.
  await withProject({ probe: { gates: [{ name: 'lint', slice: true }] } }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 4, r.message);
    const result = (await t.events()).find((e) => e.event === 'sliced').result;
    assert.deepEqual(Object.keys(result), ['diff']);
    assert.match(result.diff, /src\/value\.txt/);
    assert.ok(!(await t.receipt(1)).warnings.some((/** @type {string} */ w) => /slic|diff/i.test(w)));
  });
  // A failing slicer: the full diff, and a warning naming it.
  for (const mode of ['throw', 'invalid']) {
    await withProject({ probe: { compressor: { name: 'slicer', diff: mode }, gates: [{ name: 'lint', slice: true }] } }, async (t) => {
      const { r } = await t.run();
      assert.equal(r.exitCode, 4, r.message);
      const events = await t.events();
      assert.equal(events.find((e) => e.event === 'sliceDiff').maxBytes, 'absent', 'no maxBytes without opts');
      assert.match(events.find((e) => e.event === 'sliced').result.diff, /src\/value\.txt/, mode);
      assert.ok((await t.receipt(1)).warnings.some((/** @type {string} */ w) => w.includes('slicer')), mode);
    });
  }
});

test('REQ-010-08 ctx.decision calls the configured provider and its usage counts toward the spec and goal budgets', async () => {
  const decisionUsage = { inputTokens: 100, outputTokens: 50, cacheTokens: 0, costUsd: 0.25 };
  const builderUsage = { inputTokens: 10, outputTokens: 0, cacheTokens: 0, costUsd: 0.01 };
  await withProject({
    probe: { decision: { name: 'oracle', usage: decisionUsage }, gates: [{ name: 'ask', ask: 2 }] },
    config: { decision: { provider: 'oracle', timeout_ms: 1234 } },
    scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { usage: builderUsage }]] },
  }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 4, r.message);
    const events = await t.events();
    const asked = events.filter((e) => e.event === 'evaluate');
    assert.deepEqual(asked.map((e) => e.questions.map((/** @type {any} */ q) => q.id)), [['q0'], ['q1']]);
    for (const e of asked) {
      assert.deepEqual(e.state, { asked: 'ask' });
      assert.equal(e.timeoutMs, 1234);
      assert.equal(e.signal, true);
    }
    const answer = events.find((e) => e.event === 'answer').result;
    assert.equal(answer.answers.q0.probability, 0.9);
    assert.equal(answer.latencyMs, 3);
    const s = await t.state();
    assert.equal(s.specs['SPEC-001'].tokens, 310);
    assert.ok(Math.abs(s.specs['SPEC-001'].costUsd - 0.51) < 1e-9, String(s.specs['SPEC-001'].costUsd));
    assert.equal(s.totals.tokens, 310);
  });
  // The goal budget counts it: the builder alone (0.01) stays under 0.3, its decisions do not.
  await withProject({
    probe: { decision: { name: 'oracle', usage: decisionUsage }, gates: [{ name: 'ask', ask: 2, status: 'fail' }] },
    config: { decision: { provider: 'oracle' } },
    goal: { id: 'GOAL-test', specs: ['SPEC-001'], budget: { max_usd: 0.3 } },
    scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, { usage: builderUsage }]] },
  }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    const s = await t.state();
    assert.equal(s.breakerReason, 'max_usd');
    assert.equal(s.specs['SPEC-001'].iterations, 1);
    assert.equal((await t.events()).find((e) => e.event === 'evaluate').timeoutMs, 30000, 'the default timeout');
  });
});

test('REQ-010-09 run and resume load the plugins under the lock, before the branch and the running status, and dispose of them once', async () => {
  await withProject({ probe: { gates: [{ name: 'lint' }] }, plugins: [{ module: './tools/missing.mjs', optional: true }] }, async (t) => {
    const { r, logs } = await t.run();
    assert.equal(r.exitCode, 4, r.message);
    const events = await t.events();
    assert.deepEqual(events[0], { event: 'setup', locked: true, head: 'ref: refs/heads/main', status: null });
    assert.equal(events.filter((e) => e.event === 'teardown').length, 1);
    assert.equal(events.at(-1).event, 'teardown');
    assert.ok(logs.some((l) => /^warning: .*missing\.mjs/.test(l)), logs.join('\n'));
  });
  // A breaker, then a resume: one load and one dispose each.
  await withProject({
    probe: { gates: [{ name: 'lint', status: 'fail' }] },
    plugins: [{ module: './tools/missing.mjs', optional: true }],
    spec: { budget: { max_iterations: 1 } },
  }, async (t) => {
    const first = await t.run();
    assert.equal(first.r.exitCode, 2, first.r.message);
    assert.equal((await t.events()).filter((e) => e.event === 'teardown').length, 1);
    const second = await t.resume({ maxIterations: 2 });
    assert.equal(second.r.exitCode, 2, second.r.message);
    assert.ok(second.logs.some((l) => /^warning: .*missing\.mjs/.test(l)), second.logs.join('\n'));
    const events = await t.events();
    const setups = events.filter((e) => e.event === 'setup');
    assert.equal(setups.length, 2);
    assert.deepEqual(setups[1], { event: 'setup', locked: true, head: 'ref: refs/heads/nyitl/GOAL-test', status: 'breaker' });
    assert.equal(events.filter((e) => e.event === 'teardown').length, 2);
    assert.equal(events.at(-1).event, 'teardown');
  });
  // Whatever the outcome: a builder that throws still gets the plugins disposed.
  await withProject({ probe: { adapter: { name: 'echo', throws: true } }, config: { builder: { adapter: 'echo' } } }, async (t) => {
    await t.run().catch(() => {});
    const events = await t.events();
    assert.ok(events.some((e) => e.event === 'adapter'), 'the throwing adapter ran');
    assert.equal(events.filter((e) => e.event === 'teardown').length, 1);
    assert.equal(events.at(-1).event, 'teardown');
  });
});

test('REQ-010-10 a dry run loads, reports and disposes of the plugins without touching git or .nyitl/', async () => {
  await withProject({ probe: { gates: [{ name: 'lint' }] }, plugins: [{ module: './tools/missing.mjs', optional: true }] }, async (t) => {
    const before = await gitState(t.p);
    const { r, logs } = await t.run({ dryRun: true });
    assert.equal(r.exitCode, 0, r.message);
    assert.match([...logs, r.message].join('\n'), /^warning: .*missing\.mjs/m, 'in the output or the log');
    const events = await t.events();
    assert.deepEqual(events.map((e) => e.event), ['setup', 'teardown']);
    assert.equal(events[0].locked, false);
    assert.equal(existsSync(join(t.p.dir, '.nyitl')), false);
    assert.deepEqual(await gitState(t.p), before);
  });
  await withProject({ probe: null, plugins: [{ module: './tools/nope.mjs' }] }, async (t) => {
    const before = await gitState(t.p);
    const { r } = await t.run({ dryRun: true });
    assert.equal(r.exitCode, 1, r.message);
    assert.match(r.message, /nope\.mjs/);
    assert.equal(existsSync(join(t.p.dir, '.nyitl')), false);
    assert.deepEqual(await gitState(t.p), before);
  });
});

test('REQ-010-11 --config resolves against the starting directory, is stored in runOptions and reloaded by resume and status', async () => {
  // Outside the repository: stored absolute; resume and status load it again.
  await withProject({ probe: null, scenario: FAILING }, async (t) => {
    const ext = join(t.out, 'run.config.mjs');
    const plugins = [{ module: './tools/probe.mjs', options: { out: t.out, hooks: [{ name: 'beforeIteration' }] } }];
    await writeFile(ext, `export default ${JSON.stringify({ budget: { max_iterations: 1 }, plugins })};\n`);
    const first = await t.run({ configPath: ext });
    assert.equal(first.r.exitCode, 2, first.r.message);
    assert.equal((await t.state()).breakerReason, 'max_iterations');
    assert.equal((await t.state()).runOptions.configPath, ext);
    const second = await t.resume({ maxIterations: 2 });
    assert.equal(second.r.exitCode, 2, second.r.message);
    assert.equal((await t.events()).filter((e) => e.event === 'hook').length, 2, 'resume loads the same file');
    assert.equal((await t.state()).runOptions.configPath, ext);
    await writeFile(ext, 'export default { nope: true };\n');
    const status = await goalStatus({ cwd: t.p.dir });
    assert.ok(status.blocked.some((/** @type {string} */ b) => b.includes('nope')), JSON.stringify(status.blocked));
  });
  // Inside the repository, from a subdirectory: stored repository-relative.
  await withProject({ probe: null, scenario: FAILING, files: { 'conf/alt.mjs': 'export default { budget: { max_iterations: 1 } };\n', 'src/.keep': '' } }, async (t) => {
    const { r } = await t.run({ cwd: join(t.p.dir, 'src'), configPath: '../conf/alt.mjs' });
    assert.equal(r.exitCode, 2, r.message);
    const s = await t.state();
    assert.equal(s.runOptions.configPath, 'conf/alt.mjs');
    assert.equal(s.breakerReason, 'max_iterations');
    assert.equal(s.specs['SPEC-001'].iterations, 1);
  });
  // Without --config: left out, as SPEC-000 compares runOptions whole.
  await withProject({ probe: null, scenario: FAILING, spec: { budget: { max_iterations: 1 } } }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    assert.equal('configPath' in (await t.state()).runOptions, false);
  });
  // The CLI flag, relative to the current directory.
  await withProject({ probe: null, files: { 'conf/alt.mjs': 'export default { budget: { max_iterations: 1 } };\n', 'src/.keep': '' } }, async (t) => {
    const ok = scriptedIo(join(t.p.dir, 'src'));
    assert.equal(await main(['run', '--dry-run', '--config', '../conf/alt.mjs'], ok.io), 0, ok.err.text);
    assert.match(ok.out.text, /SPEC-001 budget: max_iterations=1\b/);
    const missing = scriptedIo(t.p.dir);
    assert.equal(await main(['run', '--dry-run', '--config', 'conf/ghost.mjs'], missing.io), 1);
    assert.match(missing.err.text, /ghost\.mjs/);
    assert.match(USAGE, /--config <path>/);
  });
});

test('REQ-010-12 a state.json without runOptions.configPath resumes as if it were null', async () => {
  await withProject({
    probe: null,
    scenario: FAILING,
    spec: { budget: { max_iterations: 1 } },
    files: { '.gitignore': '.nyitl/\nnyitl.local.mjs\n' },
  }, async (t) => {
    const first = await t.run();
    assert.equal(first.r.exitCode, 2, first.r.message);
    const s = await t.state();
    delete s.runOptions.configPath;
    await writeFile(join(t.p.dir, '.nyitl', 'state.json'), `${JSON.stringify(s, null, 2)}\n`);
    // A null configPath means the default local layer, which declares the probe.
    const plugins = [{ module: './tools/probe.mjs', options: { out: t.out, hooks: [{ name: 'beforeIteration' }] } }];
    await writeFile(join(t.p.dir, 'nyitl.local.mjs'), `export default ${JSON.stringify({ plugins })};\n`);
    const second = await t.resume({ maxIterations: 2 });
    assert.equal(second.r.exitCode, 2, second.r.message);
    assert.equal((await t.events()).filter((e) => e.event === 'hook').length, 1);
    assert.equal((await t.state()).runOptions.configPath ?? null, null);
  });
});

test('REQ-010-13 the CLI passes the XDG or home user configuration unless NYITL_NO_USER_CONFIG=1', async () => {
  const home = await tempDir('nyitl-home-');
  const xdg = await tempDir('nyitl-xdg-');
  try {
    await mkdir(join(home, '.config', 'nyitl'), { recursive: true });
    await writeFile(join(home, '.config', 'nyitl', 'config.mjs'), 'export default { budget: { max_iterations: 6 } };\n');
    await mkdir(join(xdg, 'nyitl'), { recursive: true });
    await writeFile(join(xdg, 'nyitl', 'config.mjs'), 'export default { budget: { max_iterations: 5 } };\n');
    await withProject({ probe: null }, async (t) => {
      /** @param {Record<string, string>} extra */
      const dry = (extra) => cli(['run', '--dry-run'], { cwd: t.p.dir, env: userEnv(home, extra) });
      const viaXdg = dry({ XDG_CONFIG_HOME: xdg });
      assert.equal(viaXdg.status, 0, viaXdg.stderr);
      assert.match(viaXdg.stdout, /SPEC-001 budget: max_iterations=5\b/);
      assert.match(dry({}).stdout, /SPEC-001 budget: max_iterations=6\b/, 'the home path without XDG_CONFIG_HOME');
      assert.match(dry({ XDG_CONFIG_HOME: 'relative/xdg' }).stdout, /SPEC-001 budget: max_iterations=6\b/, 'a relative XDG_CONFIG_HOME does not count');
      assert.match(dry({ XDG_CONFIG_HOME: xdg, NYITL_NO_USER_CONFIG: '1' }).stdout, /SPEC-001 budget: max_iterations=8\b/);
    });
    // status, resume and verify read it too: a broken user configuration shows up in each.
    await writeFile(join(xdg, 'nyitl', 'config.mjs'), 'export default { nope: true };\n');
    await withProject({ probe: null }, async (t) => {
      const state = newState({ goalId: 'GOAL-test', branch: 'main', runOptions: RUN_OPTIONS });
      state.status = 'paused';
      await createStore(t.p.dir).writeState(state);
      const env = userEnv(home, { XDG_CONFIG_HOME: xdg });
      assert.match(cli(['status'], { cwd: t.p.dir, env }).stdout, /blocked: .*nope/);
      const resumed = cli(['resume'], { cwd: t.p.dir, env });
      assert.equal(resumed.status, 1, resumed.stdout);
      assert.match(resumed.stderr, /nope/);
      const verified = cli(['verify'], { cwd: t.p.dir, env, tty: true });
      assert.equal(verified.status, 1, verified.stdout);
      assert.match(verified.stderr, /nope/);
      assert.doesNotMatch(cli(['status'], { cwd: t.p.dir, env: { ...env, NYITL_NO_USER_CONFIG: '1' } }).stdout, /nope/);
    });
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(xdg, { recursive: true, force: true });
  }
});

test('REQ-010-14 a stall detector trips the stall breaker early, seeing the round receipts newest first', async () => {
  await withProject({ probe: { stall: [{ name: 'circles', stalledFrom: 2, reason: 'going in circles' }] }, scenario: FAILING }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    assert.match(r.message, /stall/);
    assert.match(r.message, /going in circles/);
    const s = await t.state();
    assert.equal(s.breakerReason, 'stall');
    assert.equal(s.specs['SPEC-001'].iterations, 2);
    const asked = (await t.events()).filter((e) => e.event === 'assess');
    assert.deepEqual(asked.map(({ specId, round, recent, current, signal }) => ({ specId, round, recent, current, signal })), [
      { specId: 'SPEC-001', round: 1, recent: [1], current: 1, signal: true },
      { specId: 'SPEC-001', round: 1, recent: [2, 1], current: 2, signal: true },
    ]);
  });
  // The ten newest receipts of the round, the current one first.
  await withProject({ probe: { stall: [{ name: 'late', stalledFrom: 11, reason: 'late stall' }] }, scenario: FAILING, spec: { budget: { max_iterations: 20, stall_limit: 20 } } }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    assert.match(r.message, /late stall/);
    const last = (await t.events()).filter((e) => e.event === 'assess').at(-1);
    assert.deepEqual([last.current, last.recent], [11, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]]);
  });
  // The first detector, in registration order, that answers stalled names the breaker.
  await withProject({ probe: { stall: [{ name: 'first', stalledFrom: 1, reason: 'reason one' }, { name: 'second', stalledFrom: 1, reason: 'reason two' }] }, scenario: FAILING }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    assert.match(r.message, /reason one/);
    assert.doesNotMatch(r.message, /reason two/);
    assert.equal((await t.state()).specs['SPEC-001'].iterations, 1);
  });
  // A budget breaker comes first.
  await withProject({ probe: { stall: [{ name: 'circles', stalledFrom: 1, reason: 'going in circles' }] }, scenario: FAILING, spec: { budget: { max_iterations: 1 } } }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    assert.equal((await t.state()).breakerReason, 'max_iterations');
    assert.equal((await t.events()).filter((e) => e.event === 'assess').length, 0);
  });
  // So does the deterministic stall check: an iteration that changes nothing reaches stall_limit 1.
  await withProject({ probe: { stall: [{ name: 'circles', stalledFrom: 1, reason: 'going in circles' }] }, scenario: { iterations: [[]] }, spec: { budget: { stall_limit: 1 } } }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    assert.equal((await t.state()).breakerReason, 'stall');
    assert.doesNotMatch(r.message, /going in circles/);
    assert.equal((await t.events()).filter((e) => e.event === 'assess').length, 0);
  });
});

test('REQ-010-15 a failing or malformed stall detector is a warning, and the deterministic stall check still trips', async () => {
  await withProject({
    probe: { stall: [{ name: 'broken', throws: true }, { name: 'garbled', malformed: 'stalled' }, { name: 'half', malformed: 'reason' }, { name: 'calm' }] },
    scenario: { iterations: [[]] },
    spec: { budget: { stall_limit: 2 } },
  }, async (t) => {
    const { r, logs } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    assert.match(r.message, /2 iterations without progress/);
    const s = await t.state();
    assert.equal(s.breakerReason, 'stall');
    assert.equal(s.specs['SPEC-001'].iterations, 2);
    assert.deepEqual((await t.events()).filter((e) => e.event === 'assess').map((e) => e.name), ['broken', 'garbled', 'half', 'calm']);
    const receipt = await t.receipt(1);
    for (const name of ['broken', 'garbled', 'half']) {
      assert.ok(logs.some((l) => l.startsWith('warning:') && l.includes(name)), `${name}: ${logs.join('\n')}`);
      assert.ok(receipt.warnings.some((/** @type {string} */ w) => w.includes(name)), `${name}: ${JSON.stringify(receipt.warnings)}`);
    }
  });
});

test('REQ-010-16 store.machineReceipts returns the newest non-paused receipts of a round, newest first', async () => {
  const repo = await makeRepo();
  try {
    const store = createStore(repo.dir);
    /** @param {number} iteration @param {number} round @param {string} verdict */
    const write = (iteration, round, verdict) => store.writeReceipt({
      spec: 'SPEC-001', round, iteration, startedAt: '2026-12-02T00:00:00.000Z', endedAt: '2026-12-02T00:00:01.000Z',
      builder: { adapter: 'command', exitCode: 0, timedOut: false, usage: { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null } },
      diff: { files: [], insertions: 0, deletions: 0, treeHash: '' }, violations: [], gates: [],
      failureSignature: verdict === 'fail' ? 'sig' : null, verdict, checkpoint: null, warnings: [],
    });
    await write(1, 1, 'fail');
    await write(2, 1, 'paused');
    await write(3, 1, 'breaker');
    await write(4, 2, 'fail');
    await write(5, 2, 'fail');
    await write(10, 2, 'fail');
    await writeFile(join(repo.dir, '.nyitl', 'receipts', 'SPEC-001', 'verification-1.json'), '{"spec":"SPEC-001","kind":"human-verification","round":1}\n');
    /** @param {string} spec @param {number} round @param {number} limit */
    const iterations = async (spec, round, limit) => (await store.machineReceipts(spec, round, limit)).map((/** @type {any} */ r) => r.iteration);
    assert.deepEqual(await iterations('SPEC-001', 1, 10), [3, 1]);
    assert.deepEqual(await iterations('SPEC-001', 1, 1), [3]);
    assert.deepEqual(await iterations('SPEC-001', 2, 10), [10, 5, 4]);
    assert.deepEqual(await iterations('SPEC-001', 2, 2), [10, 5]);
    assert.deepEqual(await iterations('SPEC-001', 3, 10), []);
    assert.deepEqual(await iterations('SPEC-404', 1, 10), []);
  } finally {
    await repo.cleanup();
  }
});

test('REQ-010-17 the builder editing nyitl.local.mjs, the --config file or a repository-local plugin trips the tamper breaker', async () => {
  const edit = 'export default { budget: { max_iterations: 99 } };\n';
  /** @type {{label: string, files?: Record<string, string>, configPath?: (out: string) => string, target: (out: string) => string}[]} */
  const cases = [
    { label: 'nyitl.local.mjs', files: { '.gitignore': '.nyitl/\nnyitl.local.mjs\n', 'nyitl.local.mjs': 'export default {};\n' }, target: () => 'nyitl.local.mjs' },
    { label: 'a repository-local plugin', target: () => 'tools/probe.mjs' },
    { label: '--config inside the repository', files: { 'conf/alt.mjs': 'export default {};\n' }, configPath: () => 'conf/alt.mjs', target: () => 'conf/alt.mjs' },
    { label: '--config outside the repository', configPath: (out) => join(out, 'run.config.mjs'), target: (out) => join(out, 'run.config.mjs') },
  ];
  for (const c of cases) {
    await withProject({
      files: c.files,
      scenario: (out) => ({ iterations: [[{ write: 'src/value.txt', content: 'ok' }, { write: c.target(out), content: edit }]] }),
    }, async (t) => {
      const configPath = c.configPath?.(t.out);
      if (configPath && isAbsolute(configPath)) await writeFile(configPath, 'export default {};\n');
      const { r } = await t.run(configPath ? { configPath } : {});
      assert.equal(r.exitCode, 2, `${c.label}: ${r.message}`);
      assert.equal((await t.state()).breakerReason, 'tamper', c.label);
    });
  }
});

test('REQ-010-18 a plugin adapter builds, configured or chosen with --adapter', async () => {
  await withProject({
    probe: { adapter: { name: 'echo', write: { 'src/value.txt': 'ok' } } },
    config: { builder: { adapter: 'echo', options: { flavour: 'mild' } } },
  }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 4, r.message);
    const used = (await t.events()).filter((e) => e.event === 'adapter');
    assert.equal(used.length, 1);
    assert.deepEqual(used[0].options, { flavour: 'mild' });
    assert.equal(used[0].cwd, t.p.dir);
    assert.equal((await t.receipt(1)).builder.adapter, 'echo');
  });
  // A dry run accepts it too, configured or chosen.
  await withProject({ probe: { adapter: { name: 'echo' } }, config: { builder: { adapter: 'echo' } } }, async (t) => {
    for (const opts of [{ dryRun: true }, { dryRun: true, adapter: 'echo' }]) {
      const { r } = await t.run(opts);
      assert.equal(r.exitCode, 0, r.message);
    }
  });
  await withProject({ probe: { adapter: { name: 'echo', write: { 'src/value.txt': 'ok' } } } }, async (t) => {
    const { r } = await t.run({ adapter: 'echo' });
    assert.equal(r.exitCode, 4, r.message);
    assert.deepEqual((await t.events()).find((e) => e.event === 'adapter').options, {});
    assert.equal((await t.receipt(1)).builder.adapter, 'echo');
  });
});

test('REQ-010-19 an adapter nobody registers is a ConfigError naming it, before any branch, state or iteration', async () => {
  await withProject({ probe: { adapter: { name: 'echo' } }, config: { builder: { adapter: 'ghost' } } }, async (t) => {
    const before = await gitState(t.p);
    const dry = await t.run({ dryRun: true });
    assert.equal(dry.r.exitCode, 1, dry.r.message);
    assert.match(dry.r.message, /ghost/);
    for (const opts of [{}, { adapter: 'phantom' }]) {
      const name = 'adapter' in opts ? 'phantom' : 'ghost';
      const { r } = await t.run(opts);
      assert.equal(r.exitCode, 1, r.message);
      assert.match(r.message, new RegExp(name));
      assert.deepEqual(await gitState(t.p), before, name);
      assert.equal(existsSync(join(t.p.dir, '.nyitl', 'state.json')), false, name);
      assert.equal(existsSync(join(t.p.dir, '.nyitl', 'run.lock')), false, name);
    }
    const events = await t.events();
    assert.equal(events.filter((e) => e.event === 'adapter').length, 0);
    assert.equal(events.filter((e) => e.event === 'setup').length, 3, 'the dry run and both runs loaded the plugins');
    assert.equal(events.filter((e) => e.event === 'teardown').length, 3);
  });
});

test('REQ-010-20 plugin hooks run after the configuration hook, each failure on its own, without changing the verdict', async () => {
  await withProject({
    probe: {
      hooks: [
        { name: 'beforeIteration' },
        { name: 'afterGates', tag: 'first', throws: true }, { name: 'afterGates', tag: 'second' },
        { name: 'onSpecBuilt', tag: 'first', throws: true }, { name: 'onSpecBuilt', tag: 'second' },
      ],
    },
    extra: "hooks: { afterGates: () => { note({ event: 'config-hook', name: 'afterGates' }); throw new Error('config hook broke'); }, onSpecBuilt: () => note({ event: 'config-hook', name: 'onSpecBuilt' }) }",
  }, async (t) => {
    const { r } = await t.run();
    assert.equal(r.exitCode, 4, r.message);
    const events = (await t.events()).filter((e) => e.event === 'hook' || e.event === 'config-hook');
    assert.deepEqual(events.map((e) => (e.event === 'config-hook' ? `config:${e.name}` : e.tag ? `${e.name}:${e.tag}` : e.name)), [
      'beforeIteration', 'config:afterGates', 'afterGates:first', 'afterGates:second', 'config:onSpecBuilt', 'onSpecBuilt:first', 'onSpecBuilt:second',
    ]);
    for (const e of events.filter((x) => x.event === 'hook')) assert.equal(e.spec, 'SPEC-001', e.name);
    const receipt = await t.receipt(1);
    assert.equal(receipt.verdict, 'pass');
    assert.match(await t.p.read('specs/SPEC-001.md'), /^status: built$/m, 'the verdict stands');
    for (const name of ['afterGates', 'onSpecBuilt']) {
      assert.ok(receipt.warnings.some((/** @type {string} */ w) => new RegExp(`hook ${name} failed: .*first broke`).test(w)), `${name}: ${JSON.stringify(receipt.warnings)}`);
    }
    assert.ok(receipt.warnings.some((/** @type {string} */ w) => /hook afterGates failed: .*config hook broke/.test(w)), JSON.stringify(receipt.warnings));
  });
  await withProject({
    probe: { gates: [{ name: 'lint', status: 'fail' }], hooks: [{ name: 'onBreaker', tag: 'first', throws: true }, { name: 'onBreaker', tag: 'second' }] },
    spec: { budget: { max_iterations: 1 } },
    extra: "hooks: { onBreaker: (ctx, reason) => note({ event: 'config-hook', name: 'onBreaker', reason }) }",
  }, async (t) => {
    const { r, logs } = await t.run();
    assert.equal(r.exitCode, 2, r.message);
    const fired = (await t.events()).filter((e) => e.event === 'hook' || e.event === 'config-hook');
    assert.deepEqual(fired.map((e) => [e.event === 'config-hook' ? 'config' : e.tag, e.reason]), [['config', 'max_iterations'], ['first', 'max_iterations'], ['second', 'max_iterations']]);
    assert.ok(logs.some((l) => /^warning: hook onBreaker failed: .*first broke/.test(l)), logs.join('\n'));
    assert.ok((await t.receipt(1)).warnings.some((/** @type {string} */ w) => /hook onBreaker failed: .*first broke/.test(w)), 'and in the receipt');
  });
});

test('REQ-010-21 nyitl verify loads the plugins of the stored --config, fires their onSpecVerified hooks after the configuration one and disposes of them', async () => {
  await withProject({ probe: null, extra: "hooks: { onSpecVerified: () => note({ event: 'config-hook', name: 'onSpecVerified' }) }" }, async (t) => {
    const ext = join(t.out, 'run.config.mjs');
    /** @param {string} module */
    const configWith = (module) => {
      const hooks = [{ name: 'onSpecVerified', tag: 'first', throws: true }, { name: 'onSpecVerified', tag: 'second' }];
      return `export default ${JSON.stringify({ plugins: [{ module, options: { out: t.out, hooks } }] })};\n`;
    };
    await writeFile(ext, configWith('./tools/probe.mjs'));
    const { r } = await t.run({ configPath: ext });
    assert.equal(r.exitCode, 4, r.message);
    const verify = () => cli(['verify'], { cwd: t.p.dir, env: process.env, tty: true, input: 'pass\n\ny\n' });
    // A plugin that fails to load: no verdict, exit 1, the lock released.
    await writeFile(ext, configWith('./tools/nope.mjs'));
    // No input at all: the session must fail on loading, before it prompts.
    const refused = cli(['verify'], { cwd: t.p.dir, env: process.env, tty: true });
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stderr, /nope\.mjs/);
    assert.equal(existsSync(join(t.p.dir, '.nyitl', 'run.lock')), false);
    assert.match(await t.p.read('specs/SPEC-001.md'), /^status: built$/m);
    await writeFile(ext, configWith('./tools/probe.mjs'));
    const before = (await t.events()).length;
    const verified = verify();
    assert.equal(verified.status, 0, verified.stderr);
    const events = (await t.events()).slice(before);
    assert.deepEqual(events.map((e) => (e.event === 'hook' ? `hook:${e.tag}` : e.event === 'config-hook' ? 'config' : e.event)), ['setup', 'config', 'hook:first', 'hook:second', 'teardown']);
    assert.equal(events[0].locked, true, 'loaded under the run lock');
    for (const e of events.filter((x) => x.event === 'hook')) assert.deepEqual([e.spec, e.verdict], ['SPEC-001', 'pass']);
    const receipt = JSON.parse(await t.p.read('.nyitl/receipts/SPEC-001/verification-1.json'));
    assert.ok(receipt.warnings.some((/** @type {string} */ w) => /hook onSpecVerified failed: .*first broke/.test(w)), JSON.stringify(receipt.warnings));
  });
});

test('REQ-010-22 a plugin that fails to load stops run and resume with exit 1, changing nothing and releasing the lock', async () => {
  await withProject({ probe: null, plugins: [{ module: './tools/nope.mjs' }] }, async (t) => {
    const before = await gitState(t.p);
    const { r } = await t.run();
    assert.equal(r.exitCode, 1, r.message);
    assert.match(r.message, /nope\.mjs/);
    assert.deepEqual(await gitState(t.p), before);
    assert.equal(existsSync(join(t.p.dir, '.nyitl', 'state.json')), false);
    assert.equal(existsSync(join(t.p.dir, '.nyitl', 'run.lock')), false);
  });
  await withProject({ scenario: FAILING, spec: { budget: { max_iterations: 1 } } }, async (t) => {
    const first = await t.run();
    assert.equal(first.r.exitCode, 2, first.r.message);
    // The human breaks the configuration and leaves the change uncommitted.
    await t.p.write('nyitl.config.mjs', (await t.p.read('nyitl.config.mjs')).replace('./tools/probe.mjs', './tools/nope.mjs'));
    const before = await gitState(t.p);
    const receipts = await readdir(join(t.p.dir, '.nyitl', 'receipts', 'SPEC-001'));
    const second = await t.resume({ maxIterations: 2 });
    assert.equal(second.r.exitCode, 1, second.r.message);
    assert.match(second.r.message, /nope\.mjs/);
    assert.equal((await t.state()).status, 'breaker');
    assert.deepEqual(await gitState(t.p), before, 'no manual checkpoint, no branch');
    assert.deepEqual(await readdir(join(t.p.dir, '.nyitl', 'receipts', 'SPEC-001')), receipts, 'no iteration');
    assert.equal(existsSync(join(t.p.dir, '.nyitl', 'run.lock')), false);
  });
});

test('REQ-010-23 a plugin gate named like a configuration gate is a ConfigError naming it, before any branch or iteration', async () => {
  for (const phase of ['post-test', 'pre-auditor']) {
    await withProject({ probe: { gates: [{ name: 'lint', phase }] }, extra: "gates: [{ name: 'lint', async run() { return { status: 'pass', details: 'configuration lint' }; } }]" }, async (t) => {
      const before = await gitState(t.p);
      const dry = await t.run({ dryRun: true });
      assert.equal(dry.r.exitCode, 1, `${phase}: ${dry.r.message}`);
      assert.match(dry.r.message, /\blint\b/);
      const { r } = await t.run();
      assert.equal(r.exitCode, 1, `${phase}: ${r.message}`);
      assert.match(r.message, /\blint\b/);
      assert.deepEqual(await gitState(t.p), before, phase);
      assert.equal(existsSync(join(t.p.dir, '.nyitl', 'state.json')), false, phase);
      assert.equal(existsSync(join(t.p.dir, '.nyitl', 'run.lock')), false, phase);
      assert.deepEqual((await t.events()).filter((e) => e.event === 'gate'), [], phase);
    });
  }
});

test("the owner's objective: a plugin builder, a failing pre-auditor gate and a stall detector stop nyitl run after one iteration", async () => {
  await withProject({
    probe: {
      adapter: { name: 'echo', write: { 'src/value.txt': 'ok' } },
      gates: [{ name: 'review', phase: 'pre-auditor', status: 'fail', meta: { score: 0 } }],
      stall: [{ name: 'circles', stalledFrom: 1, reason: 'going in circles' }],
    },
    config: { builder: { adapter: 'echo' } },
  }, async (t) => {
    const run = scriptedIo(t.p.dir);
    assert.equal(await main(['run'], run.io), 2, run.err.text);
    assert.match(run.err.text, /breaker stall on SPEC-001: .*going in circles/);
    assert.equal((await t.state()).specs['SPEC-001'].iterations, 1);
    const receipt = await t.receipt(1);
    assert.equal(receipt.builder.adapter, 'echo');
    assert.equal(gate(receipt, 'review').status, 'fail');
    assert.deepEqual(gate(receipt, 'review').meta, { score: 0 });
    assert.equal(gate(receipt, 'auditor').status, 'skip');
  });
});
