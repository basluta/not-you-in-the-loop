// SPEC-001 locked acceptance tests: the External Auditor gate.
// The fake auditors live in this file and are written to each test's temp dir
// at runtime, outside the repository and outside the spec's scope.allow, so a
// builder cannot rewrite them to pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRepo } from '../../helpers/repo.mjs';
import { auditorGate } from '../../../packages/core/src/gates/auditor.mjs';
import { resolveConfig } from '../../../packages/core/src/config.mjs';
import { loadSpecIndex } from '../../../packages/core/src/spec-index.mjs';
import { fullDiff } from '../../../packages/core/src/git.mjs';

const CONSTITUTION = '# Constitution\n\nEvery exported function has a unit test.\n';

const SPEC = `---
id: SPEC-009
title: Version bump
kind: task
status: ready
scope:
  allow: ["src/**"]
---
# SPEC-009 — Version bump

## Requirements

- **REQ-009-01** THE SYSTEM SHALL export the version 2.

## Human verification

**Objective:** I import the module and read 2.
`;

const FAKE_AUDITOR = `
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [mode, arg] = process.argv.slice(2);
const prompt = readFileSync(0, 'utf8');
const say = (s) => process.stdout.write(s + '\\n');
const verdict = (v, findings) => say(JSON.stringify({ nyitlAudit: { verdict: v, findings } }));
switch (mode) {
  case 'probe':
    writeFileSync(arg, prompt);
    verdict('pass', []);
    break;
  case 'pass':
    say('The diff meets the spec.');
    verdict('pass', []);
    break;
  case 'fail':
    say('The diff does not meet the spec.');
    verdict('fail', ['REQ-009-01 has no unit test', 'src/app.mjs exports 3, not 2']);
    break;
  case 'garbage':
    say('Probably fine, I think.');
    break;
  case 'exit3':
    verdict('pass', []);
    process.exit(3);
  case 'sleep':
    setTimeout(() => verdict('pass', []), 60000);
    break;
  case 'modify':
    writeFileSync(join(arg, 'src/app.mjs'), 'export const version = 99;\\n');
    writeFileSync(join(arg, 'src/new.mjs'), 'export const auditor = true;\\n');
    writeFileSync(join(arg, 'README.md'), 'rewritten by the auditor\\n');
    writeFileSync(join(arg, 'src/auditor-note.md'), 'note\\n');
    verdict('pass', []);
    break;
  case 'usage':
    verdict('pass', []);
    say(JSON.stringify({ nyitlUsage: { inputTokens: 1200, outputTokens: 300, cacheTokens: null, costUsd: 0.05 } }));
    break;
  default:
    process.exit(64);
}
`;

/**
 * A repository with SPEC-009, a committed base and uncommitted builder work:
 * `src/app.mjs` edited and `src/new.mjs` created. The fake auditor sits in a
 * separate temp dir.
 * @param {{mode?: string|null, model?: string, timeoutMs?: number, builder?: {adapter: string, model: string|null}, round?: number, reopenFeedback?: Array<{spec: string, round: number, note: string}>}} [o]
 */
async function setup(o = {}) {
  const fakes = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-fake-auditor-')));
  const fake = join(fakes, 'auditor.mjs');
  await writeFile(fake, FAKE_AUDITOR);
  const repo = await makeRepo({
    files: {
      'specs/constitution.md': CONSTITUTION,
      'specs/SPEC-009.md': SPEC,
      'src/app.mjs': 'export const version = 1;\n',
      'README.md': 'readme\n',
    },
  });
  const base = await repo.git('rev-parse', 'HEAD');
  await repo.write('src/app.mjs', 'export const version = 2;\n');
  await repo.write('src/new.mjs', 'export const helper = () => 2;\n');
  await mkdir(join(repo.dir, '.nyitl/tmp'), { recursive: true });
  const probe = join(fakes, 'prompt.txt');
  const mode = o.mode === undefined ? 'pass' : o.mode;
  const arg = mode === 'probe' ? probe : repo.dir;
  const config = resolveConfig(mode === null ? {} : {
    auditor: {
      adapter: 'command',
      ...(o.model === undefined ? { model: 'fake-auditor' } : o.model === '' ? {} : { model: o.model }),
      ...(o.timeoutMs ? { timeout_ms: o.timeoutMs } : {}),
      options: { argv: [process.execPath, fake, mode, arg] },
    },
  });
  const spec = /** @type {any} */ ((await loadSpecIndex(repo.dir, 'specs')).get('SPEC-009'));
  /** @type {import('../../../packages/core/src/types.mjs').GateCtx} */
  const ctx = {
    repoRoot: repo.dir,
    spec,
    config,
    constitution: CONSTITUTION,
    changedFiles: [{ status: 'M', path: 'src/app.mjs' }, { status: 'A', path: 'src/new.mjs' }],
    baseSha: base,
    preIterHead: base,
    round: o.round ?? 1,
    reopenFeedback: o.reopenFeedback ?? [],
    builder: o.builder ?? { adapter: 'claude', model: null },
    signal: new AbortController().signal,
    fullDiff: () => fullDiff(repo.dir, base, join(repo.dir, '.nyitl/tmp')),
  };
  return {
    repo,
    ctx,
    probe,
    async cleanup() {
      await repo.cleanup();
      await rm(fakes, { recursive: true, force: true });
    },
  };
}

