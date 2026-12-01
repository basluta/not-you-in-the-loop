// SPEC-007 locked acceptance tests: layered external configuration.
// Every layer is a real file loaded through loadConfig: the user layer and any
// other outside file live in a temp dir outside the repository; the repository
// layer and the local layer live in a throwaway git repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeRepo } from '../../helpers/repo.mjs';
import { loadConfig, globalDeny, ConfigError } from '../../../packages/core/src/config.mjs';
import { takeSnapshot, checkTamper } from '../../../packages/core/src/tamper.mjs';
import { createStore } from '../../../packages/core/src/state-store.mjs';

/** @param {string} body a JavaScript expression for the default export */
const cfg = (body) => `export default ${body};\n`;

/** A spec as globalDeny reads it. */
const SPEC = /** @type {any} */ ({ parsed: { frontmatter: { context_files: [] } } });

/**
 * A throwaway repository with up to three layers. `user` is written outside
 * the repository; `repo` becomes nyitl.config.mjs and `local` a gitignored
 * nyitl.local.mjs. `load` passes the user layer path unless told otherwise.
 * @param {{user?: string, repo?: string, local?: string, files?: Record<string, string>}} [o]
 */
async function layers(o = {}) {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-spec007-')));
  const files = { '.gitignore': 'nyitl.local.mjs\n', ...(o.files ?? {}) };
  if (o.repo !== undefined) files['nyitl.config.mjs'] = cfg(o.repo);
  const repo = await makeRepo({ files });
  if (o.local !== undefined) await repo.write('nyitl.local.mjs', cfg(o.local));
  const userPath = join(outside, 'user.mjs');
  if (o.user !== undefined) await writeFile(userPath, cfg(o.user));
  return {
    repo,
    outside,
    userPath,
    /** @param {Record<string, unknown>} [opts] */
    load: (opts = {}) => /** @type {Promise<any>} */ (loadConfig(repo.dir, /** @type {any} */ ({ userConfigPath: userPath, ...opts }))),
    cleanup: async () => {
      await repo.cleanup();
      await rm(outside, { recursive: true, force: true });
    },
  };
}

/**
 * Asserts a ConfigError that names the field in its `field` or its message.
 * @param {Promise<unknown>} promise
 * @param {string} field
 */
async function rejectsNaming(promise, field) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof ConfigError, `expected a ConfigError, got ${e}`);
    assert.ok(`${e.field}\n${e.message}`.includes(field), `the error names ${field}: ${e.field} / ${e.message}`);
    return true;
  });
}

const builder = (/** @type {string} */ tag) => `{ adapter: 'command', options: { argv: ['node', '${tag}.mjs'] } }`;

test('REQ-007-01 three layers load user, repository, local, and an explicit config path replaces nyitl.local.mjs', async () => {
  const l = await layers({
    user: `{ builder: ${builder('user')}, commit: { trailers: { 'User-Only': 'u' } } }`,
    repo: `{ builder: ${builder('repo')} }`,
    local: `{ builder: ${builder('local')}, commit: { trailers: { 'Local-Only': 'l' } } }`,
  });
  try {
    let config = await l.load();
    assert.deepEqual(config.builder.options.argv, ['node', 'local.mjs'], 'the local layer wins');
    assert.equal(config.commit.trailers['User-Only'], 'u', 'the user layer is loaded');
    assert.equal(config.commit.trailers['Local-Only'], 'l');

    const explicit = join(l.outside, 'explicit.mjs');
    await writeFile(explicit, cfg(`{ builder: ${builder('explicit')} }`));
    config = await l.load({ configPath: explicit });
    assert.deepEqual(config.builder.options.argv, ['node', 'explicit.mjs'], 'the explicit file is the local layer');
    assert.equal(config.commit.trailers['Local-Only'], undefined, 'nyitl.local.mjs is not loaded beside --config');
    assert.equal(config.commit.trailers['User-Only'], 'u');

    await rm(join(l.repo.dir, 'nyitl.local.mjs'));
    config = await l.load();
    assert.deepEqual(config.builder.options.argv, ['node', 'repo.mjs'], 'without a local layer the repository wins');
    await rm(join(l.repo.dir, 'nyitl.config.mjs'));
    config = await l.load();
    assert.deepEqual(config.builder.options.argv, ['node', 'user.mjs'], 'without the other layers the user layer applies');
  } finally {
    await l.cleanup();
  }
});

