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

/**
 * @param {string} p
 * @param {string} what
 */
function checkRelative(p, what) {
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) throw new GlobError(`absolute ${what} is not allowed: ${p}`);
  if (p.split('/').includes('..')) throw new GlobError(`'..' is not allowed in a ${what}: ${p}`);
}

/**
 * Throws a GlobError when the pattern is absolute, climbs with `..` or uses braces.
 * @param {string} pattern
 */
export function validatePattern(pattern) {
  if (typeof pattern !== 'string' || pattern === '') throw new GlobError('a glob pattern must be a non-empty string');
  checkRelative(pattern, 'pattern');
  if (/[{}]/.test(pattern)) throw new GlobError(`braces are not supported in glob patterns: ${pattern}`);
}

/**
 * @param {string} pattern
 * @param {boolean} caseInsensitive
 * @returns {RegExp}
 */
function compile(pattern, caseInsensitive) {
  const key = `${caseInsensitive ? 'i' : 's'}:${pattern}`;
  const hit = cache.get(key);
  if (hit) return hit;
  validatePattern(pattern);
  const segments = pattern.split('/');
  let src = '';
  segments.forEach((seg, i) => {
    const last = i === segments.length - 1;
    if (seg === '**') {
      src += last ? '.*' : '(?:.*/)?';
      return;
    }
    for (const ch of seg) {
      if (ch === '*') src += '[^/]*';
      else if (ch === '?') src += '[^/]';
      else src += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    if (!last) src += '/';
  });
  const re = new RegExp(`^${src}$`, caseInsensitive ? 'i' : '');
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
  return patterns.some((p) => compile(p, ci).test(path));
}
