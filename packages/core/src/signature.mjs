// Output normalization and failure signatures for stall detection (design §5.8).
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';

/** @typedef {import('./types.mjs').GateResult} GateResult */
/** @typedef {import('./types.mjs').Violation} Violation */

const ESC = String.fromCharCode(27);
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const DURATION = /\d+(\.\d+)?\s?(ms|s)\b/g;
const escapeRe = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TEMP_PATHS = new RegExp(
  [String.raw`(?:/private)?/tmp/\S*`, String.raw`(?:/private)?/var/folders/\S*`, `${escapeRe(tmpdir())}\\S*`].join('|'),
  'g',
);
const KEEP = /error|fail|assert|expected|✖|not ok/i;
const FALLBACK_LINES = 20;

/**
 * Strips what changes between identical failures (colors, timestamps,
 * durations, temp paths) and keeps the error-like lines, or the last 20 lines.
 * @param {string} text
 * @returns {string}
 */
export function normalizeOutput(text) {
  const lines = text
    .replace(ANSI, '')
    .replace(ISO_TIMESTAMP, '')
    .replace(TEMP_PATHS, '')
    .replace(DURATION, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const kept = lines.filter((l) => KEEP.test(l));
  return (kept.length ? kept : lines.slice(-FALLBACK_LINES)).join('\n');
}

/**
 * sha256 of the first failed gate: `gate:exitCode:body`, where body is the
 * sorted violations for scope and verify-side-effects, and the normalized
 * output (or details) otherwise. verify-side-effects outranks test.
 * @param {GateResult[]} gates
 * @param {Violation[]} violations
 * @returns {string|null}
 */
export function failureSignature(gates, violations) {
  const failed = gates.filter((g) => g.status === 'fail');
  if (failed.length === 0) return null;
  let chosen = failed[0];
  const sideEffects = failed.find((g) => g.name === 'verify-side-effects');
  if (chosen.name === 'test' && sideEffects) chosen = sideEffects;
  const body = chosen.name === 'scope' || chosen.name === 'verify-side-effects'
    ? violations.map((v) => `${v.path ?? ''}:${v.rule}`).sort().join('\n')
    : normalizeOutput(chosen.output ? chosen.output : chosen.details);
  return createHash('sha256').update(`${chosen.name}:${chosen.exitCode ?? '-'}:${body}`).digest('hex');
}
