// SPEC-007 locked acceptance tests: layered external configuration.
// Every layer is a real file loaded through loadConfig: the user layer and any
// other outside file live in a temp dir outside the repository; the repository
// layer and the local layer live in a throwaway git repository. No test edits
// a module file and loads it again, so the ESM cache never decides a result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { makeRepo } from '../../helpers/repo.mjs';
import { loadConfig, globalDeny, ConfigError } from '../../../packages/core/src/config.mjs';
import { takeSnapshot, checkTamper } from '../../../packages/core/src/tamper.mjs';
import { createStore } from '../../../packages/core/src/state-store.mjs';

/** @param {string} body a JavaScript expression for the default export */
const cfg = (body) => `export default ${body};\n`;
/** @param {string} tag */
const builder = (tag) => `{ adapter: 'command', options: { argv: ['node', '${tag}.mjs'] } }`;
/** @param {string} name */
const gate = (name) => `{ name: '${name}', run: async () => ({ verdict: 'pass' }) }`;
/** @param {string} name */
const plugin = (name) => `{ name: '${name}', version: '1.0.0', apiVersion: 1, setup() {} }`;

/** A spec as globalDeny reads it. */
const SPEC = /** @type {any} */ ({ parsed: { frontmatter: { context_files: [] } } });

/**
 * @typedef {object} Layers
 * @property {import('../../helpers/repo.mjs').TestRepo} repo
 * @property {string} outside a temp dir outside the repository
 * @property {string} userPath where the user layer is (or would be) written
 * @property {(opts?: Record<string, unknown>) => Promise<any>} load loadConfig with the user layer path unless overridden
 */

/**
 * Runs `fn` on a throwaway repository with up to three layers. `user` is
 * written outside the repository; `repo` becomes nyitl.config.mjs and `local`
 * a gitignored nyitl.local.mjs.
 * @param {{user?: string, repo?: string, local?: string, files?: Record<string, string>}} o
 * @param {(l: Layers) => Promise<void>} fn
 */
async function withLayers(o, fn) {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-spec007-')));
  /** @type {import('../../helpers/repo.mjs').TestRepo|null} */
  let repo = null;
  try {
    /** @type {Record<string, string>} */
    const files = { ...(o.files ?? {}), '.gitignore': '.nyitl/\nnyitl.local.mjs\n' };
    if (o.repo !== undefined) files['nyitl.config.mjs'] = cfg(o.repo);
    repo = await makeRepo({ files });
    if (o.local !== undefined) await repo.write('nyitl.local.mjs', cfg(o.local));
    const userPath = join(outside, 'user.mjs');
    if (o.user !== undefined) await writeFile(userPath, cfg(o.user));
    const dir = repo.dir;
    await fn({
      repo,
      outside,
      userPath,
      load: (opts = {}) => loadConfig(dir, /** @type {any} */ ({ userConfigPath: userPath, ...opts })),
    });
  } finally {
    await repo?.cleanup();
    await rm(outside, { recursive: true, force: true });
  }
}

/**
 * Asserts a ConfigError that names `text` in its `field` or its message.
 * @param {Promise<unknown>} promise
 * @param {string} text
 */
async function rejectsNaming(promise, text) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof ConfigError, `expected a ConfigError, got ${e}`);
    assert.ok(`${e.field}\n${e.message}`.includes(text), `the error names ${text}: ${e.field} / ${e.message}`);
    return true;
  });
}

/**
 * Asserts that a repository-relative path is protected, watched and denied.
 * @param {any} config
 * @param {string} path
 */
function guarded(config, path) {
  assert.ok(config.protectedPaths.includes(path), `protectedPaths has ${path}: ${config.protectedPaths}`);
  assert.ok(config.tamper.watch.includes(path), `tamper.watch has ${path}: ${config.tamper.watch}`);
  const deny = globalDeny({ config, goalPath: 'specs/GOAL.json', spec: SPEC });
  assert.ok(deny.includes(path), `globalDeny has ${path}: ${deny}`);
}

/**
 * Whether any fingerprint group of a snapshot has `key`.
 * @param {any} snapshot
 * @param {string} key
 */
const fingerprinted = (snapshot, key) =>
  Object.values(snapshot.fingerprints).some((m) => typeof m === 'object' && m !== null && Object.hasOwn(m, key));

