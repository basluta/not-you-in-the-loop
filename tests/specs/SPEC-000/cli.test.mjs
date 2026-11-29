import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, realpath, readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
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
import { runGoal } from '../../../packages/core/src/goal-runner.mjs';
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
    for (const argv of [[], ['frobnicate'], ['run', '--bogus'], ['status', 'extra'], ['resume', '--max-usd'], ['pause', '--json'], ['verify', '--pass'], ['verify', '--verdict', 'pass'], ['verify', 'SPEC-001', 'SPEC-002']]) {
      const { io, out, err } = scriptedIo(dir);
      assert.equal(await main(argv, io), 1, argv.join(' '));
      assert.match(err.text, /usage: nyitl/, argv.join(' '));
      assert.equal(out.text, '', argv.join(' '));
    }
    const huge = '9'.repeat(400);
    for (const [argv, flag] of [
      [['run', '--max-iterations', 'many'], '--max-iterations'], [['resume', '--max-usd', '1e3'], '--max-usd'],
      [['run', '--max-iterations', '0'], '--max-iterations'], [['run', '--max-usd', '0.00'], '--max-usd'],
      [['run', '--max-usd', huge], '--max-usd'], [['resume', '--max-iterations', '9'.repeat(20)], '--max-iterations'],
    ]) {
      const { io, err } = scriptedIo(dir);
      assert.equal(await main(argv, io), 1);
      assert.match(err.text, new RegExp(flag));
    }
    const help = scriptedIo(dir);
    assert.equal(await main(['--help'], help.io), 0);
    assert.match(help.out.text, /usage: nyitl/);
    const ver = scriptedIo(dir);
    assert.equal(await main(['--version'], ver.io), 0);
    assert.equal(ver.out.text, '0.1.0\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stub commands name their spec', async () => {
  const dir = await plainDir();
  try {
    for (const [cmd, spec] of [['watch', 'SPEC-002'], ['persona', 'SPEC-006'], ['ui', 'SPEC-004']]) {
      const { io, out, err } = scriptedIo(dir);
      assert.equal(await main([cmd], io), 1, cmd);
      assert.equal(err.text, `nyitl ${cmd} is not implemented yet, see ${spec}\n`);
      assert.equal(out.text, '');
    }
    const flagged = scriptedIo(dir);
    assert.equal(await main(['ui', '--port', '3000', 'extra'], flagged.io), 1);
    assert.equal(flagged.err.text, 'nyitl ui is not implemented yet, see SPEC-004\n', 'flags do not hide the stub message');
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

test('status and verify show unknown and partial usage, never a made-up $0.00', async () => {
  const p = await verifyProject([{ id: 'SPEC-001', status: 'built' }, { id: 'SPEC-002', status: 'draft' }]);
  try {
    const store = createStore(p.dir);
    const s = /** @type {State} */ (await store.readState());
    Object.assign(s.specs['SPEC-001'], { iterations: 2, roundNullUsage: { tokens: 2, costUsd: 2 }, nullUsage: { tokens: 2, costUsd: 2 } });
    Object.assign(s.specs['SPEC-002'], { iterations: 2, tokens: 100, costUsd: 0.5, nullUsage: { tokens: 1, costUsd: 0 }, partialUsage: { tokens: 0, costUsd: 1 } });
    s.totals = { iterations: 4, tokens: 100, costUsd: 0.5 };
    await store.writeState(s);
    const status = scriptedIo(p.dir);
    assert.equal(await main(['status'], status.io), 0, status.err.text);
    assert.match(status.out.text, /SPEC-001 .*unknown tokens +cost unknown/);
    assert.match(status.out.text, /SPEC-002 .*100 \(partial\) tokens +\$0\.50 \(partial\)/);
    assert.match(status.out.text, /totals: 4 iterations, 100 \(partial\) tokens, \$0\.50 \(partial\)/);
    const verify = scriptedIo(p.dir, { input: 'skip\n' });
    assert.equal(await main(['verify'], verify.io), 0, verify.err.text);
    assert.match(verify.out.text, /machine work: round 1, 2 iterations, unknown tokens, cost unknown/);
  } finally {
    await p.cleanup();
  }
});

test('status without a goal, outside a repository and with a corrupt state', async () => {
  const dir = await plainDir();
  const p = await makeProject({ specs: [specText()], scenario: { iterations: [[]] } });
  try {
    for (const cwd of [dir, p.dir]) {
      const { io, out } = scriptedIo(cwd);
      assert.equal(await main(['status'], io), 0, cwd);
      assert.match(out.text, /no goal has run here yet/);
    }
    await mkdir(join(p.dir, '.nyitl'), { recursive: true });
    await writeFile(join(p.dir, '.nyitl', 'state.json'), '{"version": 1, "goal');
    const { io, err } = scriptedIo(p.dir);
    assert.equal(await main(['status'], io), 1, 'an unexpected error is an exit code, not a crash');
    assert.match(err.text, /state\.json is not valid JSON/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await p.cleanup();
  }
});

test('run and resume forward their options; pause without a runner exits 1', async () => {
  const p = await makeProject({ specs: [specText({ allow: ['src/**'], verifyTest: OK })], scenario: { iterations: [[{ write: 'src/value.txt', content: 'no' }], [{ write: 'src/value.txt', content: 'ok' }]] } });
  try {
    const dry = scriptedIo(p.dir);
    assert.equal(await main(['run', '--dry-run', '--spec', 'SPEC-001', '--max-iterations', '3', '--max-usd', '2.5', '--adapter', 'command'], dry.io), 0, dry.err.text);
    assert.match(dry.out.text, /SPEC-001 budget: max_iterations=3/);
    assert.match(dry.out.text, /goal budget: max_tokens=unlimited max_usd=2\.5/);
    const pause = scriptedIo(p.dir);
    assert.equal(await main(['pause'], pause.io), 1);
    assert.match(pause.err.text, /nothing to pause/);
    const run = scriptedIo(p.dir);
    assert.equal(await main(['run', '--max-iterations', '1'], run.io), 2, run.err.text);
    const s = /** @type {State} */ (await createStore(p.dir).readState());
    s.breakerReason = 'tamper';
    await createStore(p.dir).writeState(s);
    const noAck = scriptedIo(p.dir);
    assert.equal(await main(['resume', '--max-iterations', '4'], noAck.io), 1);
    assert.match(noAck.err.text, /--ack-tamper/);
    const resumed = scriptedIo(p.dir);
    assert.equal(await main(['resume', '--ack-tamper', '--max-iterations', '4', '--max-usd', '9'], resumed.io), 4, resumed.err.text);
    const after = /** @type {State} */ (await createStore(p.dir).readState());
    assert.deepEqual([after.runOptions.maxIterations, after.runOptions.maxUsd], [4, 9]);
  } finally {
    await p.cleanup();
  }
});

test('run forwards --spec, --adapter and --goal', async () => {
  const p = await makeProject({
    specs: [specText({ id: 'SPEC-001', allow: ['src/**'], verifyTest: OK }), specText({ id: 'SPEC-002', allow: ['lib/**'] })],
    scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }]] },
    files: {
      'specs/GOAL-alt.json': `${JSON.stringify({ id: 'GOAL-alt', specs: ['SPEC-002'] })}\n`,
      'specs/GOAL-two.json': `${JSON.stringify({ id: 'GOAL-two', specs: ['SPEC-001', 'SPEC-002'] })}\n`,
    },
  });
  try {
    const all = scriptedIo(p.dir);
    assert.equal(await main(['run', '--dry-run'], all.io), 0, all.err.text);
    assert.match(all.out.text, /^goal GOAL-test \(specs\/GOAL\.json\)$/m);
    assert.match(all.out.text, /SPEC-001 budget/);
    assert.match(all.out.text, /SPEC-002 budget/);
    assert.match(all.out.text, /^preflight SPEC-001: ok$/m);
    const one = scriptedIo(p.dir);
    assert.equal(await main(['run', '--dry-run', '--spec', 'SPEC-001'], one.io), 0, one.err.text);
    assert.match(one.out.text, /SPEC-001 budget/);
    assert.doesNotMatch(one.out.text, /SPEC-002 budget/);
    const missing = scriptedIo(p.dir);
    assert.equal(await main(['run', '--dry-run', '--spec', 'SPEC-009'], missing.io), 1);
    assert.match(missing.err.text, /SPEC-009/);
    const alt = scriptedIo(p.dir);
    assert.equal(await main(['run', '--dry-run', '--goal', 'specs/GOAL-alt.json'], alt.io), 0, alt.err.text);
    assert.match(alt.out.text, /^goal GOAL-alt \(specs\/GOAL-alt\.json\)$/m);
    assert.match(alt.out.text, /SPEC-002 budget/);
    assert.doesNotMatch(alt.out.text, /SPEC-001 budget/);
    const adapter = scriptedIo(p.dir);
    assert.equal(await main(['run', '--dry-run', '--adapter', 'no-such-adapter'], adapter.io), 1);
    assert.match(adapter.err.text, /no-such-adapter/);
    const liveAdapter = scriptedIo(p.dir);
    assert.equal(await main(['run', '--adapter', 'no-such-adapter'], liveAdapter.io), 1);
    assert.match(liveAdapter.err.text, /no-such-adapter/);
    assert.equal(existsSync(join(p.dir, '.nyitl')), false, 'a dry run or a refused run writes nothing');
    assert.equal(await p.git('branch', '--list', 'nyitl/*'), '');
    const run = scriptedIo(p.dir);
    assert.equal(await main(['run', '--goal', 'specs/GOAL-two.json', '--spec', 'SPEC-001', '--adapter', 'command'], run.io), 4, run.err.text);
    const s = /** @type {State} */ (await createStore(p.dir).readState());
    assert.equal(s.goalId, 'GOAL-two');
    assert.deepEqual([s.runOptions.targetSpec, s.runOptions.adapter, s.runOptions.goalPath], ['SPEC-001', 'command', 'specs/GOAL-two.json']);
    assert.equal(await statusOf(p, 'SPEC-001'), 'built');
    assert.equal(s.specs['SPEC-002'].iterations, 0, 'the spec outside --spec never ran');
    assert.equal(await statusOf(p, 'SPEC-002'), 'ready');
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
    // Half a terminal is not enough: input piped into a terminal session, or output piped away from one.
    for (const stream of ['stdin', 'stdout']) {
      const fake = `data:text/javascript,process.${stream}.isTTY = true;`;
      const half = spawnSync(process.execPath, ['--import', fake, BIN, 'verify'], { cwd: p.dir, encoding: 'utf8', input: 'pass\ny\n' });
      assert.equal(half.status, 1, `only ${stream} is a TTY: ${half.stderr}`);
      assert.match(half.stderr, /human verification needs a human at the terminal/);
      assert.equal(existsSync(join(p.dir, '.nyitl')), false);
    }
    // Both streams faked as terminals pass the gate: the fake reaches the check.
    const both = spawnSync(process.execPath, ['--import', 'data:text/javascript,process.stdin.isTTY = true; process.stdout.isTTY = true;', BIN, 'verify'], { cwd: p.dir, encoding: 'utf8', input: '' });
    assert.equal(both.status, 1);
    assert.doesNotMatch(both.stderr, /human verification needs a human/);
    assert.match(both.stderr, /nothing to verify: no goal has run here yet/);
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
    const empty = scriptedIo(p.dir, { input: 'pass\n\ny\n' });
    assert.equal(await main(['verify', ''], empty.io), 1, 'an empty spec id is still a target');
    assert.match(empty.err.text, /"" is not in the goal|is not in the goal/);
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

test('a verify session follows the dependency chain: a pass unlocks, a fail reopens, a skip leaves waiting', async () => {
  const chain = [{ id: 'SPEC-001', status: 'built' }, { id: 'SPEC-002', status: 'built', dependsOn: ['SPEC-001'] }];
  const passed = await verifyProject(chain);
  try {
    const { io, out, err } = scriptedIo(passed.dir, { input: 'pass\n\ny\nskip\n' });
    assert.equal(await main(['verify'], io), 0, err.text);
    assert.match(out.text, /recorded: SPEC-001 done[\s\S]*\nSPEC-002: /, 'the dependent is offered in the same session');
    assert.match(out.text, /SPEC-002 skipped: it stays built/);
    assert.equal(await statusOf(passed, 'SPEC-001'), 'done');
    assert.equal(await statusOf(passed, 'SPEC-002'), 'built');
  } finally {
    await passed.cleanup();
  }
  const failed = await verifyProject(chain);
  try {
    const { io, out, err } = scriptedIo(failed.dir, { input: 'fail\nit is blank\ny\n' });
    assert.equal(await main(['verify'], io), 0, err.text);
    assert.match(out.text, /recorded: SPEC-001 reopened for the next nyitl run \(commit [0-9a-f]{12}; reopened SPEC-002\)/);
    assert.doesNotMatch(out.text, /^SPEC-002: /m, 'a reopened dependent is not offered');
    assert.equal(await statusOf(failed, 'SPEC-001'), 'ready');
    assert.equal(await statusOf(failed, 'SPEC-002'), 'ready');
  } finally {
    await failed.cleanup();
  }
  const skipped = await verifyProject(chain);
  try {
    const { io, out, err } = scriptedIo(skipped.dir, { input: 'skip\n' });
    assert.equal(await main(['verify'], io), 0, err.text);
    assert.match(out.text, /waiting: SPEC-002 needs SPEC-001 to be done first/);
    assert.doesNotMatch(out.text, /^SPEC-002: /m);
  } finally {
    await skipped.cleanup();
  }
});

test('verify with nothing built exits 0 and says so; a rejected verdict commit gives the note back', async () => {
  const none = await verifyProject([{ id: 'SPEC-001', status: 'ready' }]);
  try {
    const { io, out, err } = scriptedIo(none.dir);
    assert.equal(await main(['verify'], io), 0, err.text);
    assert.equal(out.text, 'nothing awaits verification\n');
  } finally {
    await none.cleanup();
  }
  const rejected = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    const hooks = join(rejected.dir, '.git', 'hooks');
    await mkdir(hooks, { recursive: true });
    await writeFile(join(hooks, 'commit-msg'), '#!/bin/sh\necho "rejected by policy" >&2\nexit 1\n');
    await chmod(join(hooks, 'commit-msg'), 0o755);
    const head = await headSha(rejected.dir);
    const { io, err } = scriptedIo(rejected.dir, { input: 'fail\nthe save button does nothing\ny\n' });
    assert.equal(await main(['verify'], io), 1);
    assert.match(err.text, /the verdict commit failed[\s\S]*rejected by policy[\s\S]*Your note, to retry without retyping it:\nthe save button does nothing/);
    assert.equal(await headSha(rejected.dir), head);
    assert.equal(await statusOf(rejected, 'SPEC-001'), 'built');
    assert.equal(existsSync(join(rejected.dir, '.nyitl', 'run.lock')), false);
    const store = createStore(rejected.dir);
    assert.equal((/** @type {State} */ (await store.readState())).verifying, null);
    assert.equal(existsSync(join(store.paths.receipts('SPEC-001'), 'verification-1.json')), false);
  } finally {
    await rejected.cleanup();
  }
});

test('verify shows the real final commit, the round figures and the last receipt', async () => {
  const usage = { usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.42 } };
  const p = await makeProject({ specs: [specText({ allow: ['src/**'], verifyTest: OK })], scenario: { iterations: [[{ write: 'src/value.txt', content: 'ok' }, usage]] } });
  try {
    assert.equal((await runGoal({ cwd: p.dir, log: () => {} })).exitCode, 4);
    const store = createStore(p.dir);
    const built = /** @type {string} */ ((/** @type {State} */ (await store.readState())).specs['SPEC-001'].builtCommit);
    for (const drop of [false, true]) {
      if (drop) {
        const s = /** @type {State} */ (await store.readState());
        s.specs['SPEC-001'].builtCommit = null;
        await store.writeState(s);
      }
      const { io, out, err } = scriptedIo(p.dir, { input: 'skip\n' });
      assert.equal(await main(['verify'], io), 0, err.text);
      assert.ok(out.text.includes(`final commit: ${built.slice(0, 12)} feat: demo feature`), `${drop ? 'found in git' : 'from the state'}: ${out.text}`);
      assert.match(out.text, /machine work: round 1, 1 iterations, 1500 tokens, \$0\.42/);
      assert.match(out.text, /last receipt: scope pass, .*test pass/);
    }
  } finally {
    await p.cleanup();
  }
});

test('Ctrl-C while a verdict is recorded lets it finish and shows no further candidate', async () => {
  const p = await verifyProject([{ id: 'SPEC-001', status: 'built' }, { id: 'SPEC-002', status: 'built' }]);
  /** @type {Promise<number>|undefined} */
  let session;
  try {
    const hooks = join(p.dir, '.git', 'hooks');
    await mkdir(hooks, { recursive: true });
    await writeFile(join(hooks, 'pre-commit'), '#!/bin/sh\ntouch .git/commit-started\nwhile [ -d .git ] && [ ! -f .git/commit-go ]; do sleep 0.05; done\n');
    await chmod(join(hooks, 'pre-commit'), 0o755);
    // The second verdict is typed ahead: it must not be recorded.
    const { io, out, err } = scriptedIo(p.dir, { input: 'pass\n\ny\npass\n\ny\n' });
    session = main(['verify'], io);
    await waitFor(join(p.dir, '.git', 'commit-started'));
    process.emit('SIGINT');
    await writeFile(join(p.dir, '.git', 'commit-go'), '');
    assert.equal(await session, 1);
    assert.match(out.text, /recorded: SPEC-001 done/);
    assert.ok(!out.text.includes('SPEC-002: '), `the next candidate was shown:\n${out.text}`);
    assert.match(err.text, /interrupted: nothing more was recorded/);
    assert.equal(await statusOf(p, 'SPEC-001'), 'done');
    assert.equal(await statusOf(p, 'SPEC-002'), 'built');
  } finally {
    await writeFile(join(p.dir, '.git', 'commit-go'), '').catch(() => {});
    await session?.catch(() => {});
    await p.cleanup();
  }
});

test('Ctrl-C at a verify prompt ends the session and releases the lock', async () => {
  const p = await verifyProject([{ id: 'SPEC-001', status: 'built' }]);
  try {
    const stdin = new PassThrough();
    const out = { text: '' };
    const err = { text: '' };
    /** @param {{text: string}} sink */
    const collect = (sink) => new Writable({ write(chunk, _enc, cb) { sink.text += String(chunk); cb(); } });
    const session = main(['verify'], { stdin, stdout: collect(out), stderr: collect(err), isTTY: true, cwd: p.dir });
    for (let i = 0; i < 400 && !out.text.includes('pass, fail or skip'); i++) await sleep(25);
    assert.ok(out.text.includes('pass, fail or skip'), 'the session is waiting for an answer');
    assert.ok(existsSync(join(p.dir, '.nyitl', 'run.lock')));
    process.emit('SIGINT');
    const timeout = sleep(5000).then(() => 'still waiting');
    const code = await Promise.race([session, timeout]);
    stdin.end();
    assert.equal(code, 1);
    assert.match(err.text, /interrupted: nothing more was recorded/);
    assert.equal(existsSync(join(p.dir, '.nyitl', 'run.lock')), false);
    assert.equal(process.listenerCount('SIGINT'), 0, 'the handler is removed');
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

for (const command of ['run', 'resume']) {
  test(`SIGINT during ${command} pauses with exit 3`, async () => {
    const probeDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-probe-')));
    const started = join(probeDir, 'started');
    const p = await makeProject({ specs: [specText({ allow: ['src/**'], verifyTest: OK })], scenario: { iterations: [[{ savePrompt: started }, { sleepMs: 20000 }]] } });
    /** @type {import('node:child_process').ChildProcess|undefined} */
    let child;
    try {
      if (command === 'resume') {
        const state = newState({ goalId: 'GOAL-test', branch: 'main', runOptions: { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null } });
        state.status = 'paused';
        await createStore(p.dir).writeState(state);
      }
      child = spawn(process.execPath, [BIN, command], { cwd: p.dir, stdio: 'ignore' });
      const running = child;
      const exited = new Promise((resolve) => running.on('exit', (code, signal) => resolve(code ?? signal)));
      await waitFor(started);
      child.kill('SIGINT');
      assert.equal(await exited, 3);
      assert.equal(/** @type {State} */ (await createStore(p.dir).readState()).status, 'paused');
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await p.cleanup();
      await rm(probeDir, { recursive: true, force: true });
    }
  });
}
