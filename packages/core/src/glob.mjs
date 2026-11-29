// Internal glob matcher (design §5.1, "Glob semantics"). It is a security
// control, so the syntax is deliberately small: `*`, `?` and `**` only.

export class GlobError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'GlobError';
  }
}

/** @type {Map<string, RegExp>} */
const cache = new Map();

const CACHE_MAX = 1024;

/**
 * Accepts only canonical repo-relative paths: no leading `/`, no drive letter,
 * and no empty, `.` or `..` segments.
 * @param {unknown} p
 * @param {string} what
 * @returns {asserts p is string}
 */
function checkRelative(p, what) {
  if (typeof p !== 'string' || p === '') throw new GlobError(`a ${what} must be a non-empty string`);
  // A drive letter needs a separator after the colon: `a:b` is a valid POSIX file name.
  if (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) throw new GlobError(`absolute ${what} is not allowed: ${p}`);
  for (const seg of p.split('/')) {
    if (seg === '..') throw new GlobError(`'..' is not allowed in a ${what}: ${p}`);
    if (seg === '' || seg === '.') throw new GlobError(`a ${what} must be canonical (no '//', './' or trailing '/'): ${p}`);
  }
}

/**
 * Throws a GlobError when the pattern is not canonical and relative, or uses
 * backslashes or braces.
 * @param {string} pattern
 */
export function validatePattern(pattern) {
  checkRelative(pattern, 'pattern');
  if (pattern.includes('\\')) throw new GlobError(`backslashes are not allowed in glob patterns: ${pattern}`);
  if (/[{}]/.test(pattern)) throw new GlobError(`braces are not supported in glob patterns: ${pattern}`);
}

/**
 * @param {string} pattern
 * @param {boolean} caseInsensitive
 * @returns {RegExp}
 */
function compile(pattern, caseInsensitive) {
  // A non-string must not reach the cache, where its text could hit a valid entry.
  if (typeof pattern !== 'string') validatePattern(pattern);
  const key = `${caseInsensitive ? 'i' : 's'}:${pattern}`;
  const hit = cache.get(key);
  if (hit) return hit;
  validatePattern(pattern);
  // Adjacent `**` segments and runs of `*` add nothing but backtracking.
  const segments = pattern.split('/').filter((seg, i, all) => !(seg === '**' && all[i - 1] === '**'));
  let src = '';
  segments.forEach((seg, i) => {
    const last = i === segments.length - 1;
    if (seg === '**') {
      src += last ? '.*' : '(?:.*/)?';
      return;
    }
    for (const ch of seg.replace(/\*+/g, '*')) {
      if (ch === '*') src += '[^/]*';
      else if (ch === '?') src += '[^/]';
      else src += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    if (!last) src += '/';
  });
  // `s`: names may contain newlines; `u`: `?` is one code point.
  const re = new RegExp(`^${src}$`, caseInsensitive ? 'isu' : 'su');
  if (cache.size >= CACHE_MAX) cache.delete(/** @type {string} */ (cache.keys().next().value));
  cache.set(key, re);
  return re;
}

/**
 * True when the repo-relative path matches at least one pattern.
 * @param {string[]} patterns
 * @param {string} path
 * @param {{caseInsensitive?: boolean}} [opts]
 * @returns {boolean}
 */
export function matchAny(patterns, path, opts = {}) {
  checkRelative(path, 'path');
  const ci = Boolean(opts.caseInsensitive);
  const compiled = patterns.map((p) => compile(p, ci));
  return compiled.some((re) => re.test(path));
}