test('REQ-007-01 three layers load user, repository, local, and an explicit config path replaces nyitl.local.mjs', () =>
  withLayers(
    {
      user: `{ builder: ${builder('user')}, commit: { trailers: { 'User-Only': 'u' } } }`,
      repo: `{ builder: ${builder('repo')} }`,
      local: `{ builder: ${builder('local')}, commit: { trailers: { 'Local-Only': 'l' } } }`,
    },
    async (l) => {
      let config = await l.load();
      assert.deepEqual(config.builder.options.argv, ['node', 'local.mjs'], 'the local layer wins');
      assert.equal(config.commit.trailers['User-Only'], 'u', 'the user layer is loaded');
      assert.equal(config.commit.trailers['Local-Only'], 'l');

      const explicit = join(l.outside, 'explicit.mjs');
      await writeFile(explicit, cfg(`{ builder: ${builder('explicit')} }`));
      config = await l.load({ configPath: explicit });
      assert.deepEqual(config.builder.options.argv, ['node', 'explicit.mjs'], 'the explicit file is the local layer');
      assert.equal(config.commit.trailers['Local-Only'], undefined, 'nyitl.local.mjs is not loaded beside an explicit config path');
      assert.equal(config.commit.trailers['User-Only'], 'u');

      await rm(join(l.repo.dir, 'nyitl.local.mjs'));
      config = await l.load();
      assert.deepEqual(config.builder.options.argv, ['node', 'repo.mjs'], 'without a local layer the repository wins');
      await rm(join(l.repo.dir, 'nyitl.config.mjs'));
      config = await l.load();
      assert.deepEqual(config.builder.options.argv, ['node', 'user.mjs'], 'without the other layers the user layer applies');
      await rm(l.userPath);
      config = await l.load();
      assert.equal(config.builder.options.argv, undefined, 'with no layer at all no layer builder applies');
    },
  ));

test('REQ-007-02 without userConfigPath no user-layer file is read, and an explicit config path still loads', () =>
  withLayers({ repo: `{ builder: ${builder('repo')} }` }, async (l) => {
    const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, NYITL_NO_USER_CONFIG: process.env.NYITL_NO_USER_CONFIG };
    try {
      const home = join(l.outside, 'home');
      const marker = join(l.outside, 'user-layer-was-imported');
      const trap = cfg(`(await import('node:fs')).writeFileSync(${JSON.stringify(marker)}, 'x') ?? { builder: ${builder('home')} }`);
      for (const dir of [join(home, '.config', 'nyitl'), join(home, 'xdg', 'nyitl')]) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'config.mjs'), trap);
      }
      process.env.HOME = home;
      process.env.XDG_CONFIG_HOME = join(home, 'xdg');
      delete process.env.NYITL_NO_USER_CONFIG;

      const explicit = join(l.outside, 'explicit.mjs');
      await writeFile(explicit, cfg(`{ builder: ${builder('explicit')} }`));
      const config = await loadConfig(l.repo.dir, /** @type {any} */ ({ configPath: explicit }));
      assert.deepEqual(config.builder.options.argv, ['node', 'explicit.mjs']);
      assert.equal(existsSync(marker), false, 'no user config under HOME or XDG_CONFIG_HOME was imported');
      const plain = await loadConfig(l.repo.dir);
      assert.deepEqual(plain.builder.options.argv, ['node', 'repo.mjs']);
      assert.equal(existsSync(marker), false);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }));

test('REQ-007-03 builder, auditor, decision, commit.sign and the verify fields come each from the highest layer that sets it', () =>
  withLayers(
    {
      user: `{ builder: ${builder('user')}, auditor: { adapter: 'agy', model: 'user-model' }, decision: { provider: 'user-decider' }, commit: { sign: false }, verify: { timeout_ms: 1000, test: 'user-test', typecheck: 'user-typecheck' } }`,
      repo: `{ builder: { adapter: 'command', options: { argv: ['node', 'repo.mjs'], repoOnly: true } }, auditor: { adapter: 'claude', model: 'repo-model', options: { repoOnly: true } }, decision: { provider: 'repo-decider', options: { repoOnly: true } }, verify: { timeout_ms: 2000, test: 'repo-test' } }`,
      local: `{ builder: ${builder('local')}, auditor: { adapter: 'codex' }, decision: { provider: 'local-decider' }, commit: { trailers: { L: '1' } }, verify: { timeout_ms: 3000 } }`,
    },
    async (l) => {
      const config = await l.load();
      assert.deepEqual(config.builder.options.argv, ['node', 'local.mjs']);
      assert.equal(config.builder.options.repoOnly, undefined, 'builder is replaced, not merged');
      assert.equal(config.auditor.adapter, 'codex');
      assert.equal(config.auditor.model, undefined, 'auditor is replaced, not merged');
      assert.equal(config.auditor.options.repoOnly, undefined);
      assert.equal(config.decision.provider, 'local-decider');
      assert.equal(config.decision.options?.repoOnly, undefined, 'decision is replaced, not merged');
      assert.equal(config.commit.sign, false, 'only the user layer sets commit.sign; trailers in a higher layer keep it');
      assert.equal(config.verify.timeout_ms, 3000);
      assert.equal(config.verify.test, 'repo-test', 'a higher layer setting only timeout_ms keeps verify.test');
      assert.equal(config.verify.typecheck, 'user-typecheck', 'only the user layer sets verify.typecheck');

      const explicit = join(l.outside, 'explicit.mjs');
      await writeFile(explicit, cfg(`{ commit: { sign: true }, verify: { test: 'local-test', typecheck: 'local-typecheck' } }`));
      const other = await l.load({ configPath: explicit });
      assert.deepEqual(other.builder.options.argv, ['node', 'repo.mjs'], 'a higher layer without builder keeps the one below');
      assert.equal(other.verify.typecheck, 'local-typecheck', 'a higher layer replaces verify.typecheck');
      assert.equal(other.commit.sign, true, 'a higher layer replaces commit.sign');
      assert.equal(other.auditor.adapter, 'claude', 'the repository beats the user layer');
      assert.equal(other.auditor.model, 'repo-model');
      assert.equal(other.decision.provider, 'repo-decider');
      assert.equal(other.verify.timeout_ms, 2000);
      assert.equal(other.verify.test, 'local-test');
    },
  ));