test('REQ-007-02 without userConfigPath no user-layer file is read, and an explicit config path still loads', async () => {
  const l = await layers({ repo: `{ builder: ${builder('repo')} }` });
  const home = join(l.outside, 'home');
  const marker = join(l.outside, 'user-layer-was-imported');
  const trap = cfg(`(await import('node:fs')).writeFileSync(${JSON.stringify(marker)}, 'x') ?? { builder: ${builder('home')} }`);
  for (const dir of [join(home, '.config', 'nyitl'), join(home, 'xdg', 'nyitl')]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'config.mjs'), trap);
  }
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, 'xdg');
  try {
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
    await l.cleanup();
  }
});

test('REQ-007-03 builder, auditor, decision, commit.sign and verify.timeout_ms come whole from the highest layer that sets them', async () => {
  const l = await layers({
    user: `{ builder: ${builder('user')}, auditor: { adapter: 'agy', model: 'user-model' }, decision: { provider: 'user-decider' }, commit: { sign: false }, verify: { timeout_ms: 1000 } }`,
    repo: `{ builder: { adapter: 'command', options: { argv: ['node', 'repo.mjs'], repoOnly: true } }, auditor: { adapter: 'claude', model: 'repo-model', options: { repoOnly: true } }, decision: { provider: 'repo-decider', options: { repoOnly: true } }, verify: { timeout_ms: 2000 } }`,
    local: `{ builder: ${builder('local')}, auditor: { adapter: 'codex' }, decision: { provider: 'local-decider' }, verify: { timeout_ms: 3000 } }`,
  });
  try {
    const config = await l.load();
    assert.deepEqual(config.builder.options.argv, ['node', 'local.mjs']);
    assert.equal(config.builder.options.repoOnly, undefined, 'builder is replaced, not merged');
    assert.equal(config.auditor.adapter, 'codex');
    assert.equal(config.auditor.model, undefined, 'auditor is replaced, not merged');
    assert.equal(config.auditor.options.repoOnly, undefined);
    assert.equal(config.decision.provider, 'local-decider');
    assert.equal(config.decision.options?.repoOnly, undefined, 'decision is replaced, not merged');
    assert.equal(config.commit.sign, false, 'only the user layer sets commit.sign');
    assert.equal(config.verify.timeout_ms, 3000);
  } finally {
    await l.cleanup();
  }
});

test('REQ-007-04 paths come only from the repository layer, with a warning for every other layer that sets them', async () => {
  const l = await layers({
    user: `{ paths: { specs: 'user-specs' } }`,
    repo: `{ paths: { specs: 'docs/specs' } }`,
    local: `{ paths: { specs: 'local-specs', constitution: 'local-constitution.md' } }`,
  });
  try {
    const config = await l.load();
    assert.equal(config.paths.specs, 'docs/specs');
    assert.equal(config.paths.constitution, 'docs/specs/constitution.md');
    assert.ok(Array.isArray(config.configWarnings));
    assert.ok(config.configWarnings.some((/** @type {string} */ w) => w.includes('paths.specs')), `warns about paths.specs: ${config.configWarnings}`);
    assert.ok(config.configWarnings.some((/** @type {string} */ w) => w.includes('paths.constitution')), `warns about paths.constitution: ${config.configWarnings}`);

  } finally {
    await l.cleanup();
  }
  const clean = await layers({ repo: `{ paths: { specs: 'docs/specs' } }` });
  try {
    assert.deepEqual((await clean.load()).configWarnings, [], 'no warning when only the repository sets paths');
  } finally {
    await clean.cleanup();
  }
});

