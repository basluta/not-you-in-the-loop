// SPEC-008 locked acceptance tests: plugin registry and ESM plugin loader.
// Plugin modules are real files in a throwaway repository (or in a temp dir
// outside it); the base configuration comes from loadConfig on that
// repository, and each test adds its plugin entries to it, as SPEC-007 keeps
// the declared entries unchanged. The core is imported as a namespace, so a
// missing export fails one test, not the whole file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { makeRepo } from '../../helpers/repo.mjs';
import * as core from '../../../packages/core/src/index.mjs';

const { loadConfig, getAdapter, ConfigError } = /** @type {any} */ (core);
const { createPluginRegistry, loadPlugins } = /** @type {any} */ (core);

const BUILT_IN_ADAPTERS = ['claude', 'codex', 'agy', 'command'];
const BUILT_IN_GATES = ['scope', 'builder', 'db', 'test', 'verify-side-effects', 'auditor'];
const HOOK_NAMES = ['beforeIteration', 'afterGates', 'onBreaker', 'onSpecBuilt', 'onSpecVerified'];
const g = /** @type {any} */ (globalThis);
/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A plugin module default-exporting `{ name, apiVersion: 1, setup }`.
 * @param {string} name
 * @param {string} setupBody runs with `registry` and `options` in scope
 */
const pluginModule = (name, setupBody) =>
  `export default { name: ${JSON.stringify(name)}, apiVersion: 1, async setup(registry, options) { ${setupBody} } };\n`;

/** @param {string} name @param {unknown} [phase] omitted when undefined */
const gate = (name, phase) => ({ name, ...(phase === undefined ? {} : { phase }), run: async () => ({ status: 'pass' }) });
/** @param {string} name @param {{log?: boolean, diff?: boolean}} m */
const compressor = (name, m) => ({
  name,
  ...(m.log ? { compressLog: async () => ({ output: name }) } : {}),
  ...(m.diff ? { sliceDiff: async () => ({ diff: name }) } : {}),
});
/** @param {string} name @param {string} [marker] */
const provider = (name, marker = name) => ({ name, marker, evaluate: async () => ({ answers: {}, usage: null, latencyMs: 0 }) });

/**
 * An inline plugin that runs `setup` with the registry and options.
 * @param {string} name
 * @param {(registry: any, options: any) => unknown} setup
 */
const inline = (name, setup) => ({ name, apiVersion: 1, setup });

/**
 * @typedef {object} Ctx
 * @property {import('../../helpers/repo.mjs').TestRepo} repo
 * @property {any} base the repository's configuration
 * @property {(plugins: unknown[], extra?: Record<string, unknown>) => Promise<any>} load loadPlugins over the repository's configuration
 */

/**
 * Runs `fn` on a throwaway repository holding `files`.
 * @param {Record<string, string>} files
 * @param {(c: Ctx) => Promise<void>} fn
 */
async function withRepo(files, fn) {
  const repo = await makeRepo({ files });
  try {
    const base = await loadConfig(repo.dir);
    await fn({
      repo,
      base,
      load: (plugins, extra = {}) => loadPlugins({ ...base, ...extra, plugins }, { repoRoot: repo.dir, signal: new AbortController().signal }),
    });
  } finally {
    await repo.cleanup();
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
 * Asserts a ConfigError whose message contains every text.
 * @param {Promise<unknown>} promise
 * @param {string[]} texts
 */
async function rejectsWith(promise, texts) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof ConfigError, `expected a ConfigError, got ${e}`);
    for (const t of texts) assert.ok(e.message.toLowerCase().includes(t.toLowerCase()), `the error names ${t}: ${e.message}`);
    return true;
  });
}

