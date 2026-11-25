import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadConfig, resolveSpecBudget, resolveGoalBudget, resolveVerifyCommands, globalDeny, ConfigError,
} from '../../../packages/core/src/config.mjs';
import { parseSpec } from '../../../packages/core/src/spec-parser.mjs';
import { specText } from '../../helpers/spec-text.mjs';

/** @param {(dir: string) => Promise<void>} fn */
async function inTempDir(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-config-')));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** @param {Parameters<typeof specText>[0]} [o] */
const indexed = (o) => {
  const text = specText(o);
  return { id: 'SPEC-001', path: 'specs/SPEC-001.md', text, parsed: parseSpec(text) };
};

test('loads defaults without a config file', async () => {
  await inTempDir(async (dir) => {
    const c = await loadConfig(dir);
    assert.deepEqual(c.builder, { adapter: 'claude', options: {} });
    assert.equal(c.auditor, null);
    assert.deepEqual(c.paths, { specs: 'specs', constitution: 'specs/constitution.md' });
    assert.deepEqual(c.context, { files: [] });
    assert.deepEqual(c.verify, { timeout_ms: 600000 });
    assert.deepEqual(c.budget, {});
    assert.deepEqual(c.goalBudget, {});
    assert.deepEqual(c.commit, { sign: 'auto', trailers: {} });
    assert.deepEqual(c.tamper, { watch: [] });
    assert.deepEqual(c.hooks, {});
    assert.deepEqual(c.gates, []);
  });
});

test('merges nyitl.config.mjs and reloads after a change', async () => {
  await inTempDir(async (dir) => {
    const file = join(dir, 'nyitl.config.mjs');
    await writeFile(file, `export default { builder: { adapter: 'codex' }, auditor: { adapter: 'agy', model: 'gemini-4-neon-xhigh' }, context: { files: ['AGENTS.md'] }, verify: { test: 'npm test' } };\n`);
    const a = await loadConfig(dir);
    assert.deepEqual(a.builder, { adapter: 'codex', options: {} });
    assert.deepEqual(a.auditor, { adapter: 'agy', model: 'gemini-4-neon-xhigh', timeout_ms: 600000, options: { model: 'gemini-4-neon-xhigh' } });
    assert.deepEqual(a.context.files, ['AGENTS.md']);
    assert.deepEqual(a.verify, { test: 'npm test', timeout_ms: 600000 });
    await writeFile(file, `export default { builder: { adapter: 'command', options: { argv: ['node', 'b.mjs'] } } };\n`);
    const b = await loadConfig(dir);
    assert.deepEqual(b.builder, { adapter: 'command', options: { argv: ['node', 'b.mjs'] } });
    await writeFile(file, `export default { builder: { adapter: 'agy', options: { model: 'm' } } };\n`);
    const c = await loadConfig(dir);
    assert.equal(c.builder.adapter, 'agy');
  });
});

test('strips trailing slashes from paths.specs', async () => {
  await inTempDir(async (dir) => {
    await writeFile(join(dir, 'nyitl.config.mjs'), `export default { paths: { specs: 'specs/' } };\n`);
    const config = await loadConfig(dir);
    assert.deepEqual(config.paths, { specs: 'specs', constitution: 'specs/constitution.md' });
    assert.ok(globalDeny({ config, goalPath: 'specs/GOAL.json', spec: indexed() }).includes('specs/**'));
  });
});

test('names invalid config fields', async () => {
  const cases = [
    [`{ builder: { adapter: 3 } }`, 'builder.adapter'],
    [`{ auditor: { adapter: 'agy', timeout_ms: -1 } }`, 'auditor.timeout_ms'],
    [`{ paths: { specs: '../elsewhere' } }`, 'paths.specs'],
    [`{ verify: { timeout_ms: 'soon' } }`, 'verify.timeout_ms'],
    [`{ budget: { max_usd: 0 } }`, 'budget.max_usd'],
    [`{ commit: { sign: 'yes' } }`, 'commit.sign'],
    [`{ tamper: { watch: ['a/{b,c}'] } }`, 'tamper.watch'],
    [`{ hooks: { onSpecBuilt: 'nope' } }`, 'hooks.onSpecBuilt'],
    [`{ gates: [{ name: 'x' }] }`, 'gates[0].run'],
  ];
  for (const [src, field] of cases) {
    await inTempDir(async (dir) => {
      await writeFile(join(dir, 'nyitl.config.mjs'), `export default ${src};\n`);
      await assert.rejects(loadConfig(dir), (/** @type {any} */ e) => e instanceof ConfigError && e.field === field, field);
    });
  }
});

test('per-spec budget precedence is cli > spec > config > built-in', () => {
  const spec = indexed({ budget: { max_iterations: 5 } });
  const bare = indexed();
  const config = /** @type {any} */ ({ budget: { max_iterations: 7 } });
  const none = /** @type {any} */ ({ budget: {} });
  assert.equal(resolveSpecBudget({ cli: { maxIterations: 2 }, spec, config }).max_iterations, 2);
  assert.equal(resolveSpecBudget({ cli: {}, spec, config }).max_iterations, 5);
  assert.equal(resolveSpecBudget({ cli: { maxIterations: null }, spec: bare, config }).max_iterations, 7);
  assert.deepEqual(resolveSpecBudget({ cli: {}, spec: bare, config: none }), {
    max_iterations: 8, max_tokens: 500000, max_usd: 10, stall_limit: 3, iteration_timeout_ms: 1200000,
  });
});

test('goal budget precedence is cli > GOAL.json > config > unlimited', () => {
  const config = /** @type {any} */ ({ goalBudget: { max_usd: 30, max_tokens: 9 } });
  const goal = { id: 'G', specs: [], budget: { max_usd: 20 } };
  assert.deepEqual(resolveGoalBudget({ cli: { maxUsd: 5 }, goal, config }), { max_tokens: 9, max_usd: 5 });
  assert.deepEqual(resolveGoalBudget({ cli: {}, goal, config }), { max_tokens: 9, max_usd: 20 });
  assert.deepEqual(resolveGoalBudget({ cli: {}, goal: { id: 'G', specs: [] }, config }), { max_tokens: 9, max_usd: 30 });
  assert.deepEqual(
    resolveGoalBudget({ cli: { maxUsd: null }, goal: { id: 'G', specs: [] }, config: /** @type {any} */ ({ goalBudget: {} }) }),
    { max_tokens: null, max_usd: null },
  );
});

test('expands {base} in verify commands, spec overriding config per key', () => {
  const config = /** @type {any} */ ({ verify: { test: 'npm test -- --base={base}', typecheck: 'tsc --since {base}', timeout_ms: 1 } });
  const spec = indexed({ verifyTest: 'node --test x --base={base} {base}' });
  const r = resolveVerifyCommands({ spec, config, baseSha: 'abc123' });
  assert.equal(r.test, 'node --test x --base=abc123 abc123');
  assert.equal(r.typecheck, 'tsc --since abc123');
  assert.deepEqual(r.list, ['tsc --since abc123', 'node --test x --base=abc123 abc123']);
  const noTest = resolveVerifyCommands({ spec: indexed({ verifyTest: null }), config: /** @type {any} */ ({ verify: { timeout_ms: 1 } }), baseSha: 'x' });
  assert.deepEqual(noTest, { list: [] });
});

test('global deny covers governance, context and harness files', async () => {
  await inTempDir(async (dir) => {
    await writeFile(join(dir, 'nyitl.config.mjs'), `export default { context: { files: ['AGENTS.md'] } };\n`);
    const config = await loadConfig(dir);
    const deny = globalDeny({ config, goalPath: 'specs/GOAL.json', spec: indexed({ contextFiles: ['packages/address/AGENTS.md'] }) });
    for (const p of ['specs/constitution.md', 'specs/**', 'specs/GOAL.json', 'nyitl.config.mjs', 'AGENTS.md', 'packages/address/AGENTS.md', '.nyitl/**', '.git/**']) {
      assert.ok(deny.includes(p), p);
    }
    await writeFile(join(dir, 'nyitl.config.mjs'), `export default { paths: { specs: 'nyitl-specs' } };\n`);
    const custom = await loadConfig(dir);
    const deny2 = globalDeny({ config: custom, goalPath: 'nyitl-specs/GOAL.json', spec: indexed() });
    assert.ok(deny2.includes('nyitl-specs/**'));
    assert.ok(deny2.includes('nyitl-specs/constitution.md'));
  });
});

/**
 * @param {string} src the default-exported object literal, or a whole module when it starts with `export`/`throw`
 * @param {string} field
 */
async function rejectsField(src, field) {
  await inTempDir(async (dir) => {
    const body = /^(export|throw|const)/.test(src) ? src : `export default ${src};`;
    await writeFile(join(dir, 'nyitl.config.mjs'), `${body}\n`);
    await assert.rejects(loadConfig(dir), (/** @type {any} */ e) => e instanceof ConfigError && e.field === field, `${field}: ${src}`);
  });
}

/** @param {string} src */
async function load(src) {
  /** @type {any} */
  let out;
  await inTempDir(async (dir) => {
    await writeFile(join(dir, 'nyitl.config.mjs'), `export default ${src};\n`);
    out = await loadConfig(dir);
  });
  return out;
}

test('paths must be concrete, canonical repo paths', async () => {
  for (const bad of ["'specs/*'", "' specs '", "'specs//sub'", "'./specs'", "'.'", "'/'", "'a\\\\b'", "'specs/[x]'"]) {
    await rejectsField(`{ paths: { specs: ${bad} } }`, 'paths.specs');
  }
  await rejectsField(`{ paths: { constitution: 'rules/*.md' } }`, 'paths.constitution');
  const c = await load(`{ paths: { specs: 'docs/specs///', constitution: 'docs/rules.md' } }`);
  assert.deepEqual(c.paths, { specs: 'docs/specs', constitution: 'docs/rules.md' });
});

test('a config file must default-export an object', async () => {
  await rejectsField(`export const goalBudget = { max_usd: 5 };`, 'config');
  await rejectsField(`export default null;`, 'config');
  await rejectsField(`throw 'boom';`, 'config');
  await rejectsField(`const x = ;`, 'config');
});

test('unknown keys are rejected with their dotted name', async () => {
  await rejectsField(`{ goal_budget: { max_usd: 5 } }`, 'goal_budget');
  await rejectsField(`{ builder: { adapter: 'claude', model: 'x' } }`, 'builder.model');
  await rejectsField(`{ auditor: { adapter: 'agy', modle: 'x' } }`, 'auditor.modle');
  await rejectsField(`{ paths: { spec: 'x' } }`, 'paths.spec');
  await rejectsField(`{ context: { file: ['AGENTS.md'] } }`, 'context.file');
  await rejectsField(`{ verify: { tests: 'x' } }`, 'verify.tests');
  await rejectsField(`{ commit: { signed: true } }`, 'commit.signed');
  await rejectsField(`{ tamper: { watched: [] } }`, 'tamper.watched');
  await rejectsField(`{ budget: { toString: 1 } }`, 'budget.toString');
  await rejectsField(`{ hooks: { onDone() {} } }`, 'hooks.onDone');
  await rejectsField(`{ goalBudget: { max_minutes: 1 } }`, 'goalBudget.max_minutes');
});

test('counts and timeouts must be positive integers', async () => {
  await rejectsField(`{ budget: { max_iterations: 0.5 } }`, 'budget.max_iterations');
  await rejectsField(`{ budget: { stall_limit: 1.5 } }`, 'budget.stall_limit');
  await rejectsField(`{ budget: { max_tokens: 1.5 } }`, 'budget.max_tokens');
  await rejectsField(`{ verify: { timeout_ms: 10.5 } }`, 'verify.timeout_ms');
  await rejectsField(`{ auditor: { adapter: 'agy', timeout_ms: 1.5 } }`, 'auditor.timeout_ms');
  await rejectsField(`{ goalBudget: { max_tokens: 2.5 } }`, 'goalBudget.max_tokens');
  const c = await load(`{ budget: { max_usd: 2.5 }, goalBudget: { max_usd: 0.5, max_tokens: null } }`);
  assert.equal(c.budget.max_usd, 2.5);
  assert.deepEqual(c.goalBudget, { max_usd: 0.5, max_tokens: null });
});

test('strings, nulls, sparse arrays and trailers are checked', async () => {
  await rejectsField(`{ builder: { adapter: '   ' } }`, 'builder.adapter');
  await rejectsField(`{ builder: { adapter: null } }`, 'builder.adapter');
  await rejectsField(`{ auditor: { adapter: 'agy', model: '  ' } }`, 'auditor.model');
  await rejectsField(`{ auditor: { adapter: 'agy', timeout_ms: null } }`, 'auditor.timeout_ms');
  await rejectsField(`{ gates: [, { name: 'g', run() { return {}; } }] }`, 'gates[0]');
  await rejectsField(`{ gates: [{ name: ' ', run() { return {}; } }] }`, 'gates[0].name');
  await rejectsField(`{ gates: {} }`, 'gates');
  await rejectsField(`{ context: { files: [, 'AGENTS.md'] } }`, 'context.files');
  await rejectsField(`{ commit: { trailers: { 'Bad Name': 'x' } } }`, 'commit.trailers.Bad Name');
  await rejectsField(`{ commit: { trailers: { Ok: 'a\\nForged: b' } } }`, 'commit.trailers.Ok');
  await rejectsField(`{ commit: { trailers: { Ok: 1 } } }`, 'commit.trailers.Ok');
  await rejectsField(`{ verify: { test: ' ' } }`, 'verify.test');
});

test('valid sections resolve as written', async () => {
  const c = await load(`{
    auditor: { adapter: 'agy', model: 'm2', timeout_ms: 5000, options: { model: 'm1', extra: 1 } },
    commit: { sign: true, trailers: { 'Changelog-IT': 'entry' } },
    hooks: { onSpecBuilt() {} },
    gates: [{ name: 'lint', run() { return {}; } }],
  }`);
  assert.deepEqual(c.auditor, { adapter: 'agy', model: 'm2', timeout_ms: 5000, options: { model: 'm2', extra: 1 } });
  assert.deepEqual(c.commit, { sign: true, trailers: { 'Changelog-IT': 'entry' } });
  assert.equal(typeof c.hooks.onSpecBuilt, 'function');
  assert.deepEqual(c.gates.map((/** @type {any} */ g) => g.name), ['lint']);
  const noModel = await load(`{ auditor: { adapter: 'command', options: { argv: ['x'] } }, commit: { sign: false } }`);
  assert.deepEqual(noModel.auditor, { adapter: 'command', timeout_ms: 600000, options: { argv: ['x'] } });
  assert.equal(noModel.commit.sign, false);
  assert.equal((await load(`{ auditor: null }`)).auditor, null);
});

test('the same-millisecond reload still imports the new file', async () => {
  const { stat, utimes } = await import('node:fs/promises');
  await inTempDir(async (dir) => {
    const file = join(dir, 'nyitl.config.mjs');
    await writeFile(file, `export default { builder: { adapter: 'one' } };\n`);
    const { atime, mtime } = await stat(file);
    assert.equal((await loadConfig(dir)).builder.adapter, 'one');
    await writeFile(file, `export default { builder: { adapter: 'two' } };\n`);
    await utimes(file, atime, mtime);
    assert.equal((await loadConfig(dir)).builder.adapter, 'two');
  });
});

test('budget layers merge per key and ignore nulls', () => {
  const spec = indexed({ budget: { max_iterations: 5 } });
  /** @type {Pick<import('../../../packages/core/src/types.mjs').ResolvedConfig, 'budget'>} */
  const config = { budget: { max_usd: 3, stall_limit: 2 } };
  assert.deepEqual(resolveSpecBudget({ cli: {}, spec, config }), {
    max_iterations: 5, max_tokens: 500000, max_usd: 3, stall_limit: 2, iteration_timeout_ms: 1200000,
  });
  /** @type {Pick<import('../../../packages/core/src/types.mjs').ResolvedConfig, 'goalBudget'>} */
  const gconfig = { goalBudget: { max_tokens: 9, max_usd: 30 } };
  assert.deepEqual(resolveGoalBudget({ cli: {}, goal: { id: 'G', specs: [], budget: { max_tokens: 4, max_usd: null } }, config: gconfig }), { max_tokens: 4, max_usd: 30 });
  for (const bad of [0, -1, 1.5, Number.NaN, Infinity]) {
    assert.throws(() => resolveSpecBudget({ cli: { maxIterations: bad }, spec, config }), (/** @type {any} */ e) => e instanceof ConfigError && e.field === 'cli.maxIterations', String(bad));
  }
  for (const bad of [0, -1, Number.NaN, Infinity]) {
    assert.throws(() => resolveGoalBudget({ cli: { maxUsd: bad }, goal: { id: 'G', specs: [] }, config: gconfig }), (/** @type {any} */ e) => e instanceof ConfigError && e.field === 'cli.maxUsd', String(bad));
  }
  assert.equal(resolveGoalBudget({ cli: { maxUsd: 0.5 }, goal: { id: 'G', specs: [] }, config: gconfig }).max_usd, 0.5);
});

test('verify commands fall back per key and keep $ in the base', () => {
  /** @type {Pick<import('../../../packages/core/src/types.mjs').ResolvedConfig, 'verify'>} */
  const config = { verify: { test: 'npm test {base}', timeout_ms: 1 } };
  const r = resolveVerifyCommands({ spec: indexed({ verifyTest: null, typecheck: 'tsc' }), config, baseSha: "a$&b$'" });
  assert.deepEqual(r, { typecheck: 'tsc', test: "npm test a$&b$'", list: ['tsc', "npm test a$&b$'"] });
  const only = resolveVerifyCommands({ spec: indexed({ verifyTest: null }), config: { verify: { typecheck: 'tsc', timeout_ms: 1 } }, baseSha: 'x' });
  assert.deepEqual(only, { typecheck: 'tsc', list: ['tsc'] });
});

test('global deny handles custom paths, duplicates and an empty goal path', async () => {
  const config = await load(`{ paths: { specs: 'specs', constitution: 'docs/constitution.md' }, context: { files: ['AGENTS.md'] } }`);
  const deny = globalDeny({ config, goalPath: 'goals/GOAL.json', spec: indexed({ contextFiles: ['AGENTS.md'] }) });
  assert.deepEqual(deny, ['docs/constitution.md', 'specs/**', 'goals/GOAL.json', 'nyitl.config.mjs', 'AGENTS.md', '.nyitl/**', '.git/**']);
  assert.ok(!globalDeny({ config, goalPath: '', spec: indexed() }).includes(''));
});

test('context.files must be concrete files, not globs', async () => {
  const { resolveConfig } = await import('../../../packages/core/src/config.mjs');
  for (const bad of ['docs/*.md', 'rules/**', 'AGENT?.md']) {
    assert.throws(() => resolveConfig({ context: { files: [bad] } }), ConfigError, bad);
  }
  assert.deepEqual(resolveConfig({ context: { files: ['AGENTS.md', 'docs/rules.md'] } }).context.files, ['AGENTS.md', 'docs/rules.md']);
});
