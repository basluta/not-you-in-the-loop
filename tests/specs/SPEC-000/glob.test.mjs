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