test('REQ-008-01 the core exports loadPlugins and a registry whose snapshot holds every capability', () => {
  assert.equal(typeof loadPlugins, 'function');
  assert.equal(typeof createPluginRegistry, 'function');
  const registry = createPluginRegistry();
  const factory = (/** @type {any} */ o) => ({ marker: 'echo', o });
  const decider = provider('provider-name');
  const detector = { name: 'osc', assess: async () => ({ stalled: false, reason: '' }) };
  const hook = () => {};
  registry.registerAdapter('echo', factory);
  registry.registerDecisionProvider('registered-key', decider);
  registry.registerGate(gate('lint'));
  registry.registerCompressor(compressor('short', { log: true }));
  registry.registerStallDetector(detector);
  registry.registerHook('afterGates', hook);
  const snap = registry.snapshot();
  assert.equal(snap.adapters.echo, factory);
  assert.equal(snap.decisionProviders['registered-key'], decider, 'keyed by the registered name');
  assert.deepEqual(snap.gates.map((/** @type {any} */ x) => x.name), ['lint']);
  assert.deepEqual(snap.compressors.map((/** @type {any} */ x) => x.name), ['short']);
  assert.deepEqual(snap.stallDetectors.map((/** @type {any} */ x) => x.name), ['osc']);
  assert.deepEqual(snap.hooks.afterGates, [hook]);
  registry.registerAdapter('after', factory);
  registry.registerDecisionProvider('after', provider('after'));
  registry.registerGate(gate('later'));
  registry.registerCompressor(compressor('later', { diff: true }));
  registry.registerStallDetector({ name: 'later', assess: async () => ({ stalled: false, reason: '' }) });
  registry.registerHook('afterGates', () => {});
  assert.equal(snap.adapters.after, undefined, 'a snapshot does not change');
  assert.equal(snap.decisionProviders.after, undefined);
  assert.equal(snap.gates.length, 1);
  assert.equal(snap.compressors.length, 1);
  assert.equal(snap.stallDetectors.length, 1);
  assert.equal(snap.hooks.afterGates.length, 1);
});

test('REQ-008-02 a name registered twice in one capability is a ConfigError naming the plugin and the capability', () =>
  withRepo({}, async ({ load }) => {
    /** @type {[string, (r: any) => void, ((r: any) => void)?][]} */
    const capabilities = [
      ['adapter', (r) => r.registerAdapter('x', () => ({}))],
      ['gate', (r) => r.registerGate(gate('x'))],
      ['gate', (r) => r.registerGate(gate('x', 'post-test')), (r) => r.registerGate(gate('x', 'pre-auditor'))],
      ['decision', (r) => r.registerDecisionProvider('x', provider('x'))],
      ['compressor', (r) => r.registerCompressor(compressor('x', { log: true }))],
      ['stall', (r) => r.registerStallDetector({ name: 'x', assess: async () => ({ stalled: false, reason: '' }) })],
    ];
    for (const [capability, first, second = first] of capabilities) {
      await rejectsWith(load([inline('first', first), inline('second', second)]), ['second', capability]);
    }
    await withRuntime(
      load([inline('both', (r) => { for (const [, register] of capabilities.slice(0, 2)) register(r); for (const [, register] of capabilities.slice(3)) register(r); })]),
      (runtime) => assert.equal(typeof runtime.adapters.x, 'function', 'one name may serve several capabilities'),
    );
  }));

test('REQ-008-03 a built-in adapter or gate name is a ConfigError naming it', () =>
  withRepo({}, async ({ load }) => {
    for (const name of BUILT_IN_ADAPTERS) await rejectsWith(load([inline('p', (r) => r.registerAdapter(name, () => ({})))]), [name]);
    for (const name of BUILT_IN_GATES) await rejectsWith(load([inline('p', (r) => r.registerGate(gate(name)))]), [name]);
  }));

test('REQ-008-04 a gate runs post-test unless it declares pre-auditor; any other phase is a ConfigError', () =>
  withRepo({}, async ({ load }) => {
    await withRuntime(
      load([inline('p', (r) => { r.registerGate(gate('a', 'post-test')); r.registerGate(gate('b')); r.registerGate(gate('c', 'pre-auditor')); r.registerGate(gate('d')); })]),
      (runtime) => {
        assert.deepEqual(runtime.gates.postTest.map((/** @type {any} */ x) => x.name), ['a', 'b', 'd']);
        assert.deepEqual(runtime.gates.preAuditor.map((/** @type {any} */ x) => x.name), ['c']);
      },
    );
    for (const phase of ['pre-scope', 'post-auditor', 'PRE-AUDITOR', '', null]) {
      await assert.rejects(load([inline('p', (r) => r.registerGate(gate('x', phase)))]), ConfigError, String(phase));
    }
  }));

