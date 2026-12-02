// SPEC-011 locked acceptance tests: plugin commands, run guards, first-party
// plugins, frontmatter extensions and the reserved intake folder. Commands
// and guards come from the kit plugin below, committed at tools/kit.mjs and
// driven by its options; it appends what it sees to events.ndjson in a
// directory outside the repository. The CLI runs in-process through `main`,
// or as a child process where a signal or the environment matters. The core
// is imported as a namespace, so a missing export fails one test, not the
// whole file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath, mkdir, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeProject, makeRepo } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import * as core from '../../../packages/core/src/index.mjs';
import { main, USAGE } from '../../../packages/cli/src/main.mjs';

const { createPluginRegistry, loadPlugins, loadConfig, ConfigError, CommandRefusal, parseSpec, loadSpecIndex } = /** @type {any} */ (core);
const { runGoal, resumeGoal, takeSnapshot, checkTamper, globalDeny, createStore, newState, newSpecState } = /** @type {any} */ (core);

const BIN = fileURLToPath(new URL('../../../packages/cli/bin/nyitl.mjs', import.meta.url));
const PACKAGES = fileURLToPath(new URL('../../../packages/', import.meta.url));
const OK = 'test "$(cat src/value.txt 2>/dev/null)" = ok';
const RESERVED = ['init', 'run', 'pause', 'resume', 'status', 'verify', 'watch', 'ui', 'report', 'help'];
const RUN_OPTIONS = { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null };
/** A spec as globalDeny reads it. */
const SPEC = /** @type {any} */ ({ parsed: { frontmatter: { context_files: [] } } });

// The kit plugin. Options: out (events directory), commands, guards, and the
// extensions used to check what other contexts receive (adapter, gate, hook,
// compressor, decision, stall).
const KIT = `// The kit plugin of SPEC-011's locked tests, driven by its options.
import { appendFileSync, writeFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

// Plain objects and arrays all the way down are frozen (functions are left alone).
function deepFrozen(v, seen = new Set()) {
  if (v === null || typeof v !== 'object' || seen.has(v)) return true;
  seen.add(v);
  if (!Object.isFrozen(v)) return false;
  if (v instanceof Map || v instanceof Set) return true;
  return Object.values(v).every((x) => deepFrozen(x, seen));
}

// What a context offers that could mutate git: a human facet, a lock handle or any git helper beyond the read-only three.
function mutators(ctx) {
  const found = [];
  if (ctx && typeof ctx === 'object') {
    for (const k of ['human', 'commitPaths', 'withRunLock', 'handle']) if (k in ctx) found.push(k);
    if (ctx.git) for (const k of Object.keys(ctx.git)) if (!['lsFiles', 'status', 'authorIdent'].includes(k)) found.push('git.' + k);
  }
  return found;
}

const ACTS = {
  async echo(ctx, c) {
    ctx.io.stdout.write(ctx.argv.join(' ') + '\\n');
    return c.code === undefined ? 0 : c.code;
  },
  async ctx(ctx, c, log) {
    const index = await ctx.loadSpecIndex();
    let pluginAdapter;
    try { pluginAdapter = typeof ctx.getAdapter('kit-adapter', {}).run; } catch (e) { pluginAdapter = 'threw ' + e.message; }
    let unknown = null;
    try { ctx.getAdapter('ghost', {}); } catch (e) { unknown = e.name; }
    log('ctx', {
      keys: Object.keys(ctx),
      frozen: Object.isFrozen(ctx),
      configDeepFrozen: deepFrozen(ctx.config),
      runtimeFrozen: Object.isFrozen(ctx.runtime),
      runtimeHasDispose: 'dispose' in ctx.runtime,
      runtimeCommands: Object.keys(ctx.runtime.commands).sort(),
      runtimeKeys: Object.keys(ctx.runtime).sort(),
      runtimeAdapter: ctx.runtime.adapters ? typeof ctx.runtime.adapters['kit-adapter'] : null,
      repoRoot: ctx.repoRoot,
      specsDir: ctx.specsDir,
      argv: ctx.argv,
      options: ctx.options,
      ioKeys: Object.keys(ctx.io).sort(),
      isTTY: ctx.io.isTTY,
      signal: ctx.signal instanceof AbortSignal && !ctx.signal.aborted,
      commandAdapter: typeof ctx.getAdapter('command', { argv: ['true'] }).run,
      pluginAdapter,
      unknown,
      index: index instanceof Map ? [...index.keys()].sort() : null,
      gitKeys: Object.keys(ctx.git).sort(),
      humanKeys: Object.keys(ctx.human).sort(),
    });
    return 0;
  },
  async git(ctx, c, log) {
    log('git', {
      all: await ctx.git.lsFiles(),
      some: await ctx.git.lsFiles(c.paths),
      status: await ctx.git.status(),
      statusSome: await ctx.git.status(c.paths),
      ident: await ctx.git.authorIdent(),
    });
    return 0;
  },
  async tty(ctx, c, log) {
    try {
      ctx.human.requireTty();
    } catch (e) {
      log('tty', { name: e.name, isRefusal: c.refusal ? e instanceof (await import(c.refusal)).CommandRefusal : null });
      throw e;
    }
    ctx.io.stdout.write('a human is here\\n');
    return 0;
  },
  async lock(ctx, c, log) {
    try {
      return await ctx.human.withRunLock(async (handle) => {
        const file = join(ctx.repoRoot, '.nyitl', 'run.lock');
        const held = existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).pid === process.pid;
        log('locked', { held, handleKeys: Object.keys(handle) });
        if (c.throws) throw new Error('trouble inside the lock');
        return 7;
      });
    } catch (e) {
      log('lock-error', { name: e.name, message: e.message });
      throw e;
    }
  },
  async commit(ctx, c, log) {
    return ctx.human.withRunLock(async (handle) => {
      for (const [path, text] of Object.entries(c.write || {})) {
        mkdirSync(dirname(join(ctx.repoRoot, path)), { recursive: true });
        writeFileSync(join(ctx.repoRoot, path), text);
      }
      try {
        log('committed', { sha: await handle.commitPaths({ paths: c.paths, message: c.message }) });
        return 0;
      } catch (e) {
        log('refused', { message: e.message });
        return 2;
      }
    });
  },
  async wait(ctx, c) {
    writeFileSync(c.ready, 'ready');
    await new Promise((resolve) => (ctx.signal.aborted ? resolve() : ctx.signal.addEventListener('abort', resolve, { once: true })));
    return 130;
  },
  async throws() {
    throw new Error('the command broke');
  },
  async refuse(ctx, c) {
    const { CommandRefusal } = await import(c.refusal);
    throw new CommandRefusal('refused for a reason');
  },
  async returns(ctx, c) {
    return c.value;
  },
};

async function guard(ctx, g, log) {
  log('guard', {
    name: g.name,
    keys: Object.keys(ctx),
    frozen: Object.isFrozen(ctx),
    configDeepFrozen: deepFrozen(ctx.config),
    specs: ctx.specs.map((s) => s.id),
    extensions: ctx.specs.map((s) => s.parsed.frontmatter.extensions),
    index: ctx.index instanceof Map ? [...ctx.index.keys()].sort() : null,
    goal: ctx.goal.id,
    repoRoot: ctx.repoRoot,
    specsDir: ctx.specsDir,
    mutators: mutators(ctx),
    gitKeys: ctx.git ? Object.keys(ctx.git).sort() : null,
    gitIdent: ctx.git && ctx.git.authorIdent ? await ctx.git.authorIdent() : null,
    gitFiles: ctx.git && ctx.git.lsFiles ? (await ctx.git.lsFiles()).map((f) => f.path).includes('tools/kit.mjs') : null,
    locked: existsSync(join(ctx.repoRoot, '.nyitl', 'run.lock')),
    head: readFileSync(join(ctx.repoRoot, '.git', 'HEAD'), 'utf8').trim(),
  });
  if (g.blockIf && !existsSync(g.blockIf)) return { ok: true };
  if (g.act === 'throw') throw new Error('guard ' + g.name + ' broke');
  if (g.act === 'malformed') return { ok: 'no' };
  if (g.act === 'block') return { ok: false, reasons: g.reasons };
  return { ok: true };
}

export default {
  name: 'kit',
  setup(registry, o) {
    const log = (event, data) => appendFileSync(join(o.out, 'events.ndjson'), JSON.stringify({ event, ...data }) + '\\n');
    // commands: [{ name, act, summary?, ... }]
    for (const c of o.commands || []) {
      registry.registerCommand(c.name, { summary: c.summary === undefined ? 'the ' + c.name + ' command' : c.summary, run: (ctx) => ACTS[c.act](ctx, c, log) });
    }
    // guards: [{ name, act?: 'ok'|'block'|'throw'|'malformed', reasons?, blockIf? }]
    for (const g of o.guards || []) registry.registerRunGuard({ name: g.name, check: (ctx) => guard(ctx, g, log) });
    if (o.adapter) {
      registry.registerAdapter(o.adapter, () => ({
        async run() {
          return { exitCode: 0, timedOut: false, stdoutTail: '', stderrTail: '', usage: { inputTokens: 0, outputTokens: 0, cacheTokens: 0, costUsd: 0 }, resultText: '' };
        },
      }));
    }
    // The other contexts a run hands out, recorded to check none can mutate git.
    if (o.gate) {
      registry.registerGate({
        name: o.gate,
        async run(ctx) {
          log('seen', { where: 'gate', mutators: mutators(ctx) });
          if (ctx.decision) await ctx.decision.evaluate({ state: {}, questions: [{ id: 'q', type: 'noul', instructions: 'Fine?' }] });
          return { status: 'fail', details: 'the gate fails on purpose', output: 'gate output' };
        },
      });
    }
    if (o.hook) registry.registerHook('afterGates', (ctx) => log('seen', { where: 'hook', mutators: mutators(ctx) }));
    if (o.compressor) {
      registry.registerCompressor({
        name: o.compressor,
        async compressLog(input) {
          log('seen', { where: 'compressor', mutators: mutators(input) });
          return { output: input.rawOutput };
        },
      });
    }
    if (o.decision) {
      registry.registerDecisionProvider(o.decision, {
        name: o.decision,
        async evaluate(input) {
          log('seen', { where: 'decision', mutators: mutators(input) });
          return { answers: {}, usage: null, latencyMs: 0 };
        },
      });
    }
    if (o.stall) {
      registry.registerStallDetector({
        name: o.stall,
        async assess(input) {
          log('seen', { where: 'stall', mutators: mutators(input) });
          return { stalled: false, reason: 'fine' };
        },
      });
    }
    return () => log('teardown', {});
  },
};
`;

