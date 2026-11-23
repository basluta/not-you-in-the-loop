// The .nyitl/ layout: state, receipts, run lock, control file and the
// persisted iteration snapshot (design §5.5, §5.8 and §5.9).
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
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
 * The state of a lock file. A file created with `wx` may still be empty for a
 * moment, so unparsable content is read twice before it counts as corrupt.
 * I/O errors other than ENOENT propagate.
 * @param {string} path
 * @returns {Promise<{state: 'missing'}|{state: 'corrupt'}|{state: 'valid', lock: LockInfo}>}
 */
async function inspectLock(path) {
  for (let attempt = 0; attempt < 2; attempt++) {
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
    if (v && typeof v === 'object' && isValidPid(v.pid)) return { state: 'valid', lock: v };
    if (attempt === 0) await sleep(100);
  }
  return { state: 'corrupt' };
}

/**
 * Creates `path` exclusively with `content`. False when it already exists.
 * @param {string} path
 * @param {string} content
 */
async function createExclusive(path, content) {
  let fh;
  try {
    fh = await open(path, 'wx');
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'EEXIST') return false;
    throw e;
  }
  try {
    await fh.writeFile(content);
    await fh.sync();
  } catch (e) {
    await fh.close().catch(() => {});
    await rm(path, { force: true }).catch(() => {});
    throw e;
  }
  await fh.close();
  return true;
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
     * Takes `.nyitl/run.lock`. A lock whose PID is dead, or whose content is
     * corrupt, is taken over; concurrent takeovers are serialized by an
     * exclusive `run.lock.takeover` sentinel, so exactly one process wins.
     * @returns {Promise<{release: () => Promise<void>, staleTakeover: boolean}>}
     */
    async acquireLock() {
      await mkdir(dir, { recursive: true });
      const token = randomBytes(8).toString('hex');
      const content = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token })}\n`;
      const sentinel = `${paths.lock}.takeover`;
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
        if (await createExclusive(paths.lock, content)) return handle(false);
        const seen = await inspectLock(paths.lock);
        if (seen.state === 'missing') continue;
        if (seen.state === 'valid' && isPidAlive(seen.lock.pid)) throw new LockHeldError(seen.lock.pid);
        if (!(await createExclusive(sentinel, content))) {
          const other = await inspectLock(sentinel);
          if (other.state === 'valid' && isPidAlive(other.lock.pid)) await sleep(20 + Math.floor(Math.random() * 30));
          else await rm(sentinel, { force: true });
          continue;
        }
        try {
          const again = await inspectLock(paths.lock);
          if (again.state === 'missing') continue;
          if (again.state === 'valid' && isPidAlive(again.lock.pid)) throw new LockHeldError(again.lock.pid);
          await writeFileAtomic(paths.lock, content);
          return handle(true);
        } finally {
          await rm(sentinel, { force: true });
        }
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
