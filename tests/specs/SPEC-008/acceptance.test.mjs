// SPEC-008 locked acceptance tests: plugin registry and ESM plugin loader.
// Plugin modules are real files in a throwaway repository; the base
// configuration comes from loadConfig on that repository, and each test adds
// its plugin entries to it, as SPEC-007 keeps the declared entries unchanged.
// The core is imported as a namespace, so a missing export fails one test,
// not the whole file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeRepo } from '../../helpers/repo.mjs';
import * as core from '../../../packages/core/src/index.mjs';

const { loadConfig, getAdapter, ConfigError } = /** @type {any} */ (core);
const { createPluginRegistry, loadPlugins } = /** @type {any} */ (core);

const BUILT_IN_ADAPTERS = ['claude', 'codex', 'agy', 'command'];
const BUILT_IN_GATES = ['scope', 'builder', 'db', 'test', 'verify-side-effects', 'auditor'];
const g = /** @type {any} */ (globalThis);

/**
 * A plugin module default-exporting `{ name, apiVersion: 1, setup }`.
 * @param {string} name
 * @param {string} setupBody runs with `registry` and `options` in scope
 */
const pluginModule = (name, setupBody) =>
  `export default { name: ${JSON.stringify(name)}, apiVersion: 1, async setup(registry, options) { ${setupBody} } };\n`;

/** @param {string} name */
const gate = (name, phase = '') => ({ name, ...(phase ? { phase } : {}), run: async () => ({ status: 'pass' }) });
/** @param {string} name @param {{log?: boolean, diff?: boolean}} m */
const compressor = (name, m) => ({
  name,
  ...(m.log ? { compressLog: async () => ({ output: name }) } : {}),
  ...(m.diff ? { sliceDiff: async () => ({ diff: name }) } : {}),
});

/**
 * An inline plugin that runs `setup` with the registry.
 * @param {string} name
 * @param {(registry: any, options: any) => unknown} setup
 */
const inline = (name, setup) => ({ name, apiVersion: 1, setup });

/**
 * @typedef {object} Ctx
 * @property {import('../../helpers/repo.mjs').TestRepo} repo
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
 * @param {Promise<unknown>|(() => unknown)} subject
 * @param {string[]} texts
 */
