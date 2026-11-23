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