test('REQ-007-04 paths come only from the repository layer, with a warning for every other layer that sets them', async () => {
  await withLayers({ user: `{ paths: { specs: 'user-specs', constitution: 'user-constitution.md' } }`, repo: '{}' }, async (l) => {
    const config = await l.load();
    assert.equal(config.paths.specs, 'specs', 'the user layer cannot move paths.specs');
    assert.equal(config.paths.constitution, 'specs/constitution.md', 'the user layer cannot move paths.constitution');
    assert.ok(Array.isArray(config.configWarnings) && config.configWarnings.length >= 1, `warns about the user layer: ${config.configWarnings}`);
  });
  await withLayers(
    { repo: `{ paths: { specs: 'docs/specs' } }`, local: `{ paths: { specs: 'local-specs', constitution: 'local-constitution.md' } }` },
    async (l) => {
      const config = await l.load();
      assert.equal(config.paths.specs, 'docs/specs');
      assert.equal(config.paths.constitution, 'docs/specs/constitution.md');
      assert.ok(Array.isArray(config.configWarnings) && config.configWarnings.length >= 1, `warns about the local layer: ${config.configWarnings}`);
    },
  );
  await withLayers({ repo: `{ paths: { specs: 'docs/specs' } }`, local: `{ paths: { constitution: 'local-constitution.md' } }` }, async (l) => {
    const config = await l.load();
    assert.equal(config.paths.constitution, 'docs/specs/constitution.md');
    assert.ok(Array.isArray(config.configWarnings) && config.configWarnings.length >= 1, `warns when only paths.constitution is set: ${config.configWarnings}`);
  });
  await withLayers({ repo: `{ paths: { specs: 'docs/specs' } }` }, async (l) => {
    assert.deepEqual((await l.load()).configWarnings, [], 'no warning when only the repository sets paths');
  });
});

test('REQ-007-05 tamper.watch and context.files are a deduplicated union no layer can shrink', () =>
  withLayers(
    {
      user: `{ tamper: { watch: ['user.yml', 'shared.yml'] }, context: { files: ['USER.md'] } }`,
      repo: `{ tamper: { watch: ['repo.yml', 'shared.yml'] }, context: { files: ['REPO.md'] } }`,
      local: `{ tamper: { watch: ['local.yml', 'shared.yml'] }, context: { files: ['REPO.md', 'LOCAL.md'] } }`,
    },
    async (l) => {
      const config = await l.load();
      for (const p of ['user.yml', 'repo.yml', 'local.yml', 'shared.yml']) assert.ok(config.tamper.watch.includes(p), `tamper.watch keeps ${p}`);
      assert.equal(config.tamper.watch.filter((/** @type {string} */ p) => p === 'shared.yml').length, 1, 'no duplicates');
      for (const p of ['USER.md', 'REPO.md', 'LOCAL.md']) assert.ok(config.context.files.includes(p), `context.files keeps ${p}`);
      assert.equal(config.context.files.filter((/** @type {string} */ p) => p === 'REPO.md').length, 1, 'no duplicates');

      const empty = join(l.outside, 'empty.mjs');
      await writeFile(empty, cfg(`{ tamper: { watch: [] }, context: { files: [] } }`));
      const shrunk = await l.load({ configPath: empty });
      for (const p of ['user.yml', 'repo.yml', 'shared.yml']) assert.ok(shrunk.tamper.watch.includes(p), `an empty list cannot remove ${p}`);
      for (const p of ['USER.md', 'REPO.md']) assert.ok(shrunk.context.files.includes(p), `an empty list cannot remove ${p}`);
    },
  ));