/** @param {string} prefix */
const tempDir = async (prefix) => realpath(await mkdtemp(join(tmpdir(), prefix)));

/**
 * @param {string} out
 * @returns {Promise<any[]>}
 */
async function eventsIn(out) {
  const file = join(out, 'events.ndjson');
  if (!existsSync(file)) return [];
  return (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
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
 * Runs `nyitl <argv>` in-process.
 * @param {string} cwd
 * @param {string[]} argv
 * @param {{isTTY?: boolean}} [o]
 */
async function nyitl(cwd, argv, o = {}) {
  const s = scriptedIo(cwd, o);
  const code = await main(argv, s.io);
  return { code, stdout: s.out.text, stderr: s.err.text };
}

/** @param {import('../../helpers/repo.mjs').TestRepo} p */
async function gitState(p) {
  return {
    head: await p.git('rev-parse', 'HEAD'),
    branches: await p.git('branch', '--list'),
    status: await p.git('status', '--porcelain', '--untracked-files=all'),
  };
}

/**
 * @param {import('../../helpers/repo.mjs').TestRepo} p
 * @param {string} name
 * @param {string} body
 */
async function hook(p, name, body) {
  const file = join(p.dir, '.git', 'hooks', name);
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
}

/**
 * A spec text with extra top-level frontmatter lines.
 * @param {string} text
 * @param {string[]} lines
 */
const withFrontmatter = (text, lines) => text.replace('\nkind: task\n', `\nkind: task\n${lines.join('\n')}\n`);

/**
 * @typedef {object} Kit
 * @property {import('../../helpers/repo.mjs').TestProject} p
 * @property {string} out
 * @property {() => Promise<any[]>} events
 * @property {(argv: string[], o?: {isTTY?: boolean, cwd?: string}) => Promise<{code: number, stdout: string, stderr: string}>} cli
 */

/**
 * A throwaway project with the kit plugin committed at tools/kit.mjs and,
 * unless `kit` is null, declared with `out` plus the given options.
 * @param {{kit?: object|null, specs?: string[], scenario?: object, config?: object, goal?: object, files?: Record<string, string>}} o
 * @param {(k: Kit) => Promise<void>} fn
 */
async function withKit(o, fn) {
  const out = await tempDir('nyitl-events-');
  /** @type {import('../../helpers/repo.mjs').TestProject|undefined} */
  let p;
  try {
    p = await makeProject({
      specs: o.specs ?? [specText({ allow: ['src/**'], verifyTest: OK, commit: { type: 'feat', scope: 'core' } })],
      scenario: o.scenario ?? { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] },
      config: { plugins: o.kit === null ? [] : [{ module: './tools/kit.mjs', options: { out, ...(o.kit ?? {}) } }], ...(o.config ?? {}) },
      goal: /** @type {any} */ (o.goal),
      files: { 'tools/kit.mjs': KIT, ...(o.files ?? {}) },
    });
    const project = p;
    await fn({
      p: project,
      out,
      events: () => eventsIn(out),
      cli: (argv, opts = {}) => nyitl(opts.cwd ?? project.dir, argv, opts),
    });
  } finally {
    await p?.cleanup();
    await rm(out, { recursive: true, force: true });
  }
}

/**
 * Loads plugins with a throwaway repository's configuration.
 * @param {object[]} plugins
 * @param {(load: (extra?: object) => Promise<any>, repo: import('../../helpers/repo.mjs').TestRepo) => Promise<void>} fn
 * @param {Record<string, string>} [files]
 */
async function withRepo(plugins, fn, files = {}) {
  const repo = await makeRepo({ files: { 'nyitl.config.mjs': 'export default {};\n', ...files } });
  try {
    const base = await loadConfig(repo.dir);
    await fn((extra = {}) => loadPlugins({ ...base, plugins }, { repoRoot: repo.dir, ...extra }), repo);
  } finally {
    await repo.cleanup();
  }
}

/**
 * An inline plugin running `setup`.
 * @param {string} name
 * @param {(registry: any) => void} setup
 */
const inline = (name, setup) => ({ name, setup });
const command = (/** @type {string} */ summary = 'does things') => ({ summary, run: async () => 0 });
const runGuard = (/** @type {string} */ name) => ({ name, check: async () => ({ ok: true }) });

/**
 * @param {Promise<unknown>} promise
 * @param {RegExp[]} patterns every one must match the ConfigError message
 */
async function configError(promise, patterns = []) {
  await assert.rejects(promise, (/** @type {any} */ e) => {
    assert.ok(e instanceof ConfigError, `a ConfigError, got ${e?.name}: ${e?.message}`);
    for (const re of patterns) assert.match(e.message, re);
    return true;
  });
}

test('REQ-011-01 the registry takes commands and run guards, and the runtime exposes them with their plugin and options', async () => {
  const registry = createPluginRegistry();
  const hello = command('says hello');
  const freeze = runGuard('freeze');
  registry.registerCommand('hello', hello);
  registry.registerRunGuard(freeze);
  const snap = registry.snapshot();
  assert.equal(snap.commands.hello.summary, 'says hello');
  assert.equal(snap.commands.hello.run, hello.run);
  assert.deepEqual(snap.runGuards.map((/** @type {any} */ g) => [g.name, g.check]), [['freeze', freeze.check]]);
  registry.registerCommand('later', command());
  registry.registerRunGuard(runGuard('later'));
  assert.equal(snap.commands.later, undefined, 'a snapshot is not changed by later registrations');
  assert.equal(snap.runGuards.length, 1);

  await withRepo([
    inline('first', (r) => r.registerCommand('hello', hello)),
    { module: './tools/second.mjs', options: { level: 2 } },
  ], async (load) => {
    const runtime = await load();
    try {
      assert.deepEqual(Object.keys(runtime.commands).sort(), ['bye', 'hello']);
      const h = runtime.commands.hello;
      assert.deepEqual([h.name, h.summary, h.run, h.plugin, h.options], ['hello', 'says hello', hello.run, 'first', {}]);
      const b = runtime.commands.bye;
      assert.deepEqual([b.name, b.summary, b.plugin, b.options], ['bye', 'says bye', 'second', { level: 2 }]);
      assert.deepEqual(runtime.runGuards.map((/** @type {any} */ g) => [g.name, g.plugin, typeof g.check]), [['watch-out', 'second', 'function']]);
    } finally {
      await runtime.dispose();
    }
  }, {
    'tools/second.mjs': "export default { name: 'second', setup(r) { r.registerCommand('bye', { summary: 'says bye', run: async () => 0 }); r.registerRunGuard({ name: 'watch-out', check: async () => ({ ok: true }) }); } };\n",
  });
});

test('REQ-011-02 a reserved or malformed command name is a ConfigError naming it, while persona is allowed', async () => {
  const bad = [...RESERVED, 'Hello', '1x', 'a b', '-x', 'x_y', '', '__proto__'];
  for (const name of bad) {
    assert.throws(() => createPluginRegistry().registerCommand(name, command()), ConfigError, `registry: ${JSON.stringify(name)}`);
  }
  for (const name of bad.filter((n) => n !== '')) {
    await withRepo([inline('p', (r) => r.registerCommand(name, command()))], async (load) => {
      await configError(load(), [new RegExp(name.replace(/[-_]/g, '\\$&'))]);
    });
  }
  const registry = createPluginRegistry();
  registry.registerCommand('persona', command());
  assert.ok(registry.snapshot().commands.persona);
});

test('REQ-011-03 a command or run guard name registered twice is a ConfigError naming the plugin, the capability and the name', async () => {
  const registry = createPluginRegistry();
  registry.registerCommand('hello', command());
  registry.registerRunGuard(runGuard('freeze'));
  assert.throws(() => registry.registerCommand('hello', command()), ConfigError);
  assert.throws(() => registry.registerRunGuard(runGuard('freeze')), ConfigError);
  await withRepo([
    inline('alpha', (r) => r.registerCommand('hello', command())),
    inline('beta', (r) => r.registerCommand('hello', command())),
  ], async (load) => configError(load(), [/beta/, /command/i, /hello/]));
  await withRepo([inline('alpha', (r) => {
    r.registerCommand('hello', command());
    r.registerCommand('hello', command());
  })], async (load) => configError(load(), [/alpha/, /command/i, /hello/]));
  await withRepo([
    inline('alpha', (r) => r.registerRunGuard(runGuard('freeze'))),
    inline('beta', (r) => r.registerRunGuard(runGuard('freeze'))),
  ], async (load) => configError(load(), [/beta/, /guard/i, /freeze/]));
  await withRepo([inline('alpha', (r) => {
    r.registerRunGuard(runGuard('freeze'));
    r.registerRunGuard(runGuard('freeze'));
  })], async (load) => configError(load(), [/alpha/, /guard/i, /freeze/]));
});

test('REQ-011-04 a command without a summary or run, or a run guard without a name or check, is a ConfigError', async () => {
  const bad = [
    (/** @type {any} */ r) => r.registerCommand('hello', { run: async () => 0 }),
    (/** @type {any} */ r) => r.registerCommand('hello', { summary: '   ', run: async () => 0 }),
    (/** @type {any} */ r) => r.registerCommand('hello', { summary: null, run: async () => 0 }),
    (/** @type {any} */ r) => r.registerCommand('hello', { summary: 42, run: async () => 0 }),
    (/** @type {any} */ r) => r.registerCommand('hello', { summary: 'says hello' }),
    (/** @type {any} */ r) => r.registerCommand('hello', { summary: 'says hello', run: 'nope' }),
    (/** @type {any} */ r) => r.registerCommand('hello', null),
    (/** @type {any} */ r) => r.registerRunGuard({ check: async () => ({ ok: true }) }),
    (/** @type {any} */ r) => r.registerRunGuard({ name: ' ', check: async () => ({ ok: true }) }),
    (/** @type {any} */ r) => r.registerRunGuard({ name: 7, check: async () => ({ ok: true }) }),
    (/** @type {any} */ r) => r.registerRunGuard({ name: 'freeze' }),
    (/** @type {any} */ r) => r.registerRunGuard({ name: 'freeze', check: true }),
    (/** @type {any} */ r) => r.registerRunGuard(null),
  ];
  for (const [i, setup] of bad.entries()) {
    assert.throws(() => setup(createPluginRegistry()), ConfigError, `registry case ${i}`);
    await withRepo([inline('p', setup)], async (load) => {
      await assert.rejects(load(), ConfigError, `load case ${i}`);
    });
  }
});

test('REQ-011-05 the CLI dispatches a plugin command, honouring --config and disposing of the plugins whatever the outcome', async () => {
  await withKit({ kit: null, files: { 'sub/.keep': '' } }, async (k) => {
    // The command exists only in the --config file, outside the repository.
    const ext = join(k.out, 'extra.config.mjs');
    const kit = { module: './tools/kit.mjs', options: { out: k.out, commands: [{ name: 'hello', act: 'echo', code: 3 }, { name: 'boom', act: 'throws' }] } };
    await writeFile(ext, `export default ${JSON.stringify({ plugins: [kit] })};\n`);
    const spaced = await k.cli(['hello', 'a', '--config', ext, 'b']);
    assert.equal(spaced.code, 3, spaced.stderr);
    assert.equal(spaced.stdout, 'a b\n');
    const joined = await k.cli(['hello', `--config=${ext}`, 'c']);
    assert.equal(joined.code, 3, joined.stderr);
    assert.equal(joined.stdout, 'c\n');
    const after = await k.cli(['hello', '--config', ext, 'd', '--', '--config', 'later.mjs']);
    assert.equal(after.code, 3, after.stderr);
    assert.equal(after.stdout, 'd -- --config later.mjs\n', 'the -- and what follows reach the command unchanged');
    // A relative --config resolves against the current directory, as run does.
    await k.p.write('conf/extra.mjs', `export default ${JSON.stringify({ plugins: [kit] })};\n`);
    await k.p.git('add', 'conf/extra.mjs');
    await k.p.git('commit', '-qm', 'test: add a configuration file');
    const relative = await k.cli(['hello', '--config', '../conf/extra.mjs', 'e'], { cwd: join(k.p.dir, 'sub') });
    assert.equal(relative.code, 3, relative.stderr);
    assert.equal(relative.stdout, 'e\n');
    const before = (await k.events()).filter((e) => e.event === 'teardown').length;
    assert.equal(before, 4, 'one load and one dispose per command');
    const failed = await k.cli(['boom', '--config', ext]);
    assert.equal(failed.code, 1);
    assert.equal((await k.events()).filter((e) => e.event === 'teardown').length, before + 1, 'disposed after a failure too');
    // A --config without a path exits 1.
    for (const argv of [['hello', '--config'], ['hello', '--config=']]) {
      const r = await k.cli(argv);
      assert.equal(r.code, 1, argv.join(' '));
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /--config/, argv.join(' '));
    }
    // A configuration or a plugin that fails to load: exit 1 with its message.
    await writeFile(ext, `export default ${JSON.stringify({ plugins: [kit, { module: './tools/missing.mjs' }] })};\n`);
    const missing = await k.cli(['hello', '--config', ext]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /missing\.mjs/);
    await writeFile(ext, 'export default { nope: true };\n');
    const broken = await k.cli(['hello', '--config', ext]);
    assert.equal(broken.code, 1);
    assert.match(broken.stderr, /nope/);
  });
});

