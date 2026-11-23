// Usage parsing and shared helpers for adapters (design §5.3).
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { runProcess } from '../process.mjs';
import { ConfigError } from '../config.mjs';

/** @typedef {import('../types.mjs').Usage} Usage */
/** @typedef {import('../types.mjs').AdapterRunInput} AdapterRunInput */
/** @typedef {import('../process.mjs').ProcessResult} ProcessResult */

/** @returns {Usage} */
export function emptyUsage() {
  return { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null };
}

/**
 * A usage figure: a finite, non-negative number, or null.
 * @param {unknown} v
 * @returns {number|null}
 */
export const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * `options.bypassPermissions`, which must be a real boolean when present.
 * @param {Record<string, any>} options
 * @returns {boolean}
 */
export function bypassOf(options) {
  const v = options.bypassPermissions;
  if (v !== undefined && typeof v !== 'boolean') throw new ConfigError('options.bypassPermissions must be true or false', 'options.bypassPermissions');
  return v === true;
}

/**
 * `options.model` when it is a non-empty string, trimmed; otherwise null.
 * @param {Record<string, any>} options
 * @returns {string|null}
 */
export const modelOf = (options) => (typeof options.model === 'string' && options.model.trim() !== '' ? options.model.trim() : null);

/**
 * A `{"nyitlUsage": {...}}` line, parsed.
 * @param {string} line
 * @returns {Record<string, unknown>|null}
 */
function usageLine(line) {
  const v = tryJson(line);
  const u = v && typeof v === 'object' && !Array.isArray(v) ? v.nyitlUsage : null;
  return u && typeof u === 'object' && !Array.isArray(u) ? u : null;
}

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
  const u = usageLine(lastLine(stdout));
  if (!u) return emptyUsage();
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
  if (i >= 0 && usageLine(lines[i])) return lines.slice(0, i).join('\n') + (i > 0 ? '\n' : '');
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