test('REQ-008-05 getAdapter resolves built-in adapters first and plugin adapters second', () => {
  const extra = { claude: () => ({ fake: true }), echo: (/** @type {any} */ o) => ({ fake: true, o }) };
  assert.notEqual(getAdapter('claude', {}, extra).fake, true, 'a plugin cannot shadow a built-in adapter');
  const echo = getAdapter('echo', { a: 1 }, extra);
  assert.equal(echo.fake, true);
  assert.deepEqual(echo.o, { a: 1 }, 'the factory receives the options');
  assert.deepEqual(getAdapter('echo', undefined, extra).o, {}, 'absent options read as {}');
  assert.throws(() => getAdapter('nope', {}, extra), ConfigError);
  assert.throws(() => getAdapter('toString', {}, extra), ConfigError, 'only own properties are adapters');
  assert.throws(() => getAdapter('nope', {}), ConfigError);
  assert.throws(() => getAdapter('nope', {}, null), ConfigError);
  assert.notEqual(getAdapter('claude', {}).fake, true, 'two arguments still work');
});

test('REQ-008-06 inline objects and relative or absolute module paths load, inside or outside the repository; any other module string is a ConfigError', () =>
  withRepo(
    {
      'tools/rel.mjs': pluginModule('rel', `registry.registerAdapter('rel', () => ({}));`),
      'tools/opt.mjs': pluginModule('opt', `registry.registerAdapter('opt-' + options.greeting, () => ({}));`),
      'tools/abs.mjs': pluginModule('abs', `registry.registerAdapter('abs', () => ({}));`),
    },
    async ({ repo, load }) => {
      const outside = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-spec008-')));
      try {
        const up = join(outside, 'up.mjs');
        const extAbs = join(outside, 'ext-abs.mjs');
        await writeFile(up, pluginModule('up', `registry.registerAdapter('up', () => ({}));`));
        await writeFile(extAbs, pluginModule('ext-abs', `registry.registerAdapter('ext-abs', () => ({}));`));
        const relUp = relative(repo.dir, up);
        assert.ok(relUp.startsWith('../'), relUp);
        await withRuntime(
          load([
            inline('inline', (r) => r.registerAdapter('inline', () => ({}))),
            './tools/rel.mjs',
            { module: './tools/opt.mjs', options: { greeting: 'hi' } },
            join(repo.dir, 'tools/abs.mjs'),
            extAbs,
            { module: relUp },
          ]),
          (runtime) => {
            for (const name of ['inline', 'rel', 'opt-hi', 'abs', 'ext-abs', 'up']) assert.equal(typeof runtime.adapters[name], 'function', `${name} is loaded`);
          },
        );
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
      for (const bare of ['some-package', '@scope/pkg', 'tools/rel.mjs']) {
        await assert.rejects(load([bare]), ConfigError, `${bare} is not a module path`);
        await assert.rejects(load([{ module: bare }]), ConfigError, `${bare} is not a module path`);
      }
    },
  ));

test('REQ-008-07 each load imports a fresh module, accepts a factory default export, awaits setup and passes the options', () =>
  withRepo(
    {
      'tools/fresh.mjs': `globalThis.__spec008imports = (globalThis.__spec008imports ?? 0) + 1;
export default () => ({ name: 'fresh', apiVersion: 1, async setup(registry, options) { await new Promise((r) => setTimeout(r, 20)); globalThis.__spec008options.push(options); registry.registerAdapter('late', () => ({})); } });
`,
      'tools/fast.mjs': `globalThis.__spec008fast = (globalThis.__spec008fast ?? 0) + 1;
export default { name: 'fast', apiVersion: 1, setup() {} };
`,
    },
    async ({ load }) => {
      try {
        g.__spec008imports = 0;
        g.__spec008options = [];
        await withRuntime(load(['./tools/fresh.mjs']), (runtime) => assert.equal(typeof runtime.adapters.late, 'function', 'setup was awaited'));
        await withRuntime(load([{ module: './tools/fresh.mjs', options: { k: 1 } }]), () => {});
        assert.equal(g.__spec008imports, 2, 'a fresh module instance on every load');
        assert.deepEqual(g.__spec008options, [{}, { k: 1 }], 'options, or {} when absent');
        /** @type {unknown[]} */
        const seen = [];
        await withRuntime(load([inline('p', (_r, options) => { seen.push(options); })]), () => {});
        assert.deepEqual(seen, [{}], 'an inline plugin gets {}');
        g.__spec008fast = 0;
        const runtimes = await Promise.all([load(['./tools/fast.mjs']), load(['./tools/fast.mjs'])]);
        await Promise.all(runtimes.map((runtime) => runtime.dispose()));
        assert.equal(g.__spec008fast, 2, 'two loads in the same millisecond still import twice');
      } finally {
        delete g.__spec008imports;
        delete g.__spec008options;
        delete g.__spec008fast;
      }
    },
  ));

test('REQ-008-08 an apiVersion other than 1 is a ConfigError, for every plugin shape; a missing one reads as 1', () =>
  withRepo(
    {
      'tools/v2.mjs': `export default { name: 'v2', apiVersion: 2, setup() {} };\n`,
      'tools/factory-v2.mjs': `export default () => ({ name: 'fv2', apiVersion: 2, setup() {} });\n`,
    },
    async ({ load }) => {
      for (const apiVersion of [2, 0, '1', null]) {
        await assert.rejects(load([{ name: 'p', apiVersion, setup() {} }]), ConfigError, String(apiVersion));
      }
      await assert.rejects(load(['./tools/v2.mjs']), ConfigError);
      await assert.rejects(load(['./tools/factory-v2.mjs']), ConfigError);
      await withRuntime(load([{ name: 'p', setup: (/** @type {any} */ r) => r.registerAdapter('p', () => ({})) }]), (runtime) => {
        assert.equal(typeof runtime.adapters.p, 'function');
      });
    },
  ));

test('REQ-008-09 only a missing file or a failed import of an optional plugin becomes a warning naming it', () =>
  withRepo(
    {
      'tools/broken.mjs': 'export default {;\n',
      'tools/ok.mjs': pluginModule('ok', `registry.registerAdapter('ok', () => ({}));`),
      'tools/v2.mjs': `export default { name: 'v2', apiVersion: 2, setup() {} };\n`,
      'tools/throws.mjs': `export default { name: 'throws', apiVersion: 1, setup() { throw new Error('setup broke'); } };\n`,
      'tools/factory-throws.mjs': `export default () => { throw new Error('factory broke'); };\n`,
    },
    async ({ load }) => {
      await withRuntime(
        load([{ module: './tools/missing.mjs', optional: true }, { module: './tools/broken.mjs', optional: true }, './tools/ok.mjs']),
        (runtime) => {
          assert.equal(runtime.warnings.length, 2, `one warning per optional plugin: ${runtime.warnings}`);
          assert.ok(runtime.warnings.some((/** @type {string} */ w) => w.includes('missing.mjs')), `${runtime.warnings}`);
          assert.ok(runtime.warnings.some((/** @type {string} */ w) => w.includes('broken.mjs')), `${runtime.warnings}`);
          assert.equal(typeof runtime.adapters.ok, 'function', 'loading continues');
        },
      );
      await assert.rejects(load([{ module: './tools/missing.mjs' }]), ConfigError, 'a required missing plugin');
      await assert.rejects(load(['./tools/broken.mjs']), ConfigError, 'a required broken plugin');
      await assert.rejects(load([{ module: 'bare-pkg', optional: true }]), ConfigError, 'optional never hides a bare specifier');
      await assert.rejects(load([{ module: './tools/v2.mjs', optional: true }]), ConfigError, 'optional never hides a wrong apiVersion');
      await assert.rejects(load([{ module: './tools/throws.mjs', optional: true }]), ConfigError, 'optional never hides a failing setup');
      await assert.rejects(load([{ module: './tools/factory-throws.mjs', optional: true }]), ConfigError, 'optional never hides a throwing factory');
    },
  ));

test('REQ-008-10 the runtime exposes what the plugins declared in nyitl.config.mjs registered, and only that', async () => {
  const repo = await makeRepo({
    files: {
      'tools/all.mjs': pluginModule(
        'all',
        `registry.registerAdapter('echo', (o) => ({ marker: 'echo', o }));
         registry.registerGate({ name: 'lint', run: async () => ({ status: 'pass' }) });
         registry.registerGate({ name: 'screen', phase: 'pre-auditor', run: async () => ({ status: 'pass' }) });
         registry.registerCompressor({ name: 'short', compressLog: async () => ({ output: '' }), sliceDiff: async () => ({ diff: '' }) });
         registry.registerDecisionProvider('other', { name: 'other', marker: 'other', evaluate: async () => ({ answers: {}, usage: null, latencyMs: 0 }) });
         registry.registerDecisionProvider('sys1', { name: 'sys1', marker: 'decider', evaluate: async () => ({ answers: {}, usage: null, latencyMs: 0 }) });
         registry.registerDecisionProvider('last', { name: 'last', marker: 'last', evaluate: async () => ({ answers: {}, usage: null, latencyMs: 0 }) });
         registry.registerStallDetector({ name: 'osc', assess: async () => ({ stalled: false, reason: '' }) });
         registry.registerHook('afterGates', () => 'all-1');
         registry.registerHook('afterGates', () => 'all-2');`,
      ),
      'tools/more.mjs': pluginModule('more', `registry.registerHook('afterGates', () => 'more-1');`),
      'nyitl.config.mjs': `export default {
        plugins: ['./tools/all.mjs', './tools/more.mjs'],
        decision: { provider: 'sys1' },
        gates: [{ name: 'config-gate', run: async () => ({ status: 'pass' }) }],
        hooks: { afterGates() {} },
      };\n`,
    },
  });
  const opts = { repoRoot: repo.dir, signal: new AbortController().signal };
  try {
    const config = await loadConfig(repo.dir);
    await withRuntime(loadPlugins(config, opts), (runtime) => {
      assert.equal(typeof runtime.adapters.echo, 'function');
      assert.deepEqual(getAdapter('echo', { x: 1 }, runtime.adapters), { marker: 'echo', o: { x: 1 } }, 'getAdapter takes the runtime adapters');
      assert.deepEqual(runtime.gates.postTest.map((/** @type {any} */ x) => x.name), ['lint'], 'config gates stay out of the runtime');
      assert.deepEqual(runtime.gates.preAuditor.map((/** @type {any} */ x) => x.name), ['screen']);
      assert.equal(runtime.compressors.log.name, 'short');
      assert.equal(runtime.compressors.diff.name, 'short');
      assert.equal(runtime.decision.marker, 'decider', 'the configured provider among several');
      assert.deepEqual(runtime.stallDetectors.map((/** @type {any} */ x) => x.name), ['osc']);
      assert.deepEqual(runtime.hooks.afterGates.map((/** @type {() => string} */ f) => f()), ['all-1', 'all-2', 'more-1'], 'registration order across plugins; config hooks stay out');
      for (const name of HOOK_NAMES) assert.ok(Array.isArray(runtime.hooks[name]), `hooks.${name} is a list`);
      assert.deepEqual(runtime.hooks.beforeIteration, []);
      assert.deepEqual(runtime.warnings, []);
    });
    await withRuntime(loadPlugins({ ...config, decision: null }, { repoRoot: repo.dir }), (runtime) => {
      assert.equal(runtime.decision, null, 'registered providers stay inactive while config.decision is not set');
      assert.equal(typeof runtime.adapters.echo, 'function', 'plugins load without a signal');
    });
    await withRuntime(loadPlugins({ ...config, decision: { provider: 'other' } }, opts), (runtime) => {
      assert.equal(runtime.decision.marker, 'other');
    });
    await withRuntime(loadPlugins({ ...config, plugins: [], decision: null }, { repoRoot: repo.dir }), (runtime) => {
      assert.deepEqual({ ...runtime.adapters }, {});
      assert.deepEqual(runtime.gates.postTest, []);
      assert.deepEqual(runtime.gates.preAuditor, []);
      assert.equal(runtime.compressors.log, null);
      assert.equal(runtime.compressors.diff, null);
      assert.equal(runtime.decision, null);
      assert.deepEqual(runtime.stallDetectors, []);
      for (const name of HOOK_NAMES) assert.deepEqual(runtime.hooks[name], [], `hooks.${name}`);
      assert.deepEqual(runtime.warnings, []);
    });
  } finally {
    await repo.cleanup();
  }
});

test('REQ-008-11 a decision provider no plugin registered is a ConfigError naming it', () =>
  withRepo({}, async ({ load }) => {
    await rejectsWith(load([inline('p', (r) => r.registerDecisionProvider('sys1', provider('sys1')))], { decision: { provider: 'nobody' } }), ['nobody']);
    await rejectsWith(load([inline('p', () => {})], { decision: { provider: 'toString' } }), ['toString']);
  }));

test('REQ-008-12 the named compressor wins, else the last that implements the method, else null', () =>
  withRepo({}, async ({ load }) => {
    const three = [inline('p', (r) => { r.registerCompressor(compressor('A', { log: true })); r.registerCompressor(compressor('B', { log: true, diff: true })); r.registerCompressor(compressor('C', { diff: true })); })];
    await withRuntime(load(three), (runtime) => {
      assert.equal(runtime.compressors.log.name, 'B');
      assert.equal(runtime.compressors.diff.name, 'C');
    });
    await withRuntime(load(three, { compressors: { log: 'A', diff: 'B' } }), (runtime) => {
      assert.equal(runtime.compressors.log.name, 'A');
      assert.equal(runtime.compressors.diff.name, 'B');
    });
    await withRuntime(load(three, { compressors: { log: 'A' } }), (runtime) => {
      assert.equal(runtime.compressors.log.name, 'A');
      assert.equal(runtime.compressors.diff.name, 'C', 'the other method still falls back');
    });
    await withRuntime(load([inline('p', (r) => r.registerCompressor(compressor('A', { log: true })))]), (runtime) => {
      assert.equal(runtime.compressors.log.name, 'A');
      assert.equal(runtime.compressors.diff, null, 'no compressor implements sliceDiff');
    });
    await withRuntime(load([inline('p', (r) => r.registerCompressor(compressor('C', { diff: true })))]), (runtime) => {
      assert.equal(runtime.compressors.log, null, 'no compressor implements compressLog');
      assert.equal(runtime.compressors.diff.name, 'C');
    });
    await assert.rejects(load(three, { compressors: { log: 'C' } }), ConfigError, 'C has no compressLog');
    await assert.rejects(load(three, { compressors: { diff: 'A' } }), ConfigError, 'A has no sliceDiff');
    await assert.rejects(load(three, { compressors: { log: 'missing' } }), ConfigError, 'missing is not registered');
    await assert.rejects(load(three, { compressors: { diff: 'missing' } }), ConfigError, 'missing is not registered');
  }));

test('REQ-008-13 a failing load awaits the teardowns already collected, newest first, past a failing one, then raises', () =>
  withRepo({}, async ({ load }) => {
    /** @type {string[]} */
    let torn = [];
    const first = inline('first', (r) => { r.registerAdapter('taken', () => ({})); return () => { torn.push('first'); }; });
    const second = inline('second', () => async () => { await sleep(15); torn.push('second'); throw new Error('cleanup failed'); });
    await assert.rejects(load([first, second, inline('third', (r) => { r.registerAdapter('taken', () => ({})); })]), ConfigError, 'a clash found only by setup');
    assert.deepEqual(torn, ['second', 'first']);
    torn = [];
    await assert.rejects(load([first, second], { decision: { provider: 'nobody' } }), ConfigError, 'the decision check');
    assert.deepEqual(torn, ['second', 'first']);
    torn = [];
    await assert.rejects(load([first, second], { compressors: { log: 'missing' } }), ConfigError, 'the compressor check');
    assert.deepEqual(torn, ['second', 'first']);
  }));

test('REQ-008-14 dispose awaits every teardown once, newest first, past failing ones, and resolves', () =>
  withRepo({}, async ({ load }) => {
    /** @type {string[]} */
    const torn = [];
    const runtime = await load([
      inline('first', () => () => { torn.push('first'); }),
      inline('second', () => () => { torn.push('second'); throw new Error('sync broke'); }),
      inline('third', () => async () => { await sleep(15); torn.push('third'); throw new Error('async broke'); }),
      inline('fourth', async () => async () => { await sleep(15); torn.push('fourth'); }),
      inline('plain', () => ({ notATeardown: true })),
    ]);
    const firstCall = runtime.dispose();
    await runtime.dispose();
    assert.deepEqual(torn, ['fourth', 'third', 'second', 'first'], 'a concurrent call resolves only after every teardown');
    await firstCall;
    await runtime.dispose();
    assert.deepEqual(torn, ['fourth', 'third', 'second', 'first'], 'once');
  }));

test('REQ-008-15 a loaded plugin must be { name, setup } and register only known hooks', () =>
  withRepo(
    {
      'tools/number.mjs': 'export default 42;\n',
      'tools/null.mjs': 'export default null;\n',
      'tools/nameless.mjs': 'export default { apiVersion: 1, setup() {} };\n',
      'tools/bad-name.mjs': 'export default { name: 123, setup() {} };\n',
      'tools/empty-name.mjs': `export default { name: '', setup() {} };\n`,
      'tools/blank-name.mjs': `export default { name: '  ', setup() {} };\n`,
      'tools/setupless.mjs': `export default { name: 'setupless', apiVersion: 1 };\n`,
      'tools/bad-setup.mjs': `export default { name: 'bad-setup', setup: 123 };\n`,
      'tools/factory-bad.mjs': 'export default () => 42;\n',
    },
    async ({ load }) => {
      for (const file of ['number', 'null', 'nameless', 'bad-name', 'empty-name', 'blank-name', 'setupless', 'bad-setup', 'factory-bad']) {
        await assert.rejects(load([`./tools/${file}.mjs`]), ConfigError, file);
      }
      for (const hook of ['onLunch', 'toString', 'constructor']) {
        await assert.rejects(load([inline('p', (r) => r.registerHook(hook, () => {}))]), ConfigError, hook);
      }
      await withRuntime(
        load([inline('p', (r) => { for (const name of HOOK_NAMES) r.registerHook(name, () => name); })]),
        (runtime) => {
          for (const name of HOOK_NAMES) assert.deepEqual(runtime.hooks[name].map((/** @type {() => string} */ f) => f()), [name], name);
        },
      );
    },
  ));

test('REQ-008-16 a factory or setup that throws is a ConfigError naming the plugin, with the error as its cause', () =>
  withRepo(
    {
      'tools/factory-throws.mjs': `export default () => { throw new Error('factory broke'); };\n`,
      'tools/setup-throws.mjs': `export default { name: 'setup-throws', apiVersion: 1, async setup() { throw new Error('setup broke'); } };\n`,
    },
    async ({ load }) => {
      for (const [entry, name, message] of [
        ['./tools/factory-throws.mjs', 'factory-throws', 'factory broke'],
        ['./tools/setup-throws.mjs', 'setup-throws', 'setup broke'],
      ]) {
        await assert.rejects(load([entry]), (/** @type {any} */ e) => {
          assert.ok(e instanceof ConfigError, `expected a ConfigError, got ${e}`);
          assert.ok(e.message.includes(name), `the error names the plugin: ${e.message}`);
          assert.equal(e.cause?.message, message, 'the thrown error is the cause');
          return true;
        });
      }
      await assert.rejects(load([inline('inline-throws', () => { throw new Error('inline broke'); })]), (/** @type {any} */ e) => {
        assert.ok(e instanceof ConfigError && e.message.includes('inline-throws') && e.cause?.message === 'inline broke', String(e));
        return true;
      });
    },
  ));
