import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchAny, validatePattern, GlobError } from '../../../packages/core/src/glob.mjs';

test('** matches zero or more whole segments', () => {
  assert.equal(matchAny(['a/**/b.mjs'], 'a/b.mjs'), true);
  assert.equal(matchAny(['a/**/b.mjs'], 'a/x/y/b.mjs'), true);
  assert.equal(matchAny(['a/**'], 'a/x/y'), true);
  assert.equal(matchAny(['**/b.mjs'], 'b.mjs'), true);
  assert.equal(matchAny(['a/**/b.mjs'], 'ab.mjs'), false);
  assert.equal(matchAny(['a/**'], 'ab/c'), false);
});

test('* and ? never cross /', () => {
  assert.equal(matchAny(['src/*.mjs'], 'src/a/b.mjs'), false);
  assert.equal(matchAny(['src/*.mjs'], 'src/b.mjs'), true);
  assert.equal(matchAny(['a?c'], 'a/c'), false);
  assert.equal(matchAny(['a?c'], 'abc'), true);
});

test('dotfiles match like other files', () => {
  assert.equal(matchAny(['.nyitl/**'], '.nyitl/state.json'), true);
  assert.equal(matchAny(['**'], '.env'), true);
  assert.equal(matchAny(['*'], '.env'), true);
});

test('regex metacharacters are literal', () => {
  assert.equal(matchAny(['a+b(1).mjs'], 'a+b(1).mjs'), true);
  assert.equal(matchAny(['a+b(1).mjs'], 'aab1.mjs'), false);
  assert.equal(matchAny(['a.mjs'], 'aXmjs'), false);
  assert.equal(matchAny(['^a$|b'], 'b'), false);
});

test('rejects absolute, parent and brace patterns', () => {
  assert.throws(() => validatePattern('/abs'), GlobError);
  assert.throws(() => validatePattern('../x'), GlobError);
  assert.throws(() => validatePattern('a/../x'), GlobError);
  assert.throws(() => validatePattern('a/{b,c}'), (e) => e instanceof GlobError && /braces/.test(e.message));
  assert.throws(() => matchAny(['a/{b,c}'], 'a/b'), GlobError);
  assert.doesNotThrow(() => validatePattern('src/**/*.mjs'));
});

test('rejects absolute and parent paths', () => {
  assert.throws(() => matchAny(['**'], '/etc/passwd'), GlobError);
  assert.throws(() => matchAny(['**'], 'a/../b'), GlobError);
  assert.throws(() => matchAny(['**'], '..'), GlobError);
});

test('matches when any pattern matches', () => {
  assert.equal(matchAny(['x/**', 'src/**'], 'src/a.mjs'), true);
  assert.equal(matchAny([], 'src/a.mjs'), false);
});

test('case-sensitive unless asked', () => {
  assert.equal(matchAny(['Src/**'], 'src/a'), false);
  assert.equal(matchAny(['Src/**'], 'src/a', { caseInsensitive: true }), true);
});

test('** and * match newlines and astral characters inside names', () => {
  assert.equal(matchAny(['.nyitl/**'], '.nyitl/a\nb'), true);
  assert.equal(matchAny(['specs/**'], 'specs/x\ny.md'), true);
  assert.equal(matchAny(['a/**/b'], 'a/x\ny/b'), true);
  assert.equal(matchAny(['**'], 'a\u2028b'), true);
  assert.equal(matchAny(['?'], '🚀'), true);
  assert.equal(matchAny(['??'], '🚀'), false);
});

test('** inside a segment acts like * and never crosses /', () => {
  assert.equal(matchAny(['a**b'], 'axb'), true);
  assert.equal(matchAny(['a**b'], 'a/b'), false);
  assert.equal(matchAny(['a/**b'], 'a/x/b'), false);
  assert.equal(matchAny(['**/b.mjs'], 'x/y/b.mjs'), true);
  assert.equal(matchAny(['**/b.mjs'], 'xb.mjs'), false);
  assert.equal(matchAny(['a/**'], 'a'), false);
});

test('brackets are literal, not character classes', () => {
  assert.equal(matchAny(['a[0-9].mjs'], 'a[0-9].mjs'), true);
  assert.equal(matchAny(['a[0-9].mjs'], 'a5.mjs'), false);
});

test('rejects non-canonical and backslash patterns', () => {
  for (const p of ['', './specs/**', 'specs/./a.md', 'specs//a.md', 'specs/', 'a\\b', '\\abs', '..\\x']) {
    assert.throws(() => validatePattern(p), GlobError, JSON.stringify(p));
  }
  assert.doesNotThrow(() => validatePattern('a..b.mjs'));
  assert.doesNotThrow(() => validatePattern('..env'));
});

test('rejects empty, non-string and non-canonical paths', () => {
  for (const p of ['', './AGENTS.md', 'specs/./a.md', 'specs//a.md', 'AGENTS.md/']) {
    assert.throws(() => matchAny(['**'], p), GlobError, JSON.stringify(p));
  }
  assert.throws(() => matchAny(['**'], /** @type {any} */ (3)), GlobError);
  assert.equal(matchAny(['**'], 'a..b.mjs'), true);
  assert.equal(matchAny(['*'], 'back\\slash'), true);
});

test('every pattern is validated, even after a match', () => {
  assert.throws(() => matchAny(['src/**', 'a/{b,c}'], 'src/a.mjs'), GlobError);
  assert.throws(() => matchAny(['**', '../x'], 'a'), GlobError);
});

test('repeated wildcards do not backtrack catastrophically', () => {
  const started = Date.now();
  assert.equal(matchAny(['*'.repeat(40) + 'b'], 'a'.repeat(40)), false);
  assert.equal(matchAny([Array(30).fill('**').join('/') + '/z'], 'a/'.repeat(30) + 'y'), false);
  assert.ok(Date.now() - started < 1000);
});

test('case-sensitive matching is unaffected by an earlier case-insensitive call', () => {
  assert.equal(matchAny(['Docs/**'], 'docs/a', { caseInsensitive: true }), true);
  assert.equal(matchAny(['Docs/**'], 'docs/a'), false);
});

test('a POSIX file name with a colon after one letter is a path, a drive letter is not', async () => {
  const { matchAny, validatePattern, GlobError } = await import('../../../packages/core/src/glob.mjs');
  assert.equal(matchAny(['src/**'], 'a:b'), false);
  assert.equal(matchAny(['*'], 'c:notes.txt'), true);
  assert.throws(() => validatePattern('C:/foo'), GlobError);
  assert.throws(() => validatePattern('C:\\foo'), GlobError);
});

test('a non-string pattern is refused even after the same text was compiled', () => {
  assert.equal(matchAny(['123'], '123'), true);
  assert.throws(() => matchAny([/** @type {any} */ (123)], '123'), GlobError);
});