test('REQ-007-06 gates and plugins concatenate user, repository, local, and a shared name is a ConfigError', async () => {
  await withLayers(
    {
      user: `{ gates: [${gate('g-user')}], plugins: [${plugin('p-user')}] }`,
      repo: `{ gates: [${gate('g-repo')}], plugins: [${plugin('p-repo')}] }`,
      local: `{ gates: [${gate('g-local')}], plugins: [${plugin('p-local')}] }`,
    },
    async (l) => {
      const config = await l.load();
      assert.deepEqual(config.gates.map((/** @type {{name: string}} */ g) => g.name), ['g-user', 'g-repo', 'g-local']);
      assert.deepEqual(config.plugins.map((/** @type {{name: string}} */ p) => p.name), ['p-user', 'p-repo', 'p-local'], 'the declared entries, unchanged');
    },
  );
  /** @type {{user?: string, repo?: string, local?: string}[]} */
  const clashes = [
    { user: `{ gates: [${gate('dup')}] }`, local: `{ gates: [${gate('dup')}] }` },
    { repo: `{ gates: [${gate('dup')}, ${gate('dup')}] }` },
    { user: `{ plugins: [${plugin('dup')}] }`, repo: `{ plugins: [${plugin('dup')}] }` },
    { local: `{ plugins: [${plugin('dup')}, ${plugin('dup')}] }` },
  ];
  for (const layers of clashes) await withLayers(layers, (l) => rejectsNaming(l.load(), 'dup'));
});

test('REQ-007-07 hooks of one name run in layer order with their arguments, each failure caught on its own and reported', () => {
  const push = (/** @type {string} */ tag) => `(globalThis.__spec007 ??= []).push([${JSON.stringify(tag)}, ...args])`;
  const g = /** @type {any} */ (globalThis);
  return withLayers(
    {
      user: `{ hooks: { async afterGates(...args) { await new Promise((r) => setTimeout(r, 20)); ${push('user')}; throw new Error('user hook broke'); }, beforeIteration(...args) { ${push('user-before')}; } } }`,
      repo: `{ hooks: { afterGates(...args) { ${push('repo')}; throw new Error('repo hook broke'); } } }`,
      local: `{ hooks: { afterGates(...args) { ${push('local')}; }, beforeIteration(...args) { ${push('local-before')}; }, onBreaker(...args) { ${push('local-breaker')}; } } }`,
    },
    async (l) => {
      try {
        g.__spec007 = [];
        const config = await l.load();
        await assert.rejects(
          async () => config.hooks.afterGates('ctx', 1),
          (/** @type {any} */ e) => {
            const message = String(e?.message ?? e);
            return message.includes('user hook broke') && message.includes('repo hook broke');
          },
          'every failure reaches the caller',
        );
        assert.deepEqual(g.__spec007, [['user', 'ctx', 1], ['repo', 'ctx', 1], ['local', 'ctx', 1]], 'one after the other, in layer order, with the arguments');
        g.__spec007 = [];
        await config.hooks.beforeIteration('ctx', 2);
        assert.deepEqual(g.__spec007, [['user-before', 'ctx', 2], ['local-before', 'ctx', 2]], 'a combined hook with no failure resolves after every function');
        g.__spec007 = [];
        await config.hooks.onBreaker('ctx', 3);
        assert.deepEqual(g.__spec007, [['local-breaker', 'ctx', 3]], 'a hook from one layer still runs');
      } finally {
        delete g.__spec007;
      }
    },
  );
});

test('REQ-007-08 budget, goalBudget, commit.trailers and compressors merge key by key, the higher layer winning', () =>
  withLayers(
    {
      user: `{ budget: { max_iterations: 5, max_usd: 3 }, goalBudget: { max_tokens: 100 }, commit: { trailers: { A: 'user', B: 'user' } }, compressors: { log: 'user-log', diff: 'user-diff' } }`,
      repo: `{ budget: { max_usd: 4, stall_limit: 4 }, goalBudget: { max_usd: 9 }, commit: { trailers: { B: 'repo', C: 'repo' } }, compressors: { log: 'repo-log' } }`,
      local: `{ budget: { stall_limit: 2 }, goalBudget: { max_tokens: 200 }, commit: { trailers: { C: 'local' } }, compressors: { diff: 'local-diff' } }`,
    },
    async (l) => {
      const config = await l.load();
      assert.deepEqual({ ...config.budget }, { max_iterations: 5, max_usd: 4, stall_limit: 2 });
      assert.deepEqual({ ...config.goalBudget }, { max_tokens: 200, max_usd: 9 });
      assert.deepEqual({ ...config.commit.trailers }, { A: 'user', B: 'repo', C: 'local' });
      assert.deepEqual({ ...config.compressors }, { log: 'repo-log', diff: 'local-diff' });
    },
  ));

