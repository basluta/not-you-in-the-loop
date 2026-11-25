import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, realpath, readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { PassThrough, Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeProject } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import { createStore, newState, newSpecState } from '../../../packages/core/src/state-store.mjs';
import { headSha } from '../../../packages/core/src/git.mjs';
import { main } from '../../../packages/cli/src/main.mjs';

/** @typedef {import('../../helpers/repo.mjs').TestProject} TestProject */
/** @typedef {import('../../../packages/core/src/types.mjs').State} State */

const BIN = fileURLToPath(new URL('../../../packages/cli/bin/nyitl.mjs', import.meta.url));
const OK = 'test "$(cat src/value.txt 2>/dev/null)" = ok';

/**
 * An in-process io: scripted stdin, captured stdout and stderr.
 * @param {string} cwd
 * @param {{isTTY?: boolean, input?: string}} [o]
 */
function scriptedIo(cwd, { isTTY = true, input = '' } = {}) {
  const stdin = new PassThrough();
  stdin.end(input);
  const out = { text: '' };
  const err = { text: '' };
  /** @param {{text: string}} sink */
  const collect = (sink) => new Writable({ write(chunk, _enc, cb) { sink.text += String(chunk); cb(); } });
  return { io: { stdin, stdout: collect(out), stderr: collect(err), isTTY, cwd }, out, err };
}

/** A directory that is not a git repository. */
async function plainDir() {
  return realpath(await mkdtemp(join(tmpdir(), 'nyitl-cli-')));
}

/**
 * A goal past the machine work, with a matching state.
 * @param {{id: string, status: string, dependsOn?: string[], objective?: string}[]} defs
 */
async function verifyProject(defs) {
  const p = await makeProject({
    specs: defs.map((d) => specText({ id: d.id, status: d.status, dependsOn: d.dependsOn ?? [], allow: [`src/${d.id}/**`], objective: d.objective })),
    scenario: { iterations: [[]] },
  });
  const state = newState({ goalId: 'GOAL-test', branch: 'main', runOptions: { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null } });
  state.status = 'awaiting-verification';
  for (const d of defs) state.specs[d.id] = { ...newSpecState(), status: /** @type {any} */ (d.status) };
  await createStore(p.dir).writeState(state);
  return p;
}

/** @param {TestProject} p @param {string} id */
const statusOf = async (p, id) => /^status: (\w+)$/m.exec(await p.read(`specs/${id}.md`))?.[1];

/** @param {string} file */
async function waitFor(file) {
  for (let i = 0; i < 400 && !existsSync(file); i++) await sleep(25);
  assert.ok(existsSync(file), `${file} never appeared`);
}

