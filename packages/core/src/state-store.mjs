// The .nyitl/ layout: state, receipts, run lock, control file and the
// persisted iteration snapshot (design §5.5, §5.8 and §5.9).
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { writeJsonAtomic, readJsonOrNull } from './fs-atomic.mjs';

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
 * `process.kill(pid, 0)`: ESRCH means dead, EPERM means alive but not ours.
 * @param {number} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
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

/**
 * @param {string} path
 * @returns {Promise<{pid: number, startedAt: string}|null>} null when missing or unreadable
 */
async function readLockFile(path) {
  // A lock created with `wx` may still be empty for a moment: read twice before calling it unreadable.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const v = await readJsonOrNull(path);
      if (v && Number.isInteger(v.pid)) return v;
      if (v === null) return null;
    } catch {
      // fall through to the retry
    }
    if (attempt === 0) await sleep(100);
  }
  return null;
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
      const iterations = names
        .filter((n) => /^\d+\.json$/.test(n))
        .map((n) => Number(n.slice(0, -'.json'.length)))
        .sort((a, b) => b - a);
      for (const it of iterations) {
        /** @type {Receipt|null} */
        const r = await readJsonOrNull(join(paths.receipts(spec), receiptName(it)));
        if (r && r.verdict !== 'paused' && r.round === round) return r;
      }
      return null;
    },

    /**
     * Takes `.nyitl/run.lock`. A lock whose PID is dead (or unreadable) is taken over.
     * @returns {Promise<{release: () => Promise<void>, staleTakeover: boolean}>}
     */
    async acquireLock() {
      await mkdir(dir, { recursive: true });
      const content = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`;
      let staleTakeover = false;
      try {
        const fh = await open(paths.lock, 'wx');
        try {
          await fh.writeFile(content);
        } finally {
          await fh.close();
        }
      } catch (e) {
        if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'EEXIST') throw e;
        const held = await readLockFile(paths.lock);
        if (held && isPidAlive(held.pid)) throw new LockHeldError(held.pid);
        await writeJsonAtomic(paths.lock, JSON.parse(content));
        staleTakeover = true;
      }
      return {
        staleTakeover,
        async release() {
          const current = await readLockFile(paths.lock);
          if (current?.pid === process.pid) await rm(paths.lock, { force: true });
        },
      };
    },

    /** @returns {Promise<{pid: number, startedAt: string}|null>} */
    readLock: () => readLockFile(paths.lock),

    /** @param {'pause'} command */
    writeControl: (command) => writeJsonAtomic(paths.control, { command, at: new Date().toISOString() }),

    /**
     * Reads and removes `control.json` in one move, so a command is consumed once.
     * @returns {Promise<{command: string, at: string}|null>}
     */
    async consumeControl() {
      const taken = `${paths.control}.${process.pid}.consumed`;
      try {
        await rename(paths.control, taken);
      } catch (e) {
        if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return null;
        throw e;
      }
      try {
        return await readJsonOrNull(taken);
      } catch {
        return null;
      } finally {
        await rm(taken, { force: true });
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