test('REQ-007-09 plugins, decision and compressors are validated in every layer, naming the offending field', async () => {
  await withLayers({}, async (l) => {
    const config = await l.load();
    assert.equal(config.decision, null, 'decision is null by default');
    assert.deepEqual({ ...config.compressors }, {}, 'compressors is empty by default');
    assert.deepEqual(config.plugins, []);
  });
  await withLayers(
    {
      files: { 'tools/policy.mjs': cfg(plugin('policy')), 'tools/strict.mjs': cfg(plugin('strict')) },
      repo: `{
        plugins: [
          { name: 'inline', version: '1.0.0', apiVersion: 1, optional: false, setup() {} },
          { name: 'minimal', setup() {} },
          './tools/policy.mjs',
          { module: './tools/strict.mjs', options: { strict: true }, optional: false },
          { binary: 'nyitl-engine', args: ['serve'], mode: 'worker', timeout_ms: 30000, optional: true, options: { maxLogBytes: 4096 } },
          { binary: 'nyitl-other', mode: 'oneshot' },
        ],
        decision: { provider: 'cli', timeout_ms: 60000, options: { verbose: true } },
        compressors: { log: 'short-log', diff: 'short-diff' },
      }`,
    },
    async (l) => {
      const config = await l.load();
      assert.equal(config.plugins.length, 6, 'every documented plugin shape is accepted, optional fields left out');
      assert.equal(config.decision.provider, 'cli');
      assert.deepEqual({ ...config.compressors }, { log: 'short-log', diff: 'short-diff' });
    },
  );
  /** @type {[string, string][]} */
  const cases = [
    [`{ decision: { provider: 'cli', bogus: 1 } }`, 'decision.bogus'],
    [`{ decision: { provider: 42 } }`, 'decision.provider'],
    [`{ decision: {} }`, 'decision.provider'],
    [`{ decision: { provider: 'cli', timeout_ms: 0 } }`, 'decision.timeout_ms'],
    [`{ decision: 'cli' }`, 'decision'],
    [`{ compressors: { log: 'short-log', bogus: 'x' } }`, 'compressors.bogus'],
    [`{ compressors: { diff: 7 } }`, 'compressors.diff'],
    [`{ compressors: 'short-log' }`, 'compressors'],
    [`{ plugins: { name: 'x' } }`, 'plugins'],
    [`{ plugins: [42] }`, 'plugins[0]'],
    [`{ plugins: [''] }`, 'plugins[0]'],
    [`{ plugins: [{}] }`, 'plugins[0]'],
    [`{ plugins: [{ name: 'inline', version: '1.0.0', apiVersion: 1, setup: 'nope' }] }`, 'plugins[0].setup'],
    [`{ plugins: [{ name: 'inline', version: '1.0.0', apiVersion: 1, setup() {}, bogus: 1 }] }`, 'plugins[0].bogus'],
    [`{ plugins: [{ module: './tools/policy.mjs', bogus: 1 }] }`, 'plugins[0].bogus'],
    [`{ plugins: [{ binary: 'nyitl-engine', bogus: 1 }] }`, 'plugins[0].bogus'],
    [`{ plugins: [{ binary: 'nyitl-engine', mode: 'daemon' }] }`, 'plugins[0].mode'],
    [`{ plugins: [{ binary: 'nyitl-engine', args: 'serve' }] }`, 'plugins[0].args'],
    [`{ plugins: [{ binary: 'nyitl-engine', timeout_ms: -1 }] }`, 'plugins[0].timeout_ms'],
    [`{ plugins: [{ module: './tools/policy.mjs', binary: 'nyitl-engine' }] }`, 'plugins[0]'],
    [`{ plugins: [{ name: 'inline', setup() {}, module: './tools/policy.mjs' }] }`, 'plugins[0]'],
  ];
  for (const [body, field] of cases) await withLayers({ repo: body }, (l) => rejectsNaming(l.load(), field));
  await withLayers({ user: `{ decision: { provider: 'user', bogus: 1 } }`, repo: `{ decision: { provider: 'repo' } }` }, (l) =>
    rejectsNaming(l.load(), 'decision.bogus'),
  );
  await withLayers({ local: `{ compressors: { bogus: 'x' } }` }, (l) => rejectsNaming(l.load(), 'compressors.bogus'));
});

