// What the commands share: the io they write to, flag values, and how a core
// result reaches the terminal.
import { createPauseController } from '@nyitl/core';

/** @typedef {{stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream, isTTY: boolean, cwd: string}} Io */
/** @typedef {Record<string, string|boolean|(string|boolean)[]|undefined>} Values */
/** @typedef {ReturnType<typeof createPauseController>} PauseController */

/** A command line nyitl cannot parse: exit 1 with the usage. */
export class UsageError extends Error {}

/**
 * A string flag, or undefined when it is absent.
 * @param {Values} values
 * @param {string} flag
 * @returns {string|undefined}
 */
export function stringOption(values, flag) {
  const v = values[flag];
  return typeof v === 'string' ? v : undefined;
}

/**
 * A budget flag as a number; the core checks that it is positive.
 * @param {Values} values
 * @param {'max-iterations'|'max-usd'} flag
 * @returns {number|null}
 */
export function numberOption(values, flag) {
  const raw = values[flag];
  if (raw === undefined) return null;
  const integer = flag === 'max-iterations';
  const n = typeof raw === 'string' && (integer ? /^\d+$/ : /^\d+(\.\d+)?$/).test(raw) ? Number(raw) : NaN;
  if (!(n > 0) || !Number.isFinite(n) || (integer && !Number.isSafeInteger(n))) {
    throw new UsageError(`--${flag} must be a positive ${integer ? 'integer' : 'number'}, not ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * Prints a core result, errors and breakers on stderr, and returns its exit code.
 * @param {Io} io
 * @param {{exitCode: number, message: string}} result
 * @returns {number}
 */
export function report(io, result) {
  if (result.message) (result.exitCode === 1 || result.exitCode === 2 ? io.stderr : io.stdout).write(`${result.message}\n`);
  return result.exitCode;
}

/**
 * Progress lines go to stderr, so stdout carries only results.
 * @param {Io} io
 * @returns {(line: string) => void}
 */
export function logTo(io) {
  return (line) => {
    io.stderr.write(`${line}\n`);
  };
}

/**
 * Runs `fn` with a pause controller that Ctrl-C (SIGINT) triggers: the run
 * stops safely and exits 3 instead of dying mid-iteration.
 * @template T
 * @param {(pause: PauseController) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withSigintPause(fn) {
  const pause = createPauseController();
  const onSigint = () => pause.request();
  process.on('SIGINT', onSigint);
  try {
    return await fn(pause);
  } finally {
    process.off('SIGINT', onSigint);
  }
}