test('unknown commands and flags exit 1 with usage', async () => {
  const dir = await plainDir();
  try {
    for (const argv of [[], ['frobnicate'], ['run', '--bogus'], ['status', 'extra'], ['resume', '--max-usd'], ['pause', '--json']]) {
      const { io, out, err } = scriptedIo(dir);
      assert.equal(await main(argv, io), 1, argv.join(' '));
      assert.match(err.text, /usage: nyitl/, argv.join(' '));
      assert.equal(out.text, '', argv.join(' '));
    }
    for (const [argv, flag] of [[['run', '--max-iterations', 'many'], '--max-iterations'], [['resume', '--max-usd', '1e3'], '--max-usd']]) {
      const { io, err } = scriptedIo(dir);
      assert.equal(await main(argv, io), 1);
      assert.match(err.text, new RegExp(flag));
    }
    const help = scriptedIo(dir);
    assert.equal(await main(['--help'], help.io), 0);
    assert.match(help.out.text, /usage: nyitl/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stub commands name their spec', async () => {
  const dir = await plainDir();
  try {
    for (const [cmd, spec] of [['watch', 'SPEC-002'], ['persona', 'SPEC-006'], ['ui', 'SPEC-005']]) {
      const { io, out, err } = scriptedIo(dir);
      assert.equal(await main([cmd], io), 1, cmd);
      assert.equal(err.text, `nyitl ${cmd} is not implemented yet, see ${spec}\n`);
      assert.equal(out.text, '');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('run works from a subdirectory', async () => {
  const p = await makeProject({ specs: [specText({ allow: ['src/**'], verifyTest: OK })], scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] }, files: { 'src/.keep': '' } });
  try {
    const r = spawnSync(process.execPath, [BIN, 'run'], { cwd: join(p.dir, 'src'), encoding: 'utf8' });
    assert.equal(r.status, 4, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /nyitl verify/);
    assert.equal(await statusOf(p, 'SPEC-001'), 'built');
  } finally {
    await p.cleanup();
  }
});

test('status --json lists specs awaiting verification', async () => {
  const p = await verifyProject([{ id: 'SPEC-001', status: 'built' }, { id: 'SPEC-002', status: 'draft' }]);
  try {
    const json = scriptedIo(p.dir);
    assert.equal(await main(['status', '--json'], json.io), 0);
    const parsed = JSON.parse(json.out.text);
    assert.deepEqual(Object.keys(parsed).sort(), ['awaiting', 'blocked', 'state']);
    assert.deepEqual(parsed.awaiting, ['SPEC-001']);
    assert.deepEqual(parsed.blocked, ['SPEC-002 is draft']);
    assert.equal(parsed.state.goalId, 'GOAL-test');
    const human = scriptedIo(p.dir);
    assert.equal(await main(['status'], human.io), 0);
    assert.match(human.out.text, /GOAL-test/);
    assert.match(human.out.text, /awaiting verification: SPEC-001 \(run nyitl verify\)/);
  } finally {
    await p.cleanup();
  }
});

test('verify without a TTY exits 1 and writes nothing', async () => {
  const p = await makeProject({ specs: [specText({ status: 'built' })], scenario: { iterations: [[]] } });
  try {
    const r = spawnSync(process.execPath, [BIN, 'verify'], { cwd: p.dir, encoding: 'utf8', input: 'pass\ny\n' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /human verification needs a human at the terminal/);
    assert.equal(existsSync(join(p.dir, '.nyitl')), false);
  } finally {
    await p.cleanup();
  }
});

test('verify while a run holds the lock exits 1', async () => {
  const p = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    await mkdir(join(p.dir, '.nyitl'), { recursive: true });
    await writeFile(join(p.dir, '.nyitl', 'run.lock'), JSON.stringify({ pid: holder.pid, startedAt: 'now' }));
    const head = await headSha(p.dir);
    const { io, err } = scriptedIo(p.dir, { input: 'pass\n\ny\n' });
    assert.equal(await main(['verify'], io), 1);
    assert.match(err.text, new RegExp(`pid ${holder.pid}`));
    assert.equal(await headSha(p.dir), head);
    assert.equal(await statusOf(p, 'SPEC-001'), 'built');
  } finally {
    holder.kill('SIGKILL');
    await p.cleanup();
  }
});

test('verify <spec-id> refuses specs outside the goal, not built, or with dependencies not done', async () => {
  const p = await verifyProject([{ id: 'SPEC-001', status: 'built' }, { id: 'SPEC-002', status: 'built', dependsOn: ['SPEC-001'] }, { id: 'SPEC-003', status: 'ready' }]);
  try {
    const head = await headSha(p.dir);
    for (const [id, expected] of [['SPEC-009', /SPEC-009 is not in the goal/], ['SPEC-003', /SPEC-003 is ready, not built/], ['SPEC-002', /SPEC-002 waits for SPEC-001 \(built\)/]]) {
      const { io, err } = scriptedIo(p.dir, { input: 'pass\n\ny\n' });
      assert.equal(await main(['verify', /** @type {string} */ (id)], io), 1, String(id));
      assert.match(err.text, /** @type {RegExp} */ (expected));
    }
    assert.equal(await headSha(p.dir), head);
    assert.equal(existsSync(join(p.dir, '.nyitl', 'run.lock')), false, 'the lock is released');
    const one = scriptedIo(p.dir, { input: 'pass\n\ny\n' });
    assert.equal(await main(['verify', 'SPEC-001'], one.io), 0, one.err.text);
    assert.equal(await statusOf(p, 'SPEC-001'), 'done');
    assert.equal(await statusOf(p, 'SPEC-002'), 'built', 'a targeted session verifies only that spec');
  } finally {
    await p.cleanup();
  }
});

test('scripted verify session: pass with confirmation, empty fail note re-asked, skip records nothing', async () => {
  const p = await verifyProject([
    { id: 'SPEC-001', status: 'built', objective: 'I open the page and see the first feature.' },
    { id: 'SPEC-002', status: 'built', objective: 'I click save and see the second feature.' },
    { id: 'SPEC-003', status: 'built', objective: 'I run the report and see the third feature.' },
  ]);
  try {
    const input = ['pass', '', 'n', 'pass', 'looks right', 'y', 'fail', '', '  ', 'it crashes on save', 'y', 'skip'].join('\n');
    const { io, out, err } = scriptedIo(p.dir, { input: `${input}\n` });
    assert.equal(await main(['verify'], io), 0, err.text);
    assert.equal(await statusOf(p, 'SPEC-001'), 'done');
    assert.equal(await statusOf(p, 'SPEC-002'), 'ready');
    assert.equal(await statusOf(p, 'SPEC-003'), 'built');
    for (const text of ['SPEC-001: Demo feature', 'I open the page and see the first feature.', 'I click save and see the second feature.', 'I run the report and see the third feature.']) {
      assert.ok(out.text.includes(text), text);
    }
    assert.match(out.text, /## Human verification/);
    assert.match(out.text, /final commit: /);
    assert.match(out.text, /round 1/);
    assert.equal(out.text.match(/note \(required\)/g)?.length, 3, 'an empty fail note is asked again');
    assert.equal(out.text.match(/pass, fail or skip/g)?.length, 4, 'a verdict not confirmed is asked again');
    const store = createStore(p.dir);
    const receipts = join(store.paths.receipts('SPEC-001'), 'verification-1.json');
    assert.equal(JSON.parse(await readFile(receipts, 'utf8')).note, 'looks right');
    assert.equal(JSON.parse(await readFile(join(store.paths.receipts('SPEC-002'), 'verification-1.json'), 'utf8')).note, 'it crashes on save');
    assert.equal(existsSync(store.paths.receipts('SPEC-003')), false);
    const s = /** @type {State} */ (await store.readState());
    assert.equal(s.status, 'awaiting-verification');
    assert.equal(existsSync(join(p.dir, '.nyitl', 'run.lock')), false);
  } finally {
    await p.cleanup();
  }
});

test('verify stops without recording when the input ends', async () => {
  const p = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    const head = await headSha(p.dir);
    const { io, err } = scriptedIo(p.dir, { input: 'pass\n' });
    assert.equal(await main(['verify'], io), 1);
    assert.match(err.text, /nothing more was recorded/);
    assert.equal(await headSha(p.dir), head);
    assert.equal(await statusOf(p, 'SPEC-001'), 'built');
  } finally {
    await p.cleanup();
  }
});

test('SIGINT during run pauses with exit 3', async () => {
  const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
  const started = join(probeDir, 'started');
  const p = await makeProject({ specs: [specText({ allow: ['src/**'], verifyTest: OK })], scenario: { iterations: [[{ savePrompt: started }, { sleepMs: 20000 }]] } });
  try {
    const child = spawn(process.execPath, [BIN, 'run'], { cwd: p.dir, stdio: 'ignore' });
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve(code ?? signal)));
    await waitFor(started);
    child.kill('SIGINT');
    assert.equal(await exited, 3);
    assert.equal(/** @type {State} */ (await createStore(p.dir).readState()).status, 'paused');
  } finally {
    await p.cleanup();
    await rm(probeDir, { recursive: true, force: true });
  }
});