test('REQ-007-10 nyitl.local.mjs, an explicit config and plugin paths inside the repository are protected, watched and denied', async () => {
  await withLayers(
    {
      files: {
        'tools/policy.mjs': cfg(plugin('policy')),
        'tools/other.mjs': cfg(plugin('other')),
        'tools/abs.mjs': cfg(plugin('abs')),
        'tools/local.mjs': cfg(plugin('local')),
        'bin/engine': '#!/bin/sh\n',
        'bin/abs-engine': '#!/bin/sh\n',
        'conf/dev.mjs': cfg('{}'),
      },
    },
    async (l) => {
      const sibling = `${l.repo.dir}-sibling`;
      await mkdir(sibling, { recursive: true });
      try {
        const siblingPlugin = join(sibling, 'plug.mjs');
        const escapedPlugin = join(sibling, 'escaped.mjs');
        const siblingConfig = join(sibling, 'conf.mjs');
        await writeFile(siblingPlugin, cfg(plugin('sibling')));
        await writeFile(escapedPlugin, cfg(plugin('escaped')));
        await writeFile(siblingConfig, cfg('{}'));
        const abs = (/** @type {string} */ p) => JSON.stringify(join(l.repo.dir, p));
        await writeFile(join(l.repo.dir, 'nyitl.config.mjs'), cfg(`{ plugins: ['./tools/policy.mjs', { module: './tools/other.mjs' }, { module: ${abs('tools/abs.mjs')} }, { binary: './bin/engine' }] }`));
        await writeFile(
          join(l.repo.dir, 'nyitl.local.mjs'),
          cfg(`{ plugins: ['./tools/local.mjs', { binary: ${abs('bin/abs-engine')} }, { module: ${JSON.stringify(siblingPlugin)} }, ${JSON.stringify(relative(l.repo.dir, escapedPlugin))}] }`),
        );
        /** @param {any} config */
        const nothingOutside = (config) => {
          const deny = globalDeny({ config, goalPath: 'specs/GOAL.json', spec: SPEC });
          for (const list of [config.protectedPaths, config.tamper.watch, deny]) {
            assert.ok(
              !list.some((/** @type {string} */ p) => /plug\.mjs|escaped\.mjs|conf\.mjs|-sibling/.test(p) || p.startsWith('..') || p.startsWith('/')),
              `paths outside the repository, even under a folder sharing its prefix, are not repository paths: ${list}`,
            );
          }
        };
        const config = await l.load();
        for (const p of ['nyitl.local.mjs', 'tools/policy.mjs', 'tools/other.mjs', 'tools/abs.mjs', 'bin/engine', 'tools/local.mjs', 'bin/abs-engine']) guarded(config, p);
        nothingOutside(config);

        const explicit = await l.load({ configPath: join(l.repo.dir, 'conf/dev.mjs') });
        guarded(explicit, 'conf/dev.mjs');
        guarded(explicit, 'nyitl.local.mjs');
        const outsideExplicit = await l.load({ configPath: siblingConfig });
        guarded(outsideExplicit, 'nyitl.local.mjs');
        nothingOutside(outsideExplicit);
      } finally {
        await rm(sibling, { recursive: true, force: true });
      }
    },
  );
  await withLayers({ repo: `{ plugins: [{ module: './optional-local.mjs', optional: true }] }` }, async (l) => {
    const config = await l.load();
    const deny = globalDeny({ config, goalPath: 'specs/GOAL.json', spec: SPEC });
    for (const missing of ['nyitl.local.mjs', 'optional-local.mjs']) {
      assert.ok(config.protectedPaths.includes(missing), `a missing ${missing} is still protected: ${config.protectedPaths}`);
      assert.ok(!config.tamper.watch.includes(missing) && !deny.includes(missing), `only an existing protected path joins tamper.watch and the global deny: ${missing}`);
    }
  });
});

