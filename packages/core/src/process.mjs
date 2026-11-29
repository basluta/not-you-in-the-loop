// Process-group spawning with timeout, abort and bounded output tails
// (design §5.3, "Common rules").
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
/** @typedef {import('node:fs').WriteStream} WriteStream */

const DEFAULT_TAIL_BYTES = 65536;
const STDOUT_FILE_CAP = 16 * 1024 * 1024;
const KILL_GRACE_MS = 5000;
const POLL_MS = 50;
const CLOSE_GRACE_MS = 2000;

/**
 * @typedef {object} ProcessResult
 * @property {number|null} exitCode
 * @property {string|null} signal
 * @property {boolean} timedOut
 * @property {boolean} aborted
 * @property {string} stdoutTail
 * @property {string} stderrTail
 */

/**
 * @param {string} command
 * @returns {string[]}
 */
export function shellArgv(command) {
  return ['/bin/sh', '-c', command];
}

/** Keeps the last `max` bytes written to it. */
class Tail {
  /** @param {number} max */
  constructor(max) {
    this.max = max;
    /** @type {Buffer[]} */
    this.chunks = [];
    this.size = 0;
  }

  /** @param {Buffer} chunk */
  push(chunk) {
    if (this.max <= 0) return;
    if (chunk.length >= this.max) {
      this.chunks = [Buffer.from(chunk.subarray(chunk.length - this.max))];
      this.size = this.max;
      return;
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size - this.chunks[0].length >= this.max) {
      this.size -= /** @type {Buffer} */ (this.chunks.shift()).length;
    }
  }

  toString() {
    if (this.chunks.length === 0) return '';
    const all = Buffer.concat(this.chunks);
    let start = Math.max(0, all.length - this.max);
    // Never start inside a UTF-8 character: skip its continuation bytes.
    while (start < all.length && (all[start] & 0xc0) === 0x80) start++;
    return all.subarray(start).toString('utf8');
  }
}

/**
 * @param {number} pid
 * @param {NodeJS.Signals|0} sig
 * @returns {boolean} false once the group is gone (or cannot be signalled)
 */
function signalGroup(pid, sig) {
  try {
    process.kill(-pid, sig);
    return true;
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    if (code === 'ESRCH' || code === 'EPERM') return false;
    throw e;
  }
}

/**
 * SIGTERM to the whole group, then SIGKILL after the grace period; resolves
 * once no process of the group is left.
 * @param {number} pid
 */
async function killGroup(pid) {
  if (!signalGroup(pid, 'SIGTERM')) return;
  const started = Date.now();
  let killed = false;
  while (signalGroup(pid, 0)) {
    if (!killed && Date.now() - started >= KILL_GRACE_MS) {
      signalGroup(pid, 'SIGKILL');
      killed = true;
    }
    if (killed && Date.now() - started >= KILL_GRACE_MS + CLOSE_GRACE_MS) return;
    await sleep(POLL_MS);
  }
}

/**
 * Ends a write stream and waits for it, even if it already failed.
 * @param {WriteStream} f
 * @returns {Promise<void>}
 */
function closeStream(f) {
  if (f.destroyed || f.errored) return Promise.resolve();
  return new Promise((resolve) => {
    f.once('finish', () => resolve());
    f.once('close', () => resolve());
    f.once('error', () => resolve());
    f.end();
  });
}

/**
 * Runs `argv` (no shell) in its own process group. Only the last `tailBytes`
 * of each stream are kept in memory; with `stdoutFile`, stdout is also
 * streamed to that file (up to 16 MiB). On timeout or abort, and after the
 * child exits, any process left in its group is terminated, so no code it
 * started outlives the call.
 * @param {string[]} argv
 * @param {{cwd: string, env?: Record<string, string|undefined>, input?: string, timeoutMs?: number, signal?: AbortSignal, tailBytes?: number, stdoutFile?: string}} opts
 * @returns {Promise<ProcessResult>}
 */