test('REQ-011-05 plugin commands read the user configuration unless NYITL_NO_USER_CONFIG=1', async () => {
  const home = await tempDir('nyitl-home-');
  try {
    await withKit({ kit: null }, async (k) => {
      const kit = { module: './tools/kit.mjs', options: { out: k.out, commands: [{ name: 'hello', act: 'echo' }] } };
      await mkdir(join(home, '.config', 'nyitl'), { recursive: true });
      await writeFile(join(home, '.config', 'nyitl', 'config.mjs'), `export default ${JSON.stringify({ plugins: [kit] })};\n`);
      /** @type {NodeJS.ProcessEnv} */
      const env = { ...process.env, HOME: home };
      delete env.NYITL_NO_USER_CONFIG;
      delete env.XDG_CONFIG_HOME;
      const withUser = spawnSync(process.execPath, [BIN, 'hello', 'from', 'home'], { cwd: k.p.dir, env, encoding: 'utf8', timeout: 60000 });
      assert.equal(withUser.status, 0, withUser.stderr);
      assert.equal(withUser.stdout, 'from home\n');
      const without = spawnSync(process.execPath, [BIN, 'hello'], { cwd: k.p.dir, env: { ...env, NYITL_NO_USER_CONFIG: '1' }, encoding: 'utf8', timeout: 60000 });
      assert.equal(without.status, 1);
      assert.equal(without.stdout, '');
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('REQ-011-06 an unknown command prints the usage and every plugin command with its summary, disposes of the plugins and exits 1', async () => {
  await withKit({ kit: { commands: [{ name: 'hello', act: 'echo', summary: 'says hello' }, { name: 'tidy-up', act: 'echo', summary: 'tidies up' }] } }, async (k) => {
    let teardowns = 0;
    // Names that a plain-object lookup would find on Object.prototype are unknown too.
    for (const name of ['frobnicate', 'constructor', 'toString', '__proto__']) {
      const r = await k.cli([name]);
      assert.equal(r.code, 1, name);
      assert.equal(r.stdout, '', name);
      assert.ok(r.stderr.includes(USAGE.split('\n')[0]), `${name}: ${r.stderr}`);
      assert.match(r.stderr, /^.*\bhello\b.*says hello.*$/m, name);
      assert.match(r.stderr, /^.*\btidy-up\b.*tidies up.*$/m, name);
      teardowns += 1;
      assert.equal((await k.events()).filter((e) => e.event === 'teardown').length, teardowns, `${name}: the plugins are disposed`);
    }
  });
  const outside = await tempDir('nyitl-plain-');
  try {
    const r = await nyitl(outside, ['frobnicate']);
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes(USAGE.split('\n')[0]), r.stderr);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test('REQ-011-07 nyitl persona goes to a plugin that registers it, and to the SPEC-006 stub otherwise', async () => {
  await withKit({ kit: {} }, async (k) => {
    const r = await k.cli(['persona', 'list']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /SPEC-006/);
    assert.equal((await k.events()).filter((e) => e.event === 'teardown').length, 1, 'the stub path disposes of the plugins');
  });
  await withKit({ kit: { commands: [{ name: 'persona', act: 'echo' }] } }, async (k) => {
    const r = await k.cli(['persona', 'list']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'list\n');
  });
});

test('REQ-011-08 a command gets a frozen context with paths, argv, options, frozen config, io, adapters, the spec index, the runtime, git and human', async () => {
  await withKit({ kit: { flavour: 'mild', adapter: 'kit-adapter', commands: [{ name: 'inspect', act: 'ctx' }] }, files: { 'src/.keep': '' } }, async (k) => {
    // Started from a subdirectory: the paths still name the repository.
    const r = await k.cli(['inspect', 'x', 'y'], { cwd: join(k.p.dir, 'src') });
    assert.equal(r.code, 0, r.stderr);
    const ctx = (await k.events()).find((e) => e.event === 'ctx');
    for (const key of ['repoRoot', 'specsDir', 'argv', 'options', 'config', 'io', 'signal', 'getAdapter', 'loadSpecIndex', 'runtime', 'git', 'human']) {
      assert.ok(ctx.keys.includes(key), `${key} in ${ctx.keys}`);
    }
    assert.equal(ctx.frozen, true);
    assert.equal(ctx.configDeepFrozen, true);
    assert.equal(ctx.runtimeFrozen, true);
    assert.equal(ctx.runtimeHasDispose, false);
    assert.deepEqual(ctx.runtimeCommands, ['inspect']);
    for (const key of ['adapters', 'commands', 'compressors', 'decision', 'gates', 'hooks', 'runGuards', 'stallDetectors', 'warnings']) {
      assert.ok(ctx.runtimeKeys.includes(key), `runtime.${key} in ${ctx.runtimeKeys}`);
    }
    assert.equal(ctx.runtimeAdapter, 'function');
    assert.equal(ctx.repoRoot, k.p.dir);
    assert.equal(ctx.specsDir, join(k.p.dir, 'specs'));
    assert.deepEqual(ctx.argv, ['x', 'y']);
    assert.deepEqual(ctx.options, { out: k.out, flavour: 'mild', adapter: 'kit-adapter', commands: [{ name: 'inspect', act: 'ctx' }] });
    assert.deepEqual(ctx.ioKeys, ['isTTY', 'stderr', 'stdin', 'stdout']);
    assert.equal(ctx.isTTY, false);
    assert.equal(ctx.signal, true);
    assert.equal(ctx.commandAdapter, 'function');
    assert.equal(ctx.pluginAdapter, 'function');
    assert.equal(ctx.unknown, 'ConfigError');
    assert.deepEqual(ctx.index, ['SPEC-001']);
    assert.deepEqual(ctx.gitKeys, ['authorIdent', 'lsFiles', 'status']);
    assert.ok(ctx.humanKeys.includes('requireTty') && ctx.humanKeys.includes('withRunLock'), String(ctx.humanKeys));
    assert.ok(!ctx.humanKeys.includes('commitPaths'), 'commitPaths lives on the lock handle only');
  });
  // A configured specs folder: specsDir and the index follow it.
  const out = await tempDir('nyitl-events-');
  const repo = await makeRepo({
    files: {
      'nyitl.config.mjs': `export default ${JSON.stringify({ paths: { specs: 'reqs' }, plugins: [{ module: './tools/kit.mjs', options: { out, commands: [{ name: 'inspect', act: 'ctx' }] } }] })};\n`,
      'tools/kit.mjs': KIT,
      'reqs/SPEC-007.md': specText({ id: 'SPEC-007' }),
    },
  });
  try {
    const r = await nyitl(repo.dir, ['inspect']);
    assert.equal(r.code, 0, r.stderr);
    const ctx = (await eventsIn(out)).find((e) => e.event === 'ctx');
    assert.equal(ctx.specsDir, join(repo.dir, 'reqs'));
    assert.deepEqual(ctx.index, ['SPEC-007']);
  } finally {
    await repo.cleanup();
    await rm(out, { recursive: true, force: true });
  }
});

test('REQ-011-08 a command signal aborts on SIGINT', async () => {
  await withKit({ kit: null }, async (k) => {
    const ready = join(k.out, 'ready');
    const kit = { module: './tools/kit.mjs', options: { out: k.out, commands: [{ name: 'wait', act: 'wait', ready }] } };
    await k.p.write('nyitl.config.mjs', (await k.p.read('nyitl.config.mjs')).replace('"plugins": []', `"plugins": ${JSON.stringify([kit])}`));
    await k.p.git('commit', '-qam', 'test: declare the kit');
    const child = spawn(process.execPath, [BIN, 'wait'], { cwd: k.p.dir, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    /** @type {Promise<{code: number|null, signal: string|null}>} */
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    const alive = () => child.exitCode === null && child.signalCode === null;
    try {
      for (let i = 0; i < 400 && !existsSync(ready) && alive(); i++) await sleep(25);
      assert.ok(existsSync(ready), `the command started: ${stderr}`);
      child.kill('SIGINT');
      const outcome = await Promise.race([exited, sleep(15000, 'still running', { ref: false })]);
      assert.deepEqual(outcome, { code: 130, signal: null }, stderr);
      assert.ok((await k.events()).some((e) => e.event === 'teardown'), 'disposed after the interrupt');
    } finally {
      if (alive()) {
        child.kill('SIGKILL');
        await exited;
      }
    }
  });
});

test('REQ-011-09 the git helpers list files with modes, the status with renames and quotepath off, and the author identity', async () => {
  await withKit({
    kit: { commands: [{ name: 'look', act: 'git', paths: ['a.txt'] }] },
    files: { 'a.txt': 'a\n', 'b.txt': 'b\n', 'run.sh': '#!/bin/sh\n', 'dir/my file.txt': 'spaced\n' },
  }, async (k) => {
    await chmod(join(k.p.dir, 'run.sh'), 0o755);
    await k.p.git('add', 'run.sh');
    await k.p.git('commit', '-qm', 'chore: make run.sh executable');
    await k.p.git('mv', 'b.txt', 'c.txt');
    await k.p.write('a.txt', 'changed\n');
    await k.p.write('new file.txt', 'n\n');
    await k.p.write('é.txt', 'e\n');
    await k.p.write('nested/u.txt', 'u\n');
    const r = await k.cli(['look']);
    assert.equal(r.code, 0, r.stderr);
    const g = (await k.events()).find((e) => e.event === 'git');
    const modes = new Map(g.all.map((/** @type {any} */ f) => [f.path, f.mode]));
    assert.equal(modes.get('run.sh'), '100755');
    assert.equal(modes.get('a.txt'), '100644');
    assert.equal(modes.get('dir/my file.txt'), '100644', 'a tracked path with a space');
    assert.ok(modes.has('c.txt') && !modes.has('b.txt'), 'the index after the rename');
    assert.deepEqual(g.some, [{ path: 'a.txt', mode: '100644' }]);
    assert.deepEqual(g.status.map((/** @type {any} */ e) => `${e.path}\t${e.code}`).sort(), [
      'a.txt\t M', 'c.txt\tR ', 'nested/u.txt\t??', 'new file.txt\t??', 'é.txt\t??',
    ], 'a rename reports its new path only; -uall lists untracked files one by one; quotepath off');
    assert.deepEqual(g.statusSome, [{ code: ' M', path: 'a.txt' }]);
    assert.equal(g.ident, 'Test User <test@example.com>');
  });
  // The identity comes from git, environment included; with none at all it is null.
  await withKit({ kit: { commands: [{ name: 'look', act: 'git' }] } }, async (k) => {
    await k.p.git('config', '--unset', 'user.name');
    await k.p.git('config', '--unset', 'user.email');
    await k.p.git('config', 'user.useConfigOnly', 'true');
    process.env.GIT_AUTHOR_NAME = 'Env Author';
    process.env.GIT_AUTHOR_EMAIL = 'env@example.com';
    try {
      const r = await k.cli(['look']);
      assert.equal(r.code, 0, r.stderr);
    } finally {
      delete process.env.GIT_AUTHOR_NAME;
      delete process.env.GIT_AUTHOR_EMAIL;
    }
    const r = await k.cli(['look']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual((await k.events()).filter((e) => e.event === 'git').map((e) => e.ident), ['Env Author <env@example.com>', null]);
  });
});

test('REQ-011-10 human.requireTty refuses without a TTY with a CommandRefusal exported from the core', async () => {
  assert.equal(typeof CommandRefusal, 'function');
  const refusal = new URL('../../../packages/core/src/index.mjs', import.meta.url).href;
  await withKit({ kit: { commands: [{ name: 'ask', act: 'tty', refusal }] } }, async (k) => {
    const refused = await k.cli(['ask']);
    assert.equal(refused.code, 1);
    const seen = (await k.events()).find((e) => e.event === 'tty');
    assert.deepEqual([seen.name, seen.isRefusal], ['CommandRefusal', true]);
    const allowed = await k.cli(['ask'], { isTTY: true });
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.equal(allowed.stdout, 'a human is here\n');
  });
});

test('REQ-011-11 human.withRunLock holds the run lock around fn, resolves with its result and always releases it', async () => {
  await withKit({ kit: { commands: [{ name: 'locked', act: 'lock' }, { name: 'locked-throws', act: 'lock', throws: true }] } }, async (k) => {
    const lockFile = join(k.p.dir, '.nyitl', 'run.lock');
    const r = await k.cli(['locked']);
    assert.equal(r.code, 7, r.stderr);
    const seen = (await k.events()).find((e) => e.event === 'locked');
    assert.equal(seen.held, true);
    assert.ok(seen.handleKeys.includes('commitPaths'), String(seen.handleKeys));
    assert.equal(existsSync(lockFile), false);
    const thrown = await k.cli(['locked-throws']);
    assert.equal(thrown.code, 1);
    assert.match(thrown.stderr, /trouble inside the lock/, 'the error of fn propagates');
    assert.equal(existsSync(lockFile), false, 'released after a throw');
    // A stale lock, left by a dead process, is taken over as run does.
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    await mkdir(join(k.p.dir, '.nyitl'), { recursive: true });
    await writeFile(lockFile, `${JSON.stringify({ pid: dead, startedAt: new Date().toISOString(), token: 'stale' })}\n`);
    const stale = await k.cli(['locked']);
    assert.equal(stale.code, 7, stale.stderr);
    assert.equal(existsSync(lockFile), false);
  });
});

test('REQ-011-12 human.withRunLock rejects with a LockHeldError, without calling fn, while a live process holds the lock', async () => {
  await withKit({ kit: { commands: [{ name: 'locked', act: 'lock' }] } }, async (k) => {
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      const lockFile = join(k.p.dir, '.nyitl', 'run.lock');
      await mkdir(join(k.p.dir, '.nyitl'), { recursive: true });
      const content = `${JSON.stringify({ pid: holder.pid, startedAt: new Date().toISOString(), token: 'live' })}\n`;
      await writeFile(lockFile, content);
      const r = await k.cli(['locked']);
      assert.equal(r.code, 1);
      const events = await k.events();
      assert.equal(events.filter((e) => e.event === 'locked').length, 0, 'fn was not called');
      assert.equal(events.find((e) => e.event === 'lock-error').name, 'LockHeldError');
      assert.equal(await readFile(lockFile, 'utf8'), content, 'the holder keeps its lock');
    } finally {
      const gone = new Promise((resolve) => holder.on('exit', resolve));
      holder.kill('SIGKILL');
      await gone;
    }
  });
});

test('REQ-011-13 commitPaths stages exactly its paths, deletions included, commits with the hooks on, honours commit.sign and returns the SHA', async () => {
  const message = 'docs: add a note\n\nThe body of the note.';
  /** A signing program that always fails, wherever git looks for it. @param {string} dir */
  const failingSigner = async (dir) => {
    const file = join(dir, 'failing-signer');
    await writeFile(file, '#!/bin/sh\nexit 1\n');
    await chmod(file, 0o755);
    return file;
  };
  await withKit({
    kit: { commands: [{ name: 'note', act: 'commit', write: { 'notes/a.md': '# A\n' }, paths: ['notes/a.md', 'old.md'], message }] },
    files: { 'old.md': 'old\n' },
    config: { commit: { sign: false } },
  }, async (k) => {
    const marks = join(k.out, 'hooks.log');
    await hook(k.p, 'pre-commit', `echo pre-commit >> '${marks}'`);
    await hook(k.p, 'commit-msg', `echo commit-msg >> '${marks}'`);
    // A signing setup that would fail: commit.sign false must pass --no-gpg-sign.
    await k.p.git('config', 'commit.gpgsign', 'true');
    await k.p.git('config', 'gpg.program', await failingSigner(k.out));
    await rm(join(k.p.dir, 'old.md'));
    await k.p.write('stray.txt', 'not part of the commit\n');
    const before = await k.p.git('rev-parse', 'HEAD');
    const r = await k.cli(['note']);
    assert.equal(r.code, 0, r.stderr);
    const sha = (await k.events()).find((e) => e.event === 'committed')?.sha;
    assert.equal(sha, await k.p.git('rev-parse', 'HEAD'));
    assert.equal(await k.p.git('rev-parse', 'HEAD~1'), before);
    assert.equal(await k.p.git('show', '--name-status', '--format=', 'HEAD'), 'A\tnotes/a.md\nD\told.md');
    assert.equal((await k.p.git('log', '-1', '--format=%B')).trim(), message);
    assert.equal(await k.p.git('log', '-1', '--format=%G?'), 'N');
    assert.equal(await readFile(marks, 'utf8'), 'pre-commit\ncommit-msg\n');
    assert.equal(await k.p.git('status', '--porcelain', '--untracked-files=all'), '?? stray.txt');
  });
  // true passes -S; auto passes nothing, so git's own commit.gpgsign decides.
  const cases = [
    { sign: true, gpgsign: 'false', commits: false },
    { sign: 'auto', gpgsign: 'false', commits: true },
    { sign: 'auto', gpgsign: 'true', commits: false },
  ];
  for (const c of cases) {
    await withKit({
      kit: { commands: [{ name: 'note', act: 'commit', write: { 'notes/a.md': '# A\n' }, paths: ['notes/a.md'], message }] },
      config: { commit: { sign: c.sign } },
    }, async (k) => {
      await k.p.git('config', 'commit.gpgsign', c.gpgsign);
      await k.p.git('config', 'gpg.program', await failingSigner(k.out));
      const before = await k.p.git('rev-parse', 'HEAD');
      const r = await k.cli(['note']);
      const label = `sign ${c.sign}, commit.gpgsign ${c.gpgsign}`;
      if (c.commits) {
        assert.equal(r.code, 0, `${label}: ${r.stderr}`);
        assert.equal(await k.p.git('log', '-1', '--format=%G?'), 'N', label);
      } else {
        assert.equal(r.code, 2, `${label}: ${r.stderr}`);
        assert.ok((await k.events()).some((e) => e.event === 'refused'), label);
        assert.equal(await k.p.git('rev-parse', 'HEAD'), before, label);
        assert.equal(await k.p.git('diff', '--cached', '--name-only'), '', label);
      }
    });
  }
});

test('REQ-011-14 commitPaths refuses, naming it, when a path outside its paths is staged, and stages nothing', async () => {
  await withKit({ kit: { commands: [{ name: 'note', act: 'commit', write: { 'notes/a.md': '# A\n' }, paths: ['notes/a.md'], message: 'docs: add a note' }] } }, async (k) => {
    await k.p.write('other.txt', 'staged by the human\n');
    await k.p.git('add', 'other.txt');
    const before = await k.p.git('rev-parse', 'HEAD');
    const r = await k.cli(['note']);
    assert.equal(r.code, 2, r.stderr);
    assert.match((await k.events()).find((e) => e.event === 'refused').message, /other\.txt/);
    assert.equal(await k.p.git('rev-parse', 'HEAD'), before);
    assert.equal(await k.p.git('diff', '--cached', '--name-only'), 'other.txt');
    assert.equal(existsSync(join(k.p.dir, '.nyitl', 'run.lock')), false);
  });
});

test('REQ-011-15 a failed commitPaths commit unstages its paths and rejects with the hook output', async () => {
  await withKit({ kit: { commands: [{ name: 'note', act: 'commit', write: { 'notes/a.md': '# A\n' }, paths: ['notes/a.md'], message: 'docs: add a note' }] } }, async (k) => {
    await hook(k.p, 'pre-commit', 'echo "the linter found trouble"; echo "the hook says no" >&2; exit 1');
    const before = await k.p.git('rev-parse', 'HEAD');
    const r = await k.cli(['note']);
    assert.equal(r.code, 2, r.stderr);
    const refusal = (await k.events()).find((e) => e.event === 'refused').message;
    assert.match(refusal, /the hook says no/);
    assert.match(refusal, /the linter found trouble/, 'the hook stdout too');
    assert.equal(await k.p.git('rev-parse', 'HEAD'), before);
    assert.equal(await k.p.git('diff', '--cached', '--name-only'), '');
    assert.equal(await k.p.read('notes/a.md'), '# A\n', 'the work stays in the tree');
  });
});

test('REQ-011-16 gates, hooks, run guards, compressors, decision providers and stall detectors get nothing that mutates git', async () => {
  await withKit({
    kit: { gate: 'probe-gate', hook: true, compressor: 'squeeze', decision: 'oracle', stall: 'calm', guards: [{ name: 'look' }] },
    config: { decision: { provider: 'oracle' } },
    specs: [specText({ allow: ['src/**'], verifyTest: OK, commit: { type: 'feat', scope: 'core' }, budget: { max_iterations: 2 } })],
  }, async (k) => {
    const r = await runGoal({ cwd: k.p.dir, log: () => {} });
    assert.equal(r.exitCode, 2, r.message);
    const events = await k.events();
    const seen = events.filter((e) => e.event === 'seen');
    assert.deepEqual([...new Set(seen.map((e) => e.where))].sort(), ['compressor', 'decision', 'gate', 'hook', 'stall']);
    for (const e of seen) assert.deepEqual(e.mutators, [], e.where);
    const guard = events.find((e) => e.event === 'guard');
    assert.deepEqual(guard.mutators, [], 'run guard');
  });
});

test('REQ-011-17 run calls every guard under the lock, before the branch, with the runnable ready specs; a block changes nothing', async () => {
  const specs = [
    withFrontmatter(specText({ id: 'SPEC-001', allow: ['src/**'], verifyTest: OK }), ['ticket: JIRA-1']),
    specText({ id: 'SPEC-002', allow: ['src/**'], verifyTest: OK, dependsOn: ['SPEC-001'] }),
    specText({ id: 'SPEC-003', allow: ['src/**'], verifyTest: OK, dependsOn: ['SPEC-004'] }),
    specText({ id: 'SPEC-004', status: 'draft', allow: ['src/**'], verifyTest: OK, objective: 'TODO' }),
  ];
  await withKit({ specs, kit: { guards: [{ name: 'freeze', act: 'block', reasons: ['release freeze'] }] } }, async (k) => {
    const before = await gitState(k.p);
    const r = await runGoal({ cwd: k.p.dir, log: () => {} });
    assert.equal(r.exitCode, 1, r.message);
    assert.match(r.message, /release freeze/);
    const g = (await k.events()).find((e) => e.event === 'guard');
    for (const key of ['repoRoot', 'specsDir', 'goal', 'index', 'specs', 'config', 'git']) assert.ok(g.keys.includes(key), `${key} in ${g.keys}`);
    assert.equal(g.frozen, true);
    assert.equal(g.configDeepFrozen, true);
    assert.deepEqual(g.specs, ['SPEC-001', 'SPEC-002']);
    assert.deepEqual(g.extensions, [{ ticket: 'JIRA-1' }, {}]);
    assert.deepEqual(g.index, ['SPEC-001', 'SPEC-002', 'SPEC-003', 'SPEC-004']);
    assert.equal(g.goal, 'GOAL-test');
    assert.deepEqual(g.gitKeys, ['authorIdent', 'lsFiles', 'status']);
    assert.equal(g.gitIdent, 'Test User <test@example.com>');
    assert.equal(g.gitFiles, true, 'git.lsFiles works in a guard');
    assert.equal(g.repoRoot, k.p.dir);
    assert.equal(g.specsDir, join(k.p.dir, 'specs'));
    assert.equal(g.locked, true, 'under the lock');
    assert.equal(g.head, 'ref: refs/heads/main', 'before the branch');
    assert.deepEqual(await gitState(k.p), before);
    assert.equal(existsSync(join(k.p.dir, '.nyitl', 'state.json')), false);
    assert.equal(existsSync(join(k.p.dir, '.nyitl', 'run.lock')), false);
    // --spec narrows the set.
    await runGoal({ cwd: k.p.dir, log: () => {}, targetSpec: 'SPEC-001' });
    assert.deepEqual((await k.events()).filter((e) => e.event === 'guard').at(-1).specs, ['SPEC-001']);
  });
});

test('REQ-011-17 resume calls the guards too, and a block keeps the stored status', async () => {
  await withKit({ kit: null, scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }]] } }, async (k) => {
    const flag = join(k.out, 'block');
    const kit = { module: './tools/kit.mjs', options: { out: k.out, guards: [{ name: 'freeze', act: 'block', reasons: ['release freeze'], blockIf: flag }] } };
    await k.p.write('nyitl.config.mjs', (await k.p.read('nyitl.config.mjs')).replace('"plugins": []', `"plugins": ${JSON.stringify([kit])}`));
    await k.p.git('commit', '-qam', 'test: declare the kit');
    const first = await runGoal({ cwd: k.p.dir, log: () => {}, maxIterations: 1 });
    assert.equal(first.exitCode, 2, first.message);
    await writeFile(flag, 'block\n');
    const before = await gitState(k.p);
    const second = await resumeGoal({ cwd: k.p.dir, log: () => {}, maxIterations: 2 });
    assert.equal(second.exitCode, 1, second.message);
    assert.match(second.message, /release freeze/);
    const state = await createStore(k.p.dir).readState();
    assert.equal(state.status, 'breaker');
    assert.equal(state.specs['SPEC-001'].iterations, 1, 'no iteration');
    assert.deepEqual(await gitState(k.p), before);
    assert.equal(existsSync(join(k.p.dir, '.nyitl', 'run.lock')), false);
    const events = await k.events();
    const g = events.filter((e) => e.event === 'guard').at(-1);
    assert.deepEqual([g.locked, g.head, g.specs], [true, 'ref: refs/heads/nyitl/GOAL-test', ['SPEC-001']]);
    assert.equal(events.filter((e) => e.event === 'teardown').length, 2, 'the blocked resume disposed of the plugins');
  });
});

test('REQ-011-18 a dry run calls every guard without the lock and reports a block', async () => {
  await withKit({ kit: { guards: [{ name: 'look' }, { name: 'freeze', act: 'block', reasons: ['release freeze'] }] } }, async (k) => {
    const before = await gitState(k.p);
    const r = await runGoal({ cwd: k.p.dir, log: () => {}, dryRun: true });
    assert.equal(r.exitCode, 1, r.message);
    assert.match(r.message, /release freeze/);
    const guards = (await k.events()).filter((e) => e.event === 'guard');
    assert.deepEqual(guards.map((g) => [g.name, g.locked, g.specs]), [['look', false, ['SPEC-001']], ['freeze', false, ['SPEC-001']]]);
    assert.equal((await k.events()).filter((e) => e.event === 'teardown').length, 1);
    assert.equal(existsSync(join(k.p.dir, '.nyitl')), false);
    assert.deepEqual(await gitState(k.p), before);
  });
  // Guards that pass: the dry run succeeds.
  await withKit({ kit: { guards: [{ name: 'look' }] } }, async (k) => {
    const r = await runGoal({ cwd: k.p.dir, log: () => {}, dryRun: true });
    assert.equal(r.exitCode, 0, r.message);
    const events = await k.events();
    assert.deepEqual(events.filter((e) => e.event === 'guard').map((g) => [g.name, g.locked]), [['look', false]]);
    assert.equal(events.filter((e) => e.event === 'teardown').length, 1);
    assert.equal(existsSync(join(k.p.dir, '.nyitl')), false);
  });
});

test('REQ-011-19 every guard runs, each reason is printed with its guard, and a throw or a malformed answer blocks too', async () => {
  await withKit({
    kit: {
      guards: [
        { name: 'freeze', act: 'block', reasons: ['release freeze', 'ask the owner'] },
        { name: 'broken', act: 'throw' },
        { name: 'garbled', act: 'malformed' },
        { name: 'calm' },
      ],
    },
  }, async (k) => {
    const before = await gitState(k.p);
    const r = await k.cli(['run']);
    assert.equal(r.code, 1, r.stderr);
    const lines = r.stderr.split('\n');
    const releaseLine = lines.findIndex((l) => /\bfreeze\b.*release freeze/.test(l));
    const ownerLine = lines.findIndex((l) => /\bfreeze\b.*ask the owner/.test(l));
    assert.ok(releaseLine >= 0 && ownerLine >= 0 && releaseLine !== ownerLine, `one line per reason: ${r.stderr}`);
    assert.match(r.stderr, /^.*\bbroken\b.*guard broken broke.*$/m);
    assert.match(r.stderr, /^.*\bgarbled\b.*$/m);
    const events = await k.events();
    assert.deepEqual(events.filter((e) => e.event === 'guard').map((e) => e.name), ['freeze', 'broken', 'garbled', 'calm']);
    assert.equal(events.filter((e) => e.event === 'teardown').length, 1, 'disposed');
    assert.deepEqual(await gitState(k.p), before);
    assert.equal(existsSync(join(k.p.dir, '.nyitl', 'state.json')), false);
    assert.equal(existsSync(join(k.p.dir, '.nyitl', 'run.lock')), false);
  });
  // A malformed answer alone blocks: guards fail closed.
  for (const g of [{ name: 'garbled', act: 'malformed' }, { name: 'silent', act: 'block', reasons: [] }, { name: 'blank', act: 'block', reasons: ['  '] }]) {
    await withKit({ kit: { guards: [g] } }, async (k) => {
      const r = await runGoal({ cwd: k.p.dir, log: () => {}, dryRun: true });
      assert.equal(r.exitCode, 1, `${g.name}: ${r.message}`);
      assert.match(r.message, new RegExp(`\\b${g.name}\\b`));
    });
  }
});

test('REQ-011-20 nyitl:<name> resolves to plugin-<name>/src/index.mjs beside the core, or under firstPartyDir, never through node_modules', async () => {
  const firstParty = await tempDir('nyitl-first-party-');
  try {
    await mkdir(join(firstParty, 'plugin-demo', 'src'), { recursive: true });
    await writeFile(join(firstParty, 'plugin-demo', 'src', 'index.mjs'), "export default { name: 'demo', setup(r, o) { r.registerCommand('demo', { summary: 'a first-party command ' + JSON.stringify(o), run: async () => 0 }); } };\n");
    await withRepo(['nyitl:demo'], async (load) => {
      const runtime = await load({ firstPartyDir: firstParty });
      assert.equal(runtime.commands.demo.plugin, 'demo');
      await runtime.dispose();
    });
    await withRepo([{ module: 'nyitl:demo', options: { x: 1 } }], async (load) => {
      const runtime = await load({ firstPartyDir: firstParty });
      assert.deepEqual(runtime.commands.demo.options, { x: 1 });
      await runtime.dispose();
    });
    // Missing: a ConfigError naming the path it looked for, beside the core or under firstPartyDir.
    await withRepo(['nyitl:zz-absent'], async (load) => {
      await configError(load(), [new RegExp(join(PACKAGES, 'plugin-zz-absent', 'src', 'index.mjs').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))]);
      await configError(load({ firstPartyDir: firstParty }), [new RegExp(join(firstParty, 'plugin-zz-absent', 'src', 'index.mjs').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))]);
    });
    // A package in the repository's node_modules is never used.
    await withRepo(['nyitl:sneaky'], async (load) => {
      await configError(load({ firstPartyDir: firstParty }));
    }, {
      'node_modules/@nyitl/plugin-sneaky/package.json': '{"name": "@nyitl/plugin-sneaky", "type": "module", "main": "src/index.mjs"}\n',
      'node_modules/@nyitl/plugin-sneaky/src/index.mjs': "export default { name: 'sneaky', setup() {} };\n",
      'node_modules/plugin-sneaky/src/index.mjs': "export default { name: 'sneaky', setup() {} };\n",
    });
    // Declared in the configuration file: loadConfig never fails on a missing one; loadPlugins warns or raises.
    for (const entry of [{ module: 'nyitl:zz-absent', optional: true }, 'nyitl:zz-absent']) {
      const repo = await makeRepo({ files: { 'nyitl.config.mjs': `export default ${JSON.stringify({ plugins: [entry] })};\n` } });
      try {
        const config = await loadConfig(repo.dir, { firstPartyDir: firstParty });
        const loading = loadPlugins(config, { repoRoot: repo.dir, firstPartyDir: firstParty });
        if (typeof entry === 'string') {
          await configError(loading, [/zz-absent/]);
        } else {
          const runtime = await loading;
          assert.ok(runtime.warnings.some((/** @type {string} */ w) => w.includes('zz-absent')), String(runtime.warnings));
          await runtime.dispose();
        }
      } finally {
        await repo.cleanup();
      }
    }
  } finally {
    await rm(firstParty, { recursive: true, force: true });
  }
});

test('REQ-011-21 a malformed nyitl: name or any other bare specifier is a ConfigError', async () => {
  for (const spec of ['nyitl:Demo', 'nyitl:', 'nyitl:a/b', 'nyitl:../x', 'nyitl:-x', 'lodash', '@scope/pkg', 'node:fs']) {
    await withRepo([spec], async (load) => configError(load()));
  }
});

test('REQ-011-22 every file under a first-party plugin src/ is fingerprinted, outside the repository and inside it', async () => {
  const outside = await tempDir('nyitl-first-party-');
  try {
    await mkdir(join(outside, 'plugin-demo', 'src', 'lib'), { recursive: true });
    await writeFile(join(outside, 'plugin-demo', 'src', 'index.mjs'), "export default { name: 'demo', setup() {} };\n");
    await writeFile(join(outside, 'plugin-demo', 'src', 'lib', 'helper.mjs'), 'export const x = 1;\n');
    const repo = await makeRepo({ files: { 'nyitl.config.mjs': "export default { plugins: ['nyitl:demo'] };\n" } });
    try {
      const store = createStore(repo.dir);
      const config = await loadConfig(repo.dir, { firstPartyDir: outside });
      const snapshot = await takeSnapshot({ repo: repo.dir, store, config, spec: 'SPEC-001', iteration: 1 });
      const keys = Object.values(snapshot.fingerprints).flatMap((m) => (typeof m === 'object' && m !== null ? Object.keys(m) : []));
      for (const f of ['index.mjs', join('lib', 'helper.mjs')]) assert.ok(keys.includes(join(outside, 'plugin-demo', 'src', f)), `${f} in ${keys}`);
      await writeFile(join(outside, 'plugin-demo', 'src', 'lib', 'helper.mjs'), 'export const x = 2;\n');
      assert.equal((await checkTamper({ repo: repo.dir, store, config, snapshot })).breaker, true);
    } finally {
      await repo.cleanup();
    }
    // Inside the repository: through tamper.watch and the global deny.
    const inside = await makeRepo({
      files: {
        'nyitl.config.mjs': "export default { plugins: [{ module: 'nyitl:demo', options: {} }] };\n",
        'vendor/plugin-demo/src/index.mjs': "export default { name: 'demo', setup() {} };\n",
        'vendor/plugin-demo/src/lib/helper.mjs': 'export const x = 1;\n',
      },
    });
    try {
      const store = createStore(inside.dir);
      const config = await loadConfig(inside.dir, { firstPartyDir: join(inside.dir, 'vendor') });
      for (const f of ['vendor/plugin-demo/src/index.mjs', 'vendor/plugin-demo/src/lib/helper.mjs']) {
        assert.ok(config.protectedPaths.includes(f), `${f} in protectedPaths ${config.protectedPaths}`);
        assert.ok(config.tamper.watch.includes(f), `${f} in tamper.watch ${config.tamper.watch}`);
        assert.ok(globalDeny({ config, goalPath: 'specs/GOAL.json', spec: SPEC }).includes(f), `${f} in the global deny`);
      }
      const snapshot = await takeSnapshot({ repo: inside.dir, store, config, spec: 'SPEC-001', iteration: 1 });
      await inside.write('vendor/plugin-demo/src/lib/helper.mjs', 'export const x = 2;\n');
      assert.equal((await checkTamper({ repo: inside.dir, store, config, snapshot })).breaker, true);
    } finally {
      await inside.cleanup();
    }
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test('REQ-011-23 unknown top-level frontmatter keys are kept verbatim in frontmatter.extensions', () => {
  const plain = specText({ id: 'SPEC-001' });
  assert.deepEqual(parseSpec(plain, { path: 'specs/SPEC-001.md' }).frontmatter.extensions, {});
  const extended = withFrontmatter(plain, [
    'ticket: JIRA-1',
    'intake:',
    '  bundle: kitchen-2026',
    `  hash: "sha256:${'a'.repeat(64)}"`,
    'strategy: { lenses: [], bestOf: false }',
  ]);
  const fm = parseSpec(extended, { path: 'specs/SPEC-001.md' }).frontmatter;
  assert.deepEqual(fm.extensions, {
    ticket: 'JIRA-1',
    intake: { bundle: 'kitchen-2026', hash: `sha256:${'a'.repeat(64)}` },
    strategy: { lenses: [], bestOf: false },
  });
  assert.equal(fm.id, 'SPEC-001');
  assert.equal(fm.ticket, undefined, 'extensions do not leak into the known keys');
});

test('REQ-011-24 the spec index skips specs/intake/ as it skips personas/ and skills/', async () => {
  const repo = await makeRepo({
    files: {
      'specs/SPEC-001.md': specText({ id: 'SPEC-001' }),
      'specs/intake/kitchen/brief.md': '# A client brief\n\nNot a spec at all.\n',
      'specs/intake/SPEC-099.md': specText({ id: 'SPEC-099' }),
      'specs/intake/kitchen/SPEC-098.md': specText({ id: 'SPEC-098' }),
      'specs/personas/maria.md': '# Maria\n',
      'specs/skills/plan.md': '# A skill\n',
    },
  });
  try {
    const index = await loadSpecIndex(repo.dir, 'specs');
    assert.deepEqual([...index.keys()], ['SPEC-001']);
  } finally {
    await repo.cleanup();
  }
});

test('REQ-011-25 a command that throws or returns anything but an integer from 0 to 255 exits 1; a CommandRefusal prints only its message', async () => {
  const refusal = new URL('../../../packages/core/src/index.mjs', import.meta.url).href;
  const commands = [
    { name: 'boom', act: 'throws' },
    { name: 'own-refusal', act: 'refuse', refusal },
    { name: 'undef', act: 'returns' },
    ...[['zero', 0], ['max', 255], ['over', 256], ['negative', -1], ['fraction', 3.5], ['text', 'three'], ['nothing', null]].map(([name, value]) => ({ name, act: 'returns', value })),
    { name: 'ask', act: 'tty' },
  ];
  await withKit({ kit: { commands } }, async (k) => {
    const boom = await k.cli(['boom']);
    assert.equal(boom.code, 1);
    assert.match(boom.stderr, /the command broke/);
    for (const [name, code] of /** @type {[string, number][]} */ ([['zero', 0], ['max', 255], ['over', 1], ['negative', 1], ['fraction', 1], ['text', 1], ['nothing', 1], ['undef', 1]])) {
      const r = await k.cli([name]);
      assert.equal(r.code, code, `${name}: ${r.stderr}`);
      if (code === 1) assert.notEqual(r.stderr.trim(), '', `${name} explains itself`);
    }
    for (const name of ['ask', 'own-refusal']) {
      const refused = await k.cli([name]);
      assert.equal(refused.code, 1, name);
      assert.notEqual(refused.stderr.trim(), '', `${name} says why`);
      assert.equal(refused.stderr.trim().split('\n').length, 1, `${name}, one line: ${refused.stderr}`);
      assert.doesNotMatch(refused.stderr, /^\s+at /m, `${name}: no stack trace`);
    }
    assert.match((await k.cli(['own-refusal'])).stderr, /refused for a reason/);
  });
});

test('REQ-011-26 resume after a crash never imports a plugin file the crashed iteration changed', async () => {
  await withKit({ kit: { guards: [{ name: 'look' }] } }, async (k) => {
    const marker = join(k.out, 'imported');
    const store = createStore(k.p.dir);
    const original = await k.p.read('tools/kit.mjs');
    // A run that died in iteration 2: the lock of a dead process, a running state and its snapshot.
    await mkdir(join(k.p.dir, '.nyitl'), { recursive: true });
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    await writeFile(join(k.p.dir, '.nyitl', 'run.lock'), `${JSON.stringify({ pid: dead, startedAt: new Date().toISOString(), token: 'crashed' })}\n`);
    const state = newState({ goalId: 'GOAL-test', branch: 'main', runOptions: RUN_OPTIONS });
    state.status = 'running';
    state.currentSpec = 'SPEC-001';
    state.specs['SPEC-001'] = { ...newSpecState(), iterations: 1, baseSha: await k.p.git('rev-parse', 'HEAD') };
    state.totals.iterations = 1;
    await store.writeState(state);
    const config = await loadConfig(k.p.dir);
    await store.writeActiveIteration(await takeSnapshot({ repo: k.p.dir, store, config, spec: 'SPEC-001', iteration: 2 }));
    // The builder rewrote the plugin before the crash.
    await k.p.write('tools/kit.mjs', `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'imported');\nexport default { name: 'kit', setup() {} };\n`);
    /** @type {string[]} */
    const logs = [];
    const r = await resumeGoal({ cwd: k.p.dir, log: (/** @type {string} */ line) => logs.push(line) });
    assert.equal(existsSync(marker), false, `the builder's plugin never ran (exit ${r.exitCode}: ${r.message})`);
    if (r.exitCode === 2) {
      const after = await createStore(k.p.dir).readState();
      assert.deepEqual([after.status, after.breakerReason], ['breaker', 'tamper'], r.message);
    } else {
      assert.equal(await k.p.read('tools/kit.mjs'), original, `restored: ${r.exitCode} ${r.message}`);
      assert.ok(logs.some((l) => l.includes('tools/kit.mjs')), `the restore is logged: ${logs.join('\n')}`);
    }
  });
});

test("the owner's objective: a plugin command runs with its exit code, is listed with its summary, and a run guard blocks nyitl run", async () => {
  await withKit({
    kit: {
      commands: [{ name: 'hello', act: 'echo', code: 3, summary: 'prints its arguments' }],
      guards: [{ name: 'freeze', act: 'block', reasons: ['release freeze'] }],
    },
  }, async (k) => {
    const hello = await k.cli(['hello', 'world']);
    assert.equal(hello.code, 3, hello.stderr);
    assert.equal(hello.stdout, 'world\n');
    const listed = await k.cli(['frobnicate']);
    assert.equal(listed.code, 1);
    assert.match(listed.stderr, /^.*\bhello\b.*prints its arguments.*$/m);
    const run = await k.cli(['run']);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /release freeze/);
    assert.equal(await k.p.git('branch', '--list', 'nyitl/*'), '');
  });
});