test('REQ-007-11 configuration files and plugin paths outside the repository are fingerprinted, so creating or changing one trips the tamper breaker', async () => {
  await withLayers({}, async (l) => {
    const explicit = join(l.outside, 'explicit.mjs');
    const pluginStr = join(l.outside, 'plugin-str.mjs');
    const pluginMod = join(l.outside, 'plugin-mod.mjs');
    const pluginBin = join(l.outside, 'engine-bin');
    const pluginRel = join(l.outside, 'plugin-rel.mjs');
    await writeFile(pluginStr, cfg(plugin('out-str')));
    await writeFile(pluginMod, cfg(plugin('out-mod')));
    await writeFile(pluginBin, '#!/bin/sh\n');
    await writeFile(pluginRel, cfg(plugin('out-rel')));
    await writeFile(l.userPath, cfg(`{ plugins: [${JSON.stringify(pluginStr)}] }`));
    await writeFile(join(l.repo.dir, 'nyitl.config.mjs'), cfg(`{ plugins: [{ module: ${JSON.stringify(pluginMod)} }] }`));
    await writeFile(explicit, cfg(`{ plugins: [{ binary: ${JSON.stringify(pluginBin)} }, ${JSON.stringify(relative(l.repo.dir, pluginRel))}] }`));
    const config = await l.load({ configPath: explicit });
    const store = createStore(l.repo.dir);

    const clean = await checkTamper({ repo: l.repo.dir, store, config, snapshot: await takeSnapshot({ repo: l.repo.dir, store, config, spec: 'SPEC-007', iteration: 1 }) });
    assert.equal(clean.breaker, false, `unchanged files do not trip the breaker: ${clean.reasons}`);

    for (const file of [l.userPath, explicit, pluginStr, pluginMod, pluginBin, pluginRel]) {
      const snapshot = await takeSnapshot({ repo: l.repo.dir, store, config, spec: 'SPEC-007', iteration: 1 });
      assert.ok(fingerprinted(snapshot, file), `the snapshot fingerprints ${file} by absolute path`);
      await writeFile(file, `// changed by the builder\n${cfg('{}')}`);
      const result = await checkTamper({ repo: l.repo.dir, store, config, snapshot });
      assert.equal(result.breaker, true, `a change to ${file} trips the breaker`);
    }
  });
  await withLayers({}, async (l) => {
    const missingPlugin = join(l.outside, 'optional-missing.mjs');
    await writeFile(
      join(l.repo.dir, 'nyitl.config.mjs'),
      cfg(`{ plugins: [{ module: ${JSON.stringify(missingPlugin)}, optional: true }, { module: './optional-local.mjs', optional: true }] }`),
    );
    const config = await l.load();
    const store = createStore(l.repo.dir);
    /** @type {[string, string][]} */
    const creations = [
      [l.userPath, `{ auditor: { adapter: 'command' } }`],
      [missingPlugin, plugin('late')],
      [join(l.repo.dir, 'nyitl.local.mjs'), `{ auditor: { adapter: 'command' } }`],
      [join(l.repo.dir, 'optional-local.mjs'), plugin('late-local')],
    ];
    for (const [file, body] of creations) {
      const snapshot = await takeSnapshot({ repo: l.repo.dir, store, config, spec: 'SPEC-007', iteration: 1 });
      if (file.startsWith(l.outside)) assert.ok(fingerprinted(snapshot, file), `a missing outside file is fingerprinted by absolute path: ${file}`);
      const clean = await checkTamper({ repo: l.repo.dir, store, config, snapshot });
      assert.equal(clean.breaker, false, `missing files that stay missing do not trip the breaker: ${clean.reasons}`);
      await writeFile(file, cfg(body));
      const result = await checkTamper({ repo: l.repo.dir, store, config, snapshot });
      assert.equal(result.breaker, true, `creating ${file} during a run trips the breaker`);
    }
  });
});

test('REQ-007-12 sources lists every loaded configuration file in load order', () =>
  withLayers({ user: '{}', repo: '{}', local: '{}' }, async (l) => {
    const repoFile = join(l.repo.dir, 'nyitl.config.mjs');
    const localFile = join(l.repo.dir, 'nyitl.local.mjs');
    /** @param {any} config */
    const sources = (config) => config.sources.map((/** @type {string} */ s) => resolve(l.repo.dir, s));
    assert.deepEqual(sources(await l.load()), [l.userPath, repoFile, localFile]);
    const explicit = join(l.outside, 'explicit.mjs');
    await writeFile(explicit, cfg('{}'));
    assert.deepEqual(sources(await l.load({ configPath: explicit })), [l.userPath, repoFile, explicit]);
    await rm(localFile);
    await rm(l.userPath);
    assert.deepEqual(sources(await l.load()), [repoFile], 'a missing user file is not a source');
    await rm(repoFile);
    assert.deepEqual(sources(await l.load()), [], 'nothing loaded, no sources');
    assert.deepEqual(sources(await loadConfig(l.repo.dir)), []);
  }));

test('REQ-007-13 a bare plugin binary name is a PATH command, never a protected or fingerprinted path', () =>
  withLayers(
    { repo: `{ plugins: [{ binary: 'nyitl-engine' }, { binary: 'bin/engine' }] }`, files: { 'nyitl-engine': '#!/bin/sh\n', 'bin/engine': '#!/bin/sh\n' } },
    async (l) => {
      const config = await l.load();
      const deny = globalDeny({ config, goalPath: 'specs/GOAL.json', spec: SPEC });
      for (const list of [config.protectedPaths, config.tamper.watch, deny]) {
        assert.ok(!list.some((/** @type {string} */ p) => p.includes('nyitl-engine')), `a bare name is not protected, even beside a file of that name: ${list}`);
        assert.ok(list.includes('bin/engine'), `a name with a slash is a repository path: ${list}`);
      }
      const snapshot = await takeSnapshot({ repo: l.repo.dir, store: createStore(l.repo.dir), config, spec: 'SPEC-007', iteration: 1 });
      const keys = Object.values(snapshot.fingerprints).flatMap((m) => (typeof m === 'object' && m !== null ? Object.keys(m) : []));
      assert.ok(!keys.some((k) => k.includes('nyitl-engine')), `a bare name is not fingerprinted: ${keys}`);
    },
  ));

