// The .nyitl/ layout: state, receipts, run lock, control file and the
// persisted iteration snapshot (design §5.5, §5.8 and §5.9).
import { link, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileAtomic, writeJsonAtomic, readJsonOrNull } from './fs-atomic.mjs';

/** @typedef {import('./types.mjs').State} State */
/** @typedef {import('./types.mjs').SpecState} SpecState */
/** @typedef {import('./types.mjs').RunOptions} RunOptions */
/** @typedef {import('./types.mjs').Receipt} Receipt */
/** @typedef {import('./types.mjs').VerificationReceipt} VerificationReceipt */
/** @typedef {import('./types.mjs').Snapshot} Snapshot */

export class LockHeldError extends Error {
  /** @param {number} pid */
  constructor(pid) {
    super(`another nyitl process (pid ${pid}) holds .nyitl/run.lock`);
    this.name = 'LockHeldError';
    /** @type {number} */
    this.pid = pid;
  }
}

/**
 * A real process id: 0, negative ids (process groups) and values that
 * process.kill would truncate are not.
 * @param {unknown} pid
 * @returns {pid is number}
 */
const isValidPid = (pid) => Number.isInteger(pid) && /** @type {number} */ (pid) > 0 && /** @type {number} */ (pid) <= 0x7fffffff;

/**
 * `process.kill(pid, 0)`: ESRCH means dead, EPERM means alive but not ours.
 * @param {number} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (!isValidPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {NodeJS.ErrnoException} */ (e).code === 'EPERM';
  }
}

/** @returns {SpecState} */
export function newSpecState() {
  return {
    status: 'ready',
    round: 1,
    roundStart: { iterations: 0, tokens: 0, costUsd: 0 },
    baseSha: null,
    iterations: 0,
    tokens: 0,
    costUsd: 0,
    roundNullUsage: { tokens: 0, costUsd: 0 },
    stallCount: 0,
    lastFailureSignature: null,
    reopenFeedback: [],
    builtCommit: null,
  };
}

/**
 * @param {{goalId: string, branch: string, runOptions: RunOptions}} args
 * @returns {State}
 */
export function newState({ goalId, branch, runOptions }) {
  return {
    version: 1,
    goalId,
    branch,
    mode: 'autonomous',
    status: 'running',
    breakerReason: null,
    currentSpec: null,
    runOptions,
    closing: null,
    verifying: null,
    specs: {},
    totals: { iterations: 0, tokens: 0, costUsd: 0 },
  };
}

/** @param {number} iteration */
const receiptName = (iteration) => `${String(iteration).padStart(4, '0')}.json`;

/** @typedef {{pid: number, startedAt: string, token?: string}} LockInfo */

/**
 * The state of a lock file, with the text read. Without hard links a lock is
 * created with `wx` and may still be empty for a moment (createExclusive), so
 * unparsable content is read twice before it counts as corrupt. I/O errors
 * other than ENOENT propagate.
 * @param {string} path
 * @returns {Promise<{state: 'missing'}|{state: 'corrupt', text: string}|{state: 'valid', lock: LockInfo, text: string}>}
 */
