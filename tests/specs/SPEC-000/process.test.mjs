import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runProcess, shellArgv } from '../../../packages/core/src/process.mjs';
import { isPidAlive } from '../../../packages/core/src/state-store.mjs';

const node = process.execPath;

/** @param {(dir: string) => Promise<void>} fn */
async function inTempDir(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-proc-')));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** @param {string} file */
async function waitForFile(file) {
  for (let i = 0; i < 200 && !existsSync(file); i++) await sleep(25);
  return Number(await readFile(file, 'utf8'));
}

/**
 * A node script that spawns a grandchild sharing stdout, which writes its pid
 * and sleeps; the parent sleeps too.
 * @param {string} pidFile
 * @param {boolean} trapTerm whether the grandchild ignores SIGTERM
 */
const familyScript = (pidFile, trapTerm) => `
  const { spawn } = require('node:child_process');
  const grand = ${JSON.stringify(`${trapTerm ? "process.on('SIGTERM', () => {});" : ''} require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`)};
  spawn(process.execPath, ['-e', grand], { stdio: 'inherit' });
  setInterval(() => {}, 1000);
`;

test('captures exit code and stdin', async () => {
  await inTempDir(async (cwd) => {
    const r = await runProcess([node, '-e', 'process.stdin.pipe(process.stdout); process.stdin.on("end", () => { process.exitCode = 3; });'], { cwd, input: 'hello' });
    assert.equal(r.exitCode, 3);
    assert.equal(r.stdoutTail, 'hello');
    assert.equal(r.timedOut, false);
    assert.equal(r.aborted, false);
    const err = await runProcess(shellArgv('echo oops >&2; exit 2'), { cwd });
    assert.equal(err.exitCode, 2);
    assert.equal(err.stderrTail, 'oops\n');
  });
});

test('keeps only bounded tails of huge output', async () => {
  await inTempDir(async (cwd) => {
    const r = await runProcess([node, '-e', "process.stdout.write('a'.repeat(5 * 1024 * 1024 - 3) + 'END')"], { cwd });
    assert.equal(r.exitCode, 0);
    assert.ok(r.stdoutTail.length <= 65536);
    assert.equal(r.stdoutTail.length, 65536);
    assert.ok(r.stdoutTail.endsWith('aEND'));
    const small = await runProcess([node, '-e', "process.stdout.write('x'.repeat(100))"], { cwd, tailBytes: 10 });
    assert.equal(small.stdoutTail, 'x'.repeat(10));
  });
});

test('timeout kills the whole process group', async () => {
  await inTempDir(async (cwd) => {
    const pidFile = join(cwd, 'grand.pid');
    const r = await runProcess([node, '-e', familyScript(pidFile, false)], { cwd, timeoutMs: 1500 });
    assert.equal(r.timedOut, true);
    assert.equal(r.exitCode, null);
    assert.equal(isPidAlive(await waitForFile(pidFile)), false);
  });
});

test('abort signal stops the group', async () => {
  await inTempDir(async (cwd) => {
    const pidFile = join(cwd, 'grand.pid');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 1500);
    const r = await runProcess([node, '-e', familyScript(pidFile, false)], { cwd, signal: ac.signal });
    assert.equal(r.aborted, true);
    assert.equal(r.timedOut, false);
    assert.equal(isPidAlive(await waitForFile(pidFile)), false);
    const pre = new AbortController();
    pre.abort();
    const never = await runProcess([node, '-e', "require('node:fs').writeFileSync('ran', '')"], { cwd, signal: pre.signal });
    assert.equal(never.aborted, true);
    assert.equal(existsSync(join(cwd, 'ran')), false);
  });
});

test('a grandchild that traps SIGTERM is killed with SIGKILL', async () => {
  await inTempDir(async (cwd) => {
    const pidFile = join(cwd, 'grand.pid');
    const started = Date.now();
    const r = await runProcess([node, '-e', familyScript(pidFile, true)], { cwd, timeoutMs: 1500 });
    assert.equal(r.timedOut, true);
    assert.equal(isPidAlive(await waitForFile(pidFile)), false);
    assert.ok(Date.now() - started >= 1500 + 5000 - 100, 'SIGKILL comes after the 5 s grace period');
  });
});

test('processes left behind after a normal exit are terminated', async () => {
  await inTempDir(async (cwd) => {
    const pidFile = join(cwd, 'bg.pid');
    const script = `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref();`;
    const r = await runProcess([node, '-e', script], { cwd });
    assert.equal(r.exitCode, 0);
    assert.equal(isPidAlive(await waitForFile(pidFile)), false);
  });
});

test('a child that exits before reading stdin does not crash with EPIPE', async () => {
  await inTempDir(async (cwd) => {
    const r = await runProcess([node, '-e', 'process.exit(0)'], { cwd, input: 'x'.repeat(8 * 1024 * 1024) });
    assert.equal(r.exitCode, 0);
  });
});

test('stdoutFile receives the full output beyond the tail', async () => {
  await inTempDir(async (cwd) => {
    const file = join(cwd, 'out', 'stdout.txt');
    const r = await runProcess([node, '-e', "process.stdout.write('b'.repeat(200000) + 'Z')"], { cwd, stdoutFile: file });
    assert.equal(r.stdoutTail.length, 65536);
    assert.equal((await stat(file)).size, 200001);
    assert.ok((await readFile(file, 'utf8')).endsWith('bZ'));
  });
});

test('a missing executable is a failed run, not a crash', async () => {
  await inTempDir(async (cwd) => {
    const r = await runProcess(['nyitl-no-such-binary-xyz'], { cwd });
    assert.equal(r.exitCode, 127);
    assert.match(r.stderrTail, /ENOENT|not found/);
  });
});

test('GIT_TERMINAL_PROMPT=0 reaches children', async () => {
  await inTempDir(async (cwd) => {
    const r = await runProcess([node, '-e', 'process.stdout.write(String(process.env.GIT_TERMINAL_PROMPT) + process.env.EXTRA)'], { cwd, env: { GIT_TERMINAL_PROMPT: '1', EXTRA: '!' } });
    assert.equal(r.stdoutTail, '0!');
  });
});