test('REQ-007-05 tamper.watch and context.files are a deduplicated union no layer can shrink', async () => {
  const l = await layers({
    user: `{ tamper: { watch: ['user.yml', 'shared.yml'] }, context: { files: ['USER.md'] } }`,
    repo: `{ tamper: { watch: ['repo.yml', 'shared.yml'] }, context: { files: ['REPO.md'] } }`,
    local: `{ tamper: { watch: [] }, context: { files: ['REPO.md', 'LOCAL.md'] } }`,
  });
  try {
    const config = await l.load();
    for (const p of ['user.yml', 'repo.yml', 'shared.yml']) assert.ok(config.tamper.watch.includes(p), `tamper.watch keeps ${p}`);
    assert.equal(config.tamper.watch.filter((/** @type {string} */ p) => p === 'shared.yml').length, 1, 'no duplicates');
    for (const p of ['USER.md', 'REPO.md', 'LOCAL.md']) assert.ok(config.context.files.includes(p), `context.files keeps ${p}`);
    assert.equal(config.context.files.filter((/** @type {string} */ p) => p === 'REPO.md').length, 1, 'no duplicates');
  } finally {
    await l.cleanup();
  }
});

test('REQ-007-06 gates and plugins concatenate user, repository, local, and a shared name is a ConfigError', async () => {
  const gate = (/** @type {string} */ name) => `{ name: '${name}', run: async () => ({ verdict: 'pass' }) }`;
  const plugin = (/** @type {string} */ name) => `{ name: '${name}', version: '1.0.0', apiVersion: 1, setup() {} }`;
  const l = await layers({
    user: `{ gates: [${gate('g-user')}], plugins: [${plugin('p-user')}] }`,
    repo: `{ gates: [${gate('g-repo')}], plugins: [${plugin('p-repo')}] }`,
    local: `{ gates: [${gate('g-local')}], plugins: [${plugin('p-local')}] }`,
  });
  try {
    const config = await l.load();
    assert.deepEqual(config.gates.map((/** @type {{name: string}} */ g) => g.name), ['g-user', 'g-repo', 'g-local']);
    assert.deepEqual(config.plugins.map((/** @type {{name: string}} */ p) => p.name), ['p-user', 'p-repo', 'p-local']);
  } finally {
    await l.cleanup();
  }
  const gates = await layers({ user: `{ gates: [${gate('dup')}] }`, local: `{ gates: [${gate('dup')}] }` });
  try {
    await rejectsNaming(gates.load(), 'dup');
  } finally {
    await gates.cleanup();
  }
  const plugins = await layers({ user: `{ plugins: [${plugin('dup')}] }`, repo: `{ plugins: [${plugin('dup')}] }` });
  try {
    await rejectsNaming(plugins.load(), 'dup');
  } finally {
    await plugins.cleanup();
  }
});

test('REQ-007-07 hooks of one name run in layer order, each failure caught on its own and reported', async () => {
  const push = (/** @type {string} */ tag) => `(globalThis.__spec007 ??= []).push('${tag}')`;
  const l = await layers({
    user: `{ hooks: { afterGates() { ${push('user')}; } } }`,
    repo: `{ hooks: { afterGates() { ${push('repo')}; throw new Error('repo hook broke'); } } }`,
    local: `{ hooks: { afterGates() { ${push('local')}; }, beforeIteration() { ${push('local-before')}; } } }`,
  });
  const g = /** @type {any} */ (globalThis);
  try {
    g.__spec007 = [];
    const config = await l.load();
    await assert.rejects(
      async () => config.hooks.afterGates({}),
      (/** @type {any} */ e) => String(e?.message ?? e).includes('repo hook broke'),
      'the failure is reported to the caller',
    );
    assert.deepEqual(g.__spec007, ['user', 'repo', 'local'], 'every function ran, in order, after the failure too');
    g.__spec007 = [];
    await config.hooks.beforeIteration({});
    assert.deepEqual(g.__spec007, ['local-before'], 'a hook from one layer still runs');
  } finally {
    delete g.__spec007;
    await l.cleanup();
  }
});

