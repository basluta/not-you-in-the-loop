// Usage parsing and shared helpers for adapters (design §5.3).
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { runProcess } from '../process.mjs';

/** @typedef {import('../types.mjs').Usage} Usage */
/** @typedef {import('../types.mjs').AdapterRunInput} AdapterRunInput */
/** @typedef {import('../process.mjs').ProcessResult} ProcessResult */

/** @returns {Usage} */
export function emptyUsage() {
  return { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null };
}

/**
 * @param {unknown} v
 * @returns {number|null}
 */
export const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * The sum of the known token fields, or null when none is known.
 * @param {Usage} u
 * @returns {number|null}
 */
export function totalTokens(u) {
  const known = [u.inputTokens, u.outputTokens, u.cacheTokens].filter((v) => v !== null);
  return known.length ? known.reduce((a, b) => /** @type {number} */ (a) + /** @type {number} */ (b), 0) : null;
}

/**
 * @param {string} text
 * @returns {any|null}
 */
export function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** @param {string} stdout */
const lastLine = (stdout) => stdout.split('\n').filter((l) => l.trim() !== '').pop() ?? '';

/**
 * Usage reported by a `command` builder as its last stdout line:
 * `{"nyitlUsage": {inputTokens, outputTokens, cacheTokens, costUsd}}`.
 * @param {string} stdout
 * @returns {Usage}
 */
export function parseNyitlUsage(stdout) {
  const v = tryJson(lastLine(stdout));
  const u = v && typeof v === 'object' ? v.nyitlUsage : null;
  if (!u || typeof u !== 'object') return emptyUsage();
  return { inputTokens: num(u.inputTokens), outputTokens: num(u.outputTokens), cacheTokens: num(u.cacheTokens), costUsd: num(u.costUsd) };
}

/**
 * `stdout` without a trailing nyitlUsage line.
 * @param {string} stdout
 */
export function stripNyitlUsage(stdout) {
  const lines = stdout.split('\n');
  let i = lines.length - 1;
  while (i >= 0 && lines[i].trim() === '') i--;
  if (i >= 0 && tryJson(lines[i])?.nyitlUsage !== undefined) return lines.slice(0, i).join('\n') + (i > 0 ? '\n' : '');
  return stdout;
}

/**
 * A unique path under `<cwd>/.nyitl/tmp/`.
 * @param {string} cwd
 * @param {string} prefix
 */
export const tmpFile = (cwd, prefix) => join(cwd, '.nyitl', 'tmp', `${prefix}-${process.pid}-${randomBytes(6).toString('hex')}`);

/**
 * Runs a CLI whose full stdout is needed (a JSON envelope or a JSONL stream):
 * stdout is streamed to a temp file under `.nyitl/tmp/`, read back, and deleted.
 * @param {string[]} argv
 * @param {AdapterRunInput} input
 * @param {string} stdin
 * @returns {Promise<{proc: ProcessResult, stdout: string}>}
 */
export async function runCaptured(argv, input, stdin) {
  const file = tmpFile(input.cwd, 'stdout');
  try {
    const proc = await runProcess(argv, { cwd: input.cwd, input: stdin, signal: input.signal, timeoutMs: input.timeoutMs, stdoutFile: file });
    let stdout = '';
    try {
      stdout = await readFile(file, 'utf8');
    } catch {
      stdout = proc.stdoutTail;
    }
    return { proc, stdout };
  } finally {
    await rm(file, { force: true });
  }
}