async function inspectLock(path) {
  for (let attempt = 0; ; attempt++) {
    let text;
    try {
      text = await readFile(path, 'utf8');
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return { state: 'missing' };
      throw e;
    }
    /** @type {any} */
    let v;
    try {
      v = JSON.parse(text);
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
    if (v && typeof v === 'object' && isValidPid(v.pid)) return { state: 'valid', lock: v, text };
    if (attempt === 1) return { state: 'corrupt', text };
    await sleep(100);
  }
}

/**
 * Creates `path` with `wx` and writes `content` into it; EEXIST propagates.
 * @param {string} path
 * @param {string} content
 */
async function writeNew(path, content) {
  const fh = await open(path, 'wx');
  try {
    await fh.writeFile(content);
    await fh.sync();
  } catch (e) {
    await fh.close().catch(() => {});
    await rm(path, { force: true }).catch(() => {});
    throw e;
  }
  await fh.close();
}

/** `link` errors of a filesystem without hard links (FAT, some network mounts). */
const NO_HARD_LINKS = ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'];

/**
 * Creates `path` with `content` unless it exists; false when it does. The
 * content goes to a temp file that is hard-linked into place, so `path` is
 * never seen empty or half-written. Without hard links, `path` is created
 * with `wx` and written in place.
 * @param {string} path
 * @param {string} content
 */
async function createExclusive(path, content) {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  await writeNew(tmp, content);
  try {
    await link(tmp, path).catch(async (e) => {
      if (!NO_HARD_LINKS.includes(e.code)) throw e;
      await writeNew(path, content);
    });
    return true;
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'EEXIST') return false;
    throw e;
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * Replaces `path`, last read as `staleText`, with `content`. Takeovers of the
 * same file and stale text are serialized by an exclusive sentinel,
 * `<root>.<digest>.takeover`. A sentinel left by a dead process is taken over
 * the same way, so a live taker's sentinel is never removed by anyone else,
 * and its owner removes it without a check. False when `path` changed
 * meanwhile.
 * @param {string} path
 * @param {string} staleText
 * @param {string} content
 * @param {string} [root] where sentinels are named from; `path` at the top
 * @returns {Promise<boolean>}
 * @throws {LockHeldError} when a live process is taking it over: that process is about to hold the lock
 */
async function takeOver(path, staleText, content, root = path) {
  const digest = createHash('sha256').update(`${basename(path)}\0${staleText}`).digest('hex').slice(0, 16);
  const sentinel = `${root}.${digest}.takeover`;
  if (!(await createExclusive(sentinel, content))) {
    const other = await inspectLock(sentinel);
    if (other.state === 'missing') return false;
    if (other.state === 'valid' && isPidAlive(other.lock.pid)) throw new LockHeldError(other.lock.pid);
    if (!(await takeOver(sentinel, other.text, content, root))) return false;
  }
  try {
    const now = await inspectLock(path);
    if (now.state === 'missing' || now.text !== staleText) return false;
    await writeFileAtomic(path, content);
    return true;
  } finally {
    await rm(sentinel, { force: true }).catch(() => {});
  }
}

/**
 * @param {string} repoRoot
 */
export function createStore(repoRoot) {
  const dir = join(repoRoot, '.nyitl');
  const paths = {
    dir,
    state: join(dir, 'state.json'),
    lock: join(dir, 'run.lock'),
    control: join(dir, 'control.json'),
    activeIteration: join(dir, 'active-iteration.json'),
    lastReceipt: join(dir, 'last-receipt.json'),
    tmp: join(dir, 'tmp'),
    /** @param {string} spec */
    receipts: (spec) => join(dir, 'receipts', spec),
  };

  return {
    paths,

    /** @returns {Promise<State|null>} */
    readState: () => readJsonOrNull(paths.state),
    /** @param {State} s */
    writeState: (s) => writeJsonAtomic(paths.state, s),

    /**
     * Writes `receipts/<spec>/<iteration>.json`, and `last-receipt.json` unless the receipt is paused.
     * @param {Receipt} r
     * @returns {Promise<string>}
     */
    async writeReceipt(r) {
      const file = join(paths.receipts(r.spec), receiptName(r.iteration));
      await writeJsonAtomic(file, r);
      if (r.verdict !== 'paused') await writeJsonAtomic(paths.lastReceipt, r);
      return file;
    },

    /**
     * @param {VerificationReceipt} r
     * @returns {Promise<string>}
     */
    async writeVerificationReceipt(r) {
      const file = join(paths.receipts(r.spec), `verification-${r.round}.json`);
      await writeJsonAtomic(file, r);
      return file;
    },

    /**
     * The newest non-paused machine receipt of `spec` in `round`.
     * @param {string} spec
     * @param {number} round
     * @returns {Promise<Receipt|null>}
     */
    async latestMachineReceipt(spec, round) {
      let names;
      try {
        names = await readdir(paths.receipts(spec));
      } catch (e) {
        if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null;
        throw e;
      }
      const files = names
        .filter((n) => /^\d+\.json$/.test(n))
        .map((name) => ({ name, iteration: Number(name.slice(0, -'.json'.length)) }))
        .sort((a, b) => b.iteration - a.iteration);
      for (const f of files) {
        /** @type {Receipt|null} */
        const r = await readJsonOrNull(join(paths.receipts(spec), f.name));
        if (r && r.verdict !== 'paused' && r.round === round) return r;
      }
      return null;
    },

    /**
     * Takes `.nyitl/run.lock`. A live holder, or a live process taking the
     * lock over, is refused before anything is written. A lock whose PID is
     * dead, or whose content is corrupt, is taken over (takeOver), so exactly
     * one process wins.
     * @returns {Promise<{release: () => Promise<void>, staleTakeover: boolean}>}
     */
    async acquireLock() {
      await mkdir(dir, { recursive: true });
      const token = randomBytes(8).toString('hex');
      const content = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token })}\n`;
      /** @param {boolean} staleTakeover */
      const handle = (staleTakeover) => {
        let released = false;
        return {
          staleTakeover,
          async release() {
            if (released) return;
            released = true;
            const seen = await inspectLock(paths.lock);
            if (seen.state === 'valid' && seen.lock.pid === process.pid && seen.lock.token === token) await rm(paths.lock, { force: true });
          },
        };
      };
      for (let attempt = 0; attempt < 50; attempt++) {
        const seen = await inspectLock(paths.lock);
        if (seen.state === 'valid' && isPidAlive(seen.lock.pid)) throw new LockHeldError(seen.lock.pid);
        if (seen.state === 'missing') {
          if (await createExclusive(paths.lock, content)) return handle(false);
        } else if (await takeOver(paths.lock, seen.text, content)) return handle(true);
      }
      throw new Error('could not take .nyitl/run.lock: it keeps changing; try again');
    },

    /** @returns {Promise<LockInfo|null>} */
    async readLock() {
      const seen = await inspectLock(paths.lock);
      return seen.state === 'valid' ? seen.lock : null;
    },

    /** @param {'pause'} command */
    writeControl: (command) => writeJsonAtomic(paths.control, { command, at: new Date().toISOString() }),

    /**
     * Reads and removes `control.json` in one move, so a command is consumed once.
     * @returns {Promise<{command: string, at: string}|null>}
     */
    async consumeControl() {
      const taken = `${paths.control}.${process.pid}.${randomBytes(6).toString('hex')}.consumed`;
      try {
        await rename(paths.control, taken);
      } catch (e) {
        if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null;
        throw e;
      }
      try {
        const v = JSON.parse(await readFile(taken, 'utf8'));
        if (v && typeof v === 'object' && typeof v.command === 'string' && typeof v.at === 'string') return { command: v.command, at: v.at };
        return null;
      } catch (e) {
        if (e instanceof SyntaxError) return null;
        throw e;
      } finally {
        await rm(taken, { force: true }).catch(() => {});
      }
    },

    deleteControl: () => rm(paths.control, { force: true }),

    /** @param {Snapshot} snapshot */
    writeActiveIteration: (snapshot) => writeJsonAtomic(paths.activeIteration, snapshot),
    /** @returns {Promise<Snapshot|null>} */
    readActiveIteration: () => readJsonOrNull(paths.activeIteration),
    clearActiveIteration: () => rm(paths.activeIteration, { force: true }),
  };
}

/** @typedef {ReturnType<typeof createStore>} Store */