test('REQ-001-01 the auditor gets the constitution, the spec, the full round diff and the reopen feedback', async () => {
  const note = 'The exported version still reads 1 in the browser.';
  const f = await setup({ mode: 'probe', round: 2, reopenFeedback: [{ spec: 'SPEC-009', round: 1, note }] });
  try {
    await auditorGate.run(f.ctx);
    const prompt = await readFile(f.probe, 'utf8');
    assert.ok(prompt.includes('Every exported function has a unit test.'), 'the constitution');
    assert.ok(prompt.includes('REQ-009-01') && prompt.includes('THE SYSTEM SHALL export the version 2.'), 'the spec');
    assert.ok(prompt.includes('+export const version = 2;'), 'the round diff of an edited file');
    assert.ok(prompt.includes('+export const helper = () => 2;'), 'the round diff of an untracked file');
    assert.ok(prompt.includes(note), 'the reopen feedback');
  } finally {
    await f.cleanup();
  }
});

test('REQ-001-02 without config.auditor the gate is skipped', async () => {
  const f = await setup({ mode: null });
  try {
    const r = await auditorGate.run(f.ctx);
    assert.equal(r.status, 'skip');
    assert.equal(r.details, 'no auditor configured');
  } finally {
    await f.cleanup();
  }
});

test('REQ-001-03 a pass verdict passes the gate', async () => {
  const f = await setup({ mode: 'pass' });
  try {
    const r = await auditorGate.run(f.ctx);
    assert.equal(r.status, 'pass');
  } finally {
    await f.cleanup();
  }
});

test('REQ-001-03 a fail verdict fails the gate with findings', async () => {
  const f = await setup({ mode: 'fail' });
  try {
    const r = await auditorGate.run(f.ctx);
    assert.equal(r.status, 'fail');
    assert.ok(r.details.includes('REQ-009-01 has no unit test'), r.details);
    assert.ok(r.details.includes('src/app.mjs exports 3, not 2'), r.details);
  } finally {
    await f.cleanup();
  }
});

for (const [mode, why] of [['garbage', 'output without a verdict'], ['exit3', 'a non-zero exit, even with a verdict line']]) {
  test(`REQ-001-04 ${why} makes the auditor unavailable`, async () => {
    const f = await setup({ mode });
    try {
      const r = await auditorGate.run(f.ctx);
      assert.equal(r.status, 'fail');
      assert.match(r.details, /^auditor unavailable/);
    } finally {
      await f.cleanup();
    }
  });
}

test('REQ-001-04 an auditor past config.auditor.timeout_ms is unavailable', async () => {
  const f = await setup({ mode: 'sleep', timeoutMs: 1000 });
  try {
    const started = Date.now();
    const r = await auditorGate.run(f.ctx);
    assert.equal(r.status, 'fail');
    assert.match(r.details, /^auditor unavailable/);
    assert.ok(Date.now() - started < 30000, 'the gate does not wait for the sleeping auditor');
  } finally {
    await f.cleanup();
  }
});

test('REQ-001-05 an auditor that modifies the tree is restored and fails the gate, keeping the builder work', async () => {
  const f = await setup({ mode: 'modify' });
  try {
    const before = {
      app: await f.repo.read('src/app.mjs'),
      added: await f.repo.read('src/new.mjs'),
      readme: await f.repo.read('README.md'),
    };
    const r = await auditorGate.run(f.ctx);
    assert.equal(r.status, 'fail');
    assert.match(r.details, /^auditor modified/);
    assert.equal(await f.repo.read('src/app.mjs'), before.app, 'the builder edit survives');
    assert.equal(await f.repo.read('src/new.mjs'), before.added, 'the builder new file survives');
    assert.equal(await f.repo.read('README.md'), before.readme, 'the committed file is back');
    assert.equal(await f.repo.exists('src/auditor-note.md'), false, 'the file the auditor created is gone');
  } finally {
    await f.cleanup();
  }
});

test('REQ-001-06 the gate reports the auditor usage', async () => {
  const f = await setup({ mode: 'usage' });
  try {
    const r = await auditorGate.run(f.ctx);
    assert.equal(r.status, 'pass');
    assert.deepEqual(r.usage, { inputTokens: 1200, outputTokens: 300, cacheTokens: null, costUsd: 0.05 });
  } finally {
    await f.cleanup();
  }
});

test('REQ-001-07 the same adapter and model as the builder adds the shared-brain warning', async () => {
  const f = await setup({ mode: 'pass', model: '', builder: { adapter: 'command', model: null } });
  try {
    const r = await auditorGate.run(f.ctx);
    assert.ok(r.details.includes('maker and checker share a brain'), r.details);
  } finally {
    await f.cleanup();
  }
});

test('REQ-001-07 a different model on the same adapter carries no warning', async () => {
  const f = await setup({ mode: 'pass', model: 'fake-auditor', builder: { adapter: 'command', model: 'fake-builder' } });
  try {
    const r = await auditorGate.run(f.ctx);
    assert.equal(r.status, 'pass');
    assert.ok(!r.details.includes('maker and checker share a brain'), r.details);
  } finally {
    await f.cleanup();
  }
});