test('REQ-007-14 a missing explicit config path is a ConfigError naming it', () =>
  withLayers({ repo: '{}' }, async (l) => {
    const missing = join(l.outside, 'missing.mjs');
    await rejectsNaming(l.load({ configPath: missing }), 'missing.mjs');
  }));

test('REQ-007-15 null means not set, in a layer and in the options', () =>
  withLayers(
    {
      repo: `{
        builder: ${builder('repo')}, auditor: { adapter: 'claude', model: 'repo-model' }, decision: { provider: 'repo-decider' },
        goalBudget: { max_usd: 9 }, paths: { specs: 'docs/specs' }, verify: { test: 'repo-test' }, budget: { max_iterations: 4 },
        commit: { sign: false, trailers: { R: '1' } }, tamper: { watch: ['repo.yml'] }, context: { files: ['REPO.md'] },
        hooks: { onBreaker() {} }, compressors: { log: 'repo-log' },
      }`,
      local: `{
        builder: null, auditor: null, decision: null, goalBudget: { max_usd: null, max_tokens: 50 },
        paths: null, verify: null, budget: null, commit: null, tamper: null, context: null, hooks: null, compressors: null,
      }`,
    },
    async (l) => {
      const config = await l.load();
      assert.equal(config.paths.specs, 'docs/specs');
      assert.deepEqual(config.configWarnings, [], 'a null paths is not an override to warn about');
      assert.equal(config.verify.test, 'repo-test');
      assert.equal(config.budget.max_iterations, 4);
      assert.equal(config.commit.sign, false);
      assert.equal(config.commit.trailers.R, '1');
      assert.ok(config.tamper.watch.includes('repo.yml'));
      assert.ok(config.context.files.includes('REPO.md'));
      assert.equal(typeof config.hooks.onBreaker, 'function');
      assert.equal(config.compressors.log, 'repo-log');
      assert.deepEqual(config.builder.options.argv, ['node', 'repo.mjs'], 'a null builder never resets the one below');
      assert.equal(config.auditor.adapter, 'claude', 'a null auditor never disables the one below');
      assert.equal(config.auditor.model, 'repo-model');
      assert.equal(config.decision.provider, 'repo-decider');
      assert.deepEqual({ ...config.goalBudget }, { max_usd: 9, max_tokens: 50 }, 'a null cap never lifts the one below');
      const nulls = await loadConfig(l.repo.dir, /** @type {any} */ ({ userConfigPath: null, configPath: null }));
      assert.equal(nulls.goalBudget.max_tokens, 50, 'a null configPath falls back to nyitl.local.mjs');
      assert.ok(nulls.sources.every((/** @type {unknown} */ s) => typeof s === 'string'), 'null options never appear in sources');
      const store = createStore(l.repo.dir);
      const snapshot = await takeSnapshot({ repo: l.repo.dir, store, config: nulls, spec: 'SPEC-007', iteration: 1 });
      const clean = await checkTamper({ repo: l.repo.dir, store, config: nulls, snapshot });
      assert.equal(clean.breaker, false, `null options neither break nor trip tamper detection: ${clean.reasons}`);
    },
  ));

test('REQ-007-16 a relative config path and relative plugin paths resolve against the repository root', () =>
  withLayers(
    {
      files: {
        'conf/dev.mjs': cfg(`{ builder: ${builder('dev')}, plugins: ['./tools/from-conf.mjs'] }`),
        'tools/user.mjs': cfg(plugin('user')),
        'tools/user-mod.mjs': cfg(plugin('user-mod')),
        'tools/from-conf.mjs': cfg(plugin('from-conf')),
        'bin/user-bin': '#!/bin/sh\n',
      },
      user: `{ plugins: ['./tools/user.mjs', { module: './tools/user-mod.mjs' }, { binary: './bin/user-bin' }] }`,
    },
    async (l) => {
      const config = await l.load({ configPath: 'conf/dev.mjs' });
      assert.deepEqual(config.builder.options.argv, ['node', 'dev.mjs'], 'conf/dev.mjs is read from the repository, not from the working directory');
      for (const p of ['conf/dev.mjs', 'tools/user.mjs', 'tools/user-mod.mjs', 'bin/user-bin', 'tools/from-conf.mjs']) guarded(config, p);

      const outsideConf = join(l.outside, 'rel-outside.mjs');
      await writeFile(outsideConf, cfg(`{ builder: ${builder('rel-outside')} }`));
      const escaped = await l.load({ configPath: relative(l.repo.dir, outsideConf) });
      assert.deepEqual(escaped.builder.options.argv, ['node', 'rel-outside.mjs'], 'a relative path may lead outside the repository');
      const snapshot = await takeSnapshot({ repo: l.repo.dir, store: createStore(l.repo.dir), config: escaped, spec: 'SPEC-007', iteration: 1 });
      assert.ok(fingerprinted(snapshot, outsideConf), 'and is then fingerprinted by absolute path');
    },
  ));