export async function runProcess(argv, opts) {
  const { cwd, env = {}, input, timeoutMs, signal, tailBytes = DEFAULT_TAIL_BYTES, stdoutFile } = opts;
  if (signal?.aborted) return { exitCode: null, signal: null, timedOut: false, aborted: true, stdoutTail: '', stderrTail: '' };

  /** @type {WriteStream|null} */
  let file = null;
  let fileBytes = 0;
  if (stdoutFile) {
    await mkdir(dirname(stdoutFile), { recursive: true });
    if (signal?.aborted) return { exitCode: null, signal: null, timedOut: false, aborted: true, stdoutTail: '', stderrTail: '' };
    const f = createWriteStream(stdoutFile);
    // A broken stdout file only loses the full copy; the run goes on.
    f.on('error', () => {});
    file = f;
  }

  const out = new Tail(tailBytes);
  const err = new Tail(tailBytes);
  const child = spawn(argv[0], argv.slice(1), {
    cwd,
    env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' },
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let timedOut = false;
  let aborted = false;
  /** @type {Promise<void>|null} */
  let killing = null;
  const kill = () => {
    if (!killing && child.pid !== undefined) killing = killGroup(child.pid);
    return killing ?? Promise.resolve();
  };

  child.stdout.on('data', (/** @type {Buffer} */ chunk) => {
    out.push(chunk);
    if (file && !file.destroyed && !file.errored && fileBytes < STDOUT_FILE_CAP) {
      const room = STDOUT_FILE_CAP - fileBytes;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      fileBytes += part.length;
      file.write(part);
    }
  });
  child.stderr.on('data', (/** @type {Buffer} */ chunk) => err.push(chunk));
  child.stdin.on('error', () => {});
  if (input !== undefined) child.stdin.end(input);
  else child.stdin.end();

  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  const onAbort = () => {
    if (timedOut) return;
    aborted = true;
    clearTimeout(timer);
    void kill();
  };
  if (timeoutMs !== undefined && timeoutMs > 0) {
    timer = setTimeout(() => {
      if (aborted) return;
      timedOut = true;
      signal?.removeEventListener('abort', onAbort);
      void kill();
    }, timeoutMs);
  }
  signal?.addEventListener('abort', onAbort, { once: true });

  /** @type {{code: number|null, sig: string|null, spawnError: Error|null}} */
  const ended = await new Promise((resolve) => {
    child.once('error', (e) => resolve({ code: null, sig: null, spawnError: e }));
    child.once('exit', (code, sig) => resolve({ code, sig, spawnError: null }));
  });
  clearTimeout(timer);
  signal?.removeEventListener('abort', onAbort);

  if (ended.spawnError) {
    if (file) await closeStream(file);
    return {
      exitCode: 127,
      signal: null,
      timedOut: false,
      aborted: false,
      stdoutTail: '',
      stderrTail: `cannot run ${argv[0]}: ${ended.spawnError.message}`,
    };
  }

  // Leftover processes in the group (background jobs, daemons) are killed too.
  await kill();
  // Pipes close once every holder is gone; a process that escaped the group
  // could hold them open, so the wait is bounded.
  const closed = new Promise((resolve) => {
    if (child.stdout.closed && child.stderr.closed) resolve(undefined);
    else child.once('close', () => resolve(undefined));
  });
  /** @type {NodeJS.Timeout|undefined} */
  let graceTimer;
  const grace = new Promise((resolve) => {
    graceTimer = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(undefined);
    }, CLOSE_GRACE_MS);
  });
  try {
    await Promise.race([closed, grace]);
  } finally {
    clearTimeout(graceTimer);
  }
  if (file) await closeStream(file);

  return {
    exitCode: timedOut || aborted ? null : ended.code,
    signal: ended.sig,
    timedOut,
    aborted,
    stdoutTail: out.toString(),
    stderrTail: err.toString(),
  };
}