test('REQ-007-08 budget, goalBudget and commit.trailers merge key by key, the higher layer winning', async () => {
  const l = await layers({
    user: `{ budget: { max_iterations: 5, max_usd: 3 }, goalBudget: { max_tokens: 100 }, commit: { trailers: { A: 'user', B: 'user' } } }`,
    repo: `{ budget: { max_usd: 4, stall_limit: 4 }, goalBudget: { max_usd: 9 }, commit: { trailers: { B: 'repo', C: 'repo' } } }`,
    local: `{ budget: { stall_limit: 2 }, goalBudget: { max_tokens: 200 }, commit: { trailers: { C: 'local' } } }`,
  });
  try {
    const config = await l.load();
    assert.deepEqual({ ...config.budget }, { max_iterations: 5, max_usd: 4, stall_limit: 2 });
    assert.deepEqual({ ...config.goalBudget }, { max_tokens: 200, max_usd: 9 });
    assert.deepEqual({ ...config.commit.trailers }, { A: 'user', B: 'repo', C: 'local' });
  } finally {
    await l.cleanup();
  }
});

test('REQ-007-09 plugins, decision and compressors are validated, naming the offending field', async () => {
  const valid = await layers({
    files: {
      'tools/policy.mjs': cfg(`{ name: 'policy', version: '1.0.0', apiVersion: 1, setup() {} }`),
      'tools/strict.mjs': cfg(`{ name: 'strict', version: '1.0.0', apiVersion: 1, setup() {} }`),
    },
    repo: `{
      plugins: [
        { name: 'inline', version: '1.0.0', apiVersion: 1, optional: false, setup() {} },
        './tools/policy.mjs',
        { module: './tools/strict.mjs', options: { strict: true }, optional: false },
        { binary: 'nyitl-engine', args: ['serve'], mode: 'worker', timeout_ms: 30000, optional: true, options: { maxLogBytes: 4096 } },
      ],
      decision: { provider: 'cli', timeout_ms: 60000, options: { verbose: true } },
      compressors: { log: 'short-log', diff: 'short-diff' },
    }`,
  });
  try {
    const config = await valid.load();
    assert.equal(config.plugins.length, 4, 'every documented plugin shape is accepted');
    assert.equal(config.decision.provider, 'cli');
    assert.equal(config.compressors.log, 'short-log');
    assert.equal(config.compressors.diff, 'short-diff');
  } finally {
    await valid.cleanup();
  }
  /** @type {[string, string][]} */
  const cases = [
    [`{ decision: { provider: 'cli', bogus: 1 } }`, 'decision.bogus'],
    [`{ decision: { provider: 42 } }`, 'decision.provider'],
    [`{ decision: 'cli' }`, 'decision'],
    [`{ compressors: { log: 'short-log', bogus: 'x' } }`, 'compressors.bogus'],
    [`{ compressors: { diff: 7 } }`, 'compressors.diff'],
    [`{ plugins: [42] }`, 'plugins[0]'],
    [`{ plugins: { name: 'x' } }`, 'plugins'],
    [`{ plugins: [{ binary: 'nyitl-engine', bogus: 1 }] }`, 'plugins[0].bogus'],
    [`{ plugins: [{ binary: 'nyitl-engine', mode: 'daemon' }] }`, 'plugins[0].mode'],
    [`{ plugins: [{ module: './tools/policy.mjs', bogus: 1 }] }`, 'plugins[0].bogus'],
  ];
  for (const [body, field] of cases) {
    const l = await layers({ repo: body });
    try {
      await rejectsNaming(l.load(), field);
    } finally {
      await l.cleanup();
    }
  }
});