async function rejectsWith(subject, texts) {
  await assert.rejects(async () => (typeof subject === 'function' ? subject() : subject), (e) => {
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
  const provider = { name: 'sys1', evaluate: async () => ({ answers: {}, usage: null, latencyMs: 0 }) };
  const detector = { name: 'osc', assess: async () => ({ stalled: false, reason: '' }) };
  const hook = () => {};
  registry.registerAdapter('echo', factory);
  registry.registerDecisionProvider('sys1', provider);
  registry.registerGate(gate('lint'));
  registry.registerCompressor(compressor('short', { log: true }));
  registry.registerStallDetector(detector);
  registry.registerHook('afterGates', hook);
  const snap = registry.snapshot();
  assert.equal(snap.adapters.echo, factory);
  assert.equal(snap.decisionProviders.sys1, provider);
  assert.deepEqual(snap.gates.map((/** @type {any} */ x) => x.name), ['lint']);
  assert.deepEqual(snap.compressors.map((/** @type {any} */ x) => x.name), ['short']);
  assert.deepEqual(snap.stallDetectors.map((/** @type {any} */ x) => x.name), ['osc']);
  assert.deepEqual(snap.hooks.afterGates, [hook]);
});

test('REQ-008-02 a name registered twice in one capability is a ConfigError naming the plugin and the capability', () =>
  withRepo({}, async ({ load }) => {
    /** @type {[string, (r: any) => void][]} */
    const capabilities = [
      ['adapter', (r) => r.registerAdapter('x', () => ({}))],
      ['gate', (r) => r.registerGate(gate('x'))],
      ['decision', (r) => r.registerDecisionProvider('x', { name: 'x', evaluate: async () => ({}) })],
      ['compressor', (r) => r.registerCompressor(compressor('x', { log: true }))],
      ['stall', (r) => r.registerStallDetector({ name: 'x', assess: async () => ({ stalled: false, reason: '' }) })],
    ];
    for (const [capability, register] of capabilities) {
      await rejectsWith(load([inline('first', register), inline('second', register)]), ['second', capability]);
    }
    await withRuntime(
      load([inline('both', (r) => { for (const [, register] of capabilities) register(r); })]),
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
    for (const phase of ['pre-scope', 'post-auditor', 'PRE-AUDITOR']) {
      await assert.rejects(load([inline('p', (r) => r.registerGate(gate('x', phase)))]), ConfigError, phase);
    }
  }));

test('REQ-008-05 getAdapter resolves built-in adapters first and plugin adapters second', () => {
  const extra = { claude: () => ({ fake: true }), echo: (/** @type {any} */ o) => ({ fake: true, o }) };
  assert.notEqual(getAdapter('claude', {}, extra).fake, true, 'a plugin cannot shadow a built-in adapter');
  const echo = getAdapter('echo', { a: 1 }, extra);
  assert.equal(echo.fake, true);
  assert.deepEqual(echo.o, { a: 1 }, 'the factory receives the options');
  assert.throws(() => getAdapter('nope', {}, extra), ConfigError);
  assert.notEqual(getAdapter('claude', {}).fake, true, 'two arguments still work');
});

test('REQ-008-06 inline objects and relative or absolute module paths load; any other module string is a ConfigError', () =>
  withRepo(
    {
      'tools/rel.mjs': pluginModule('rel', `registry.registerAdapter('rel', () => ({}));`),
      'tools/opt.mjs': pluginModule('opt', `registry.registerAdapter('opt-' + options.greeting, () => ({}));`),
      'tools/abs.mjs': pluginModule('abs', `registry.registerAdapter('abs', () => ({}));`),
      'tools/up.mjs': pluginModule('up', `registry.registerAdapter('up', () => ({}));`),
    },
    async ({ repo, load }) => {
      await withRuntime(
        load([
          inline('inline', (r) => r.registerAdapter('inline', () => ({}))),
          './tools/rel.mjs',
          { module: './tools/opt.mjs', options: { greeting: 'hi' } },
          join(repo.dir, 'tools/abs.mjs'),
          './tools/../tools/up.mjs',
        ]),
        (runtime) => {
          for (const name of ['inline', 'rel', 'opt-hi', 'abs', 'up']) assert.equal(typeof runtime.adapters[name], 'function', `${name} is loaded`);
        },
      );
      for (const bare of ['some-package', '@scope/pkg', 'tools/rel.mjs']) {
        await assert.rejects(load([bare]), ConfigError, `${bare} is not a module path`);
        await assert.rejects(load([{ module: bare }]), ConfigError, `${bare} is not a module path`);
      }
    },
  ));

test('REQ-008-07 each load imports a fresh module, accepts a factory default export and awaits setup', () =>
  withRepo(
    {
      'tools/fresh.mjs': `globalThis.__spec008imports = (globalThis.__spec008imports ?? 0) + 1;
export default () => ({ name: 'fresh', apiVersion: 1, async setup(registry) { await new Promise((r) => setTimeout(r, 20)); registry.registerAdapter('late', () => ({})); } });
`,
    },
    async ({ load }) => {
      try {
        g.__spec008imports = 0;
        await withRuntime(load(['./tools/fresh.mjs']), (runtime) => assert.equal(typeof runtime.adapters.late, 'function', 'setup was awaited'));
        await withRuntime(load(['./tools/fresh.mjs']), () => {});
        assert.equal(g.__spec008imports, 2, 'a fresh module instance on every load');
      } finally {
        delete g.__spec008imports;
      }
    },
  ));

test('REQ-008-08 an apiVersion other than 1 is a ConfigError; a missing one reads as 1', () =>
  withRepo({}, async ({ load }) => {
    for (const apiVersion of [2, 0, '1']) {
      await assert.rejects(load([{ name: 'p', apiVersion, setup() {} }]), ConfigError, String(apiVersion));
    }
    await withRuntime(load([{ name: 'p', setup: (/** @type {any} */ r) => r.registerAdapter('p', () => ({})) }]), (runtime) => {
      assert.equal(typeof runtime.adapters.p, 'function');
    });
  }));

test('REQ-008-09 an optional plugin that cannot be loaded becomes a warning naming it; a required one is an error', () =>
  withRepo(
    {
      'tools/broken.mjs': 'export default {;\n',
      'tools/ok.mjs': pluginModule('ok', `registry.registerAdapter('ok', () => ({}));`),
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
      await assert.rejects(load([{ module: './tools/missing.mjs' }]), ConfigError);
      await assert.rejects(load(['./tools/broken.mjs']), ConfigError);
    },
  ));

test('REQ-008-10 the runtime exposes every capability declared in nyitl.config.mjs', async () => {
  const repo = await makeRepo({
    files: {
      'tools/all.mjs': pluginModule(
        'all',
        `registry.registerAdapter('echo', (o) => ({ marker: 'echo', o }));
         registry.registerGate({ name: 'lint', run: async () => ({ status: 'pass' }) });
         registry.registerGate({ name: 'screen', phase: 'pre-auditor', run: async () => ({ status: 'pass' }) });
         registry.registerCompressor({ name: 'short', compressLog: async () => ({ output: '' }), sliceDiff: async () => ({ diff: '' }) });
         registry.registerDecisionProvider('sys1', { name: 'sys1', marker: 'decider', evaluate: async () => ({ answers: {}, usage: null, latencyMs: 0 }) });
         registry.registerStallDetector({ name: 'osc', assess: async () => ({ stalled: false, reason: '' }) });
         registry.registerHook('afterGates', () => {});
         registry.registerHook('afterGates', () => {});`,
      ),
      'nyitl.config.mjs': `export default { plugins: ['./tools/all.mjs'], decision: { provider: 'sys1' } };\n`,
    },
  });
  try {
    const config = await loadConfig(repo.dir);
    await withRuntime(loadPlugins(config, { repoRoot: repo.dir, signal: new AbortController().signal }), (runtime) => {
      assert.equal(typeof runtime.adapters.echo, 'function');
      assert.deepEqual(getAdapter('echo', { x: 1 }, runtime.adapters), { marker: 'echo', o: { x: 1 } }, 'getAdapter takes the runtime adapters');
      assert.deepEqual(runtime.gates.postTest.map((/** @type {any} */ x) => x.name), ['lint']);
      assert.deepEqual(runtime.gates.preAuditor.map((/** @type {any} */ x) => x.name), ['screen']);
      assert.equal(runtime.compressors.log.name, 'short');
      assert.equal(runtime.compressors.diff.name, 'short');
      assert.equal(runtime.decision.marker, 'decider');
      assert.deepEqual(runtime.stallDetectors.map((/** @type {any} */ x) => x.name), ['osc']);
      assert.equal(runtime.hooks.afterGates.length, 2, 'every registration, in order');
      assert.ok(runtime.hooks.afterGates.every((/** @type {unknown} */ f) => typeof f === 'function'));
      assert.deepEqual(runtime.warnings, []);
    });
    const empty = await loadConfig(repo.dir);
    await withRuntime(loadPlugins({ ...empty, plugins: [], decision: null }, { repoRoot: repo.dir, signal: new AbortController().signal }), (runtime) => {
      assert.equal(runtime.decision, null, 'no provider configured');
      assert.equal(runtime.compressors.log, null);
      assert.equal(runtime.compressors.diff, null);
      assert.deepEqual(runtime.gates.postTest, []);
      assert.deepEqual(runtime.gates.preAuditor, []);
    });
  } finally {
    await repo.cleanup();
  }
});

test('REQ-008-11 a decision provider no plugin registered is a ConfigError naming it', () =>
  withRepo({}, async ({ load }) => {
    await rejectsWith(load([inline('p', () => {})], { decision: { provider: 'nobody' } }), ['nobody']);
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
    await assert.rejects(load(three, { compressors: { log: 'C' } }), ConfigError, 'C has no compressLog');
    await assert.rejects(load(three, { compressors: { diff: 'missing' } }), ConfigError, 'missing is not registered');
  }));

test('REQ-008-13 a failing load tears down the plugins already loaded, newest first, before raising', () =>
  withRepo({}, async ({ load }) => {
    /** @type {string[]} */
    const torn = [];
    await assert.rejects(
      load([
        inline('first', () => () => { torn.push('first'); }),
        inline('second', () => () => { torn.push('second'); }),
        { name: 'third', apiVersion: 2, setup() {} },
      ]),
      ConfigError,
    );
    assert.deepEqual(torn, ['second', 'first']);
  }));

test('REQ-008-14 dispose calls every teardown once, newest first, past a failing one, and resolves', () =>
  withRepo({}, async ({ load }) => {
    /** @type {string[]} */
    const torn = [];
    const runtime = await load([
      inline('first', () => () => { torn.push('first'); }),
      inline('second', () => () => { torn.push('second'); throw new Error('teardown broke'); }),
      inline('third', async () => async () => { torn.push('third'); }),
      inline('plain', () => undefined),
    ]);
    await runtime.dispose();
    assert.deepEqual(torn, ['third', 'second', 'first']);
    await runtime.dispose();
    assert.deepEqual(torn, ['third', 'second', 'first'], 'once');
  }));

test('REQ-008-15 a loaded plugin must be { name, setup } and register only known hooks', () =>
  withRepo(
    {
      'tools/number.mjs': 'export default 42;\n',
      'tools/nameless.mjs': 'export default { apiVersion: 1, setup() {} };\n',
      'tools/setupless.mjs': `export default { name: 'setupless', apiVersion: 1 };\n`,
      'tools/factory-bad.mjs': 'export default () => 42;\n',
    },
    async ({ load }) => {
      for (const file of ['number', 'nameless', 'setupless', 'factory-bad']) {
        await assert.rejects(load([`./tools/${file}.mjs`]), ConfigError, file);
      }
      await assert.rejects(load([inline('p', (r) => r.registerHook('onLunch', () => {}))]), ConfigError);
      await withRuntime(
        load([inline('p', (r) => { for (const name of ['beforeIteration', 'afterGates', 'onBreaker', 'onSpecBuilt', 'onSpecVerified']) r.registerHook(name, () => {}); })]),
        (runtime) => assert.equal(Object.values(runtime.hooks).flat().length, 5),
      );
    },
  ));