test('REQ-007-10 a local layer, an explicit config or a plugin path inside the repository is protected, watched and denied', async () => {
  const l = await layers({
    files: {
      'tools/policy.mjs': cfg(`{ name: 'policy', version: '1.0.0', apiVersion: 1, setup() {} }`),
      'tools/other.mjs': cfg(`{ name: 'other', version: '1.0.0', apiVersion: 1, setup() {} }`),
      'tools/abs.mjs': cfg(`{ name: 'abs', version: '1.0.0', apiVersion: 1, setup() {} }`),
      'bin/engine': '#!/bin/sh\n',
      'conf/dev.mjs': cfg('{}'),
    },
    local: '{}',
  });
  try {
    await writeFile(
      join(l.repo.dir, 'nyitl.config.mjs'),
      cfg(`{ plugins: ['./tools/policy.mjs', { module: './tools/other.mjs' }, { module: ${JSON.stringify(join(l.repo.dir, 'tools/abs.mjs'))} }, { binary: './bin/engine' }] }`),
    );
    /** @param {any} config @param {string} path */
    const guarded = (config, path) => {
      assert.ok(config.protectedPaths.includes(path), `protectedPaths has ${path}: ${config.protectedPaths}`);
      assert.ok(config.tamper.watch.includes(path), `tamper.watch has ${path}: ${config.tamper.watch}`);
      const deny = globalDeny({ config, goalPath: 'specs/GOAL.json', spec: SPEC });
      assert.ok(deny.includes(path), `globalDeny has ${path}: ${deny}`);
    };
    let config = await l.load();
    for (const p of ['nyitl.local.mjs', 'tools/policy.mjs', 'tools/other.mjs', 'tools/abs.mjs', 'bin/engine']) guarded(config, p);
    config = await l.load({ configPath: join(l.repo.dir, 'conf/dev.mjs') });
    guarded(config, 'conf/dev.mjs');
  } finally {
    await l.cleanup();
  }
});

test('REQ-007-11 a configuration file or plugin path outside the repository is fingerprinted, so a change trips the tamper breaker', async () => {
  const l = await layers({ user: '{}' });
  try {
    const explicit = join(l.outside, 'explicit.mjs');
    const plugin = join(l.outside, 'plugin.mjs');
    await writeFile(explicit, cfg('{}'));
    await writeFile(plugin, cfg(`{ name: 'outside', version: '1.0.0', apiVersion: 1, setup() {} }`));
    await writeFile(join(l.repo.dir, 'nyitl.config.mjs'), cfg(`{ plugins: [{ module: ${JSON.stringify(plugin)} }] }`));
    const config = await l.load({ configPath: explicit });
    const store = createStore(l.repo.dir);
    for (const file of [l.userPath, explicit, plugin]) {
      const snapshot = await takeSnapshot({ repo: l.repo.dir, store, config, spec: 'SPEC-007', iteration: 1 });
      await writeFile(file, `// changed by the builder\n${cfg('{}')}`);
      const result = await checkTamper({ repo: l.repo.dir, store, config, snapshot });
      assert.equal(result.breaker, true, `a change to ${file} trips the breaker`);
      assert.ok(result.reasons.some((r) => r.includes(file)), `the reason names ${file}: ${result.reasons}`);
    }
  } finally {
    await l.cleanup();
  }
});

test('REQ-007-12 sources lists every loaded configuration file in load order', async () => {
  const l = await layers({ user: '{}', repo: '{}', local: '{}' });
  try {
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
  } finally {
    await l.cleanup();
  }
});

test('REQ-007-13 a bare plugin binary name is a PATH command, never a protected path', async () => {
  const l = await layers({ repo: `{ plugins: [{ binary: 'nyitl-engine' }, { binary: 'bin/engine' }] }`, files: { 'bin/engine': '#!/bin/sh\n' } });
  try {
    const config = await l.load();
    const deny = globalDeny({ config, goalPath: 'specs/GOAL.json', spec: SPEC });
    for (const list of [config.protectedPaths, config.tamper.watch, deny]) {
      assert.ok(!list.includes('nyitl-engine'), `a bare name is not protected: ${list}`);
      assert.ok(list.includes('bin/engine'), `a name with a slash is a repository path: ${list}`);
    }
  } finally {
    await l.cleanup();
  }
});
