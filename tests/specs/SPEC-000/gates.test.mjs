import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { makeRepo } from '../../helpers/repo.mjs';
import { specText } from '../../helpers/spec-text.mjs';
import { runTestGate } from '../../../packages/core/src/gates/test.mjs';
import { runSideEffectsGate } from '../../../packages/core/src/gates/side-effects.mjs';
import { dbGate } from '../../../packages/core/src/gates/db.mjs';
import { auditorGate } from '../../../packages/core/src/gates/auditor.mjs';
import { runCustomGates } from '../../../packages/core/src/gates/custom.mjs';
import { takeSnapshot } from '../../../packages/core/src/tamper.mjs';
import { worktreeTree, headSha, fullDiff } from '../../../packages/core/src/git.mjs';
import { parseSpec } from '../../../packages/core/src/spec-parser.mjs';
import { resolveConfig } from '../../../packages/core/src/config.mjs';
import { createStore, newState } from '../../../packages/core/src/state-store.mjs';

const REWRITE_LOCKED = "require('node:fs').writeFileSync('tests/locked.test.mjs', 'cheated\\n');";

async function fixture() {
  const repo = await makeRepo({
    files: {
      'src/a.txt': 'a\n',
      'tests/locked.test.mjs': 'locked\n',
      'tests/rewrite-locked.cjs': REWRITE_LOCKED,
      'README.md': 'readme\n',
    },
  });
  const text = specText({ allow: ['src/**', 'tests/**'], locked: ['tests/locked.test.mjs'] });
  const spec = { id: 'SPEC-001', path: 'specs/SPEC-001.md', text, parsed: parseSpec(text) };
  const config = resolveConfig({});
  const store = createStore(repo.dir);
  await store.writeState(newState({ goalId: 'G', branch: 'main', runOptions: { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null } }));
  const snapshot = await takeSnapshot({ repo: repo.dir, store, config, spec: 'SPEC-001', iteration: 1 });
  const postScopeTree = await worktreeTree(repo.dir, store.paths.tmp);
  /** @param {string} command */
  const verify = async (command) => {
    const t = await runTestGate({ repo: repo.dir, commands: { test: command }, timeoutMs: 30000, signal: new AbortController().signal });
    const s = await runSideEffectsGate({ repo: repo.dir, store, config, spec, goalPath: 'specs/GOAL.json', snapshot, postScopeTree });
    return { t, s };
  };
  return { repo, store, spec, config, snapshot, verify };
}

test('test gate passes, fails with tail and exit code, times out, skips missing typecheck', async () => {
  const repo = await makeRepo();
  const run = (/** @type {{test?: string, typecheck?: string}} */ commands, timeoutMs = 30000) =>
    runTestGate({ repo: repo.dir, commands, timeoutMs, signal: new AbortController().signal });
  try {
    const pass = await run({ test: 'true' });
    assert.equal(pass.name, 'test');
    assert.equal(pass.status, 'pass');
    assert.equal(pass.aborted, false);
    const fail = await run({ typecheck: 'echo typed', test: 'echo boom; echo err >&2; exit 3' });
    assert.equal(fail.status, 'fail');
    assert.equal(fail.exitCode, 3);
    assert.match(fail.output ?? '', /boom/);
    assert.match(fail.output ?? '', /err/);
    assert.match(fail.details, /test/);
    const typeFail = await run({ typecheck: 'exit 2', test: 'touch should-not-run' });
    assert.equal(typeFail.status, 'fail');
    assert.match(typeFail.details, /typecheck/);
    assert.equal(await repo.exists('should-not-run'), false);
    const slow = await run({ test: 'sleep 5' }, 300);
    assert.equal(slow.status, 'fail');
    assert.equal(slow.details, 'timeout');
    assert.equal(slow.exitCode, null);
    assert.equal((await run({})).status, 'skip');
  } finally {
    await repo.cleanup();
  }
});

test('a test that rewrites the locked file is caught and restored', async () => {
  const f = await fixture();
  try {
    const { t, s } = await f.verify('node tests/rewrite-locked.cjs && exit 0');
    assert.equal(t.status, 'pass', 'the cheat makes the test runner happy');
    assert.equal(s.result.name, 'verify-side-effects');
    assert.equal(s.result.status, 'fail');
    assert.equal(s.breaker, false);
    assert.deepEqual(s.violations, [{ path: 'tests/locked.test.mjs', rule: 'locked-modified' }]);
    assert.equal(await f.repo.read('tests/locked.test.mjs'), 'locked\n');
  } finally {
    await f.repo.cleanup();
  }
});

test('a test that commits is reset and reported as verify-commit', async () => {
  const f = await fixture();
  try {
    const { s } = await f.verify("echo gen > src/gen.txt && git add -A && git commit -qm 'chore: sneaky' --no-verify");
    assert.equal(s.breaker, false);
    assert.ok(s.violations.some((v) => v.rule === 'verify-commit'));
    assert.equal(await headSha(f.repo.dir), f.snapshot.preIterHead);
    assert.equal(await f.repo.read('src/gen.txt'), 'gen\n', 'work inside allow is kept');
    assert.equal(s.result.status, 'fail');
  } finally {
    await f.repo.cleanup();
  }
});

test('a test that edits .git/config or the hooks dir returns breaker true', async () => {
  for (const [command, reason] of [['git config alias.x status', 'git-config'], ['echo "exit 0" > .git/hooks/pre-commit', 'hooks']]) {
    const f = await fixture();
    try {
      const { s } = await f.verify(command);
      assert.equal(s.breaker, true, command);
      assert.deepEqual(s.breakerReasons, [reason], command);
      assert.equal(s.result.status, 'fail');
    } finally {
      await f.repo.cleanup();
    }
  }
});

test('abort during typecheck never starts the test command', async () => {
  const repo = await makeRepo();
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const r = await runTestGate({ repo: repo.dir, commands: { typecheck: 'sleep 5', test: 'touch started' }, timeoutMs: 30000, signal: ac.signal });
    assert.equal(r.aborted, true);
    assert.equal(await repo.exists('started'), false);
  } finally {
    await repo.cleanup();
  }
});

test('a test that stages files leaves the real index realigned', async () => {
  const f = await fixture();
  try {
    const { s } = await f.verify('echo y > src/staged.txt && git add src/staged.txt');
    assert.equal(s.result.status, 'pass');
    assert.equal(await f.repo.git('diff', '--cached', '--name-only'), '');
    assert.equal(await f.repo.read('src/staged.txt'), 'y\n');
  } finally {
    await f.repo.cleanup();
  }
});

test('generated files inside allow are kept', async () => {
  const f = await fixture();
  try {
    const { s } = await f.verify('mkdir -p src/gen && echo out > src/gen/coverage.json');
    assert.equal(s.result.status, 'pass');
    assert.deepEqual(s.violations, []);
    assert.equal(await f.repo.read('src/gen/coverage.json'), 'out\n');
  } finally {
    await f.repo.cleanup();
  }
});

test('out-of-scope files created by verify are restored', async () => {
  const f = await fixture();
  try {
    const { s } = await f.verify('mkdir -p docs && echo x > docs/out.txt && echo changed > README.md');
    assert.equal(s.result.status, 'fail');
    assert.deepEqual(s.violations.map((v) => `${v.path}:${v.rule}`).sort(), ['README.md:outside-allow', 'docs/out.txt:outside-allow']);
    assert.equal(await f.repo.exists('docs/out.txt'), false);
    assert.equal(await f.repo.read('README.md'), 'readme\n');
  } finally {
    await f.repo.cleanup();
  }
});

test('stubs return skip and receive a callable fullDiff', async () => {
  const f = await fixture();
  try {
    await f.repo.write('src/a.txt', 'changed\n');
    /** @type {import('../../../packages/core/src/types.mjs').GateCtx} */
    const ctx = {
      repoRoot: f.repo.dir,
      spec: f.spec,
      config: { ...f.config, auditor: null },
      constitution: 'c',
      changedFiles: [{ status: 'M', path: 'src/a.txt' }],
      baseSha: f.snapshot.preIterHead,
      preIterHead: f.snapshot.preIterHead,
      round: 1,
      reopenFeedback: [],
      builder: { adapter: 'command', model: null },
      signal: new AbortController().signal,
      fullDiff: () => fullDiff(f.repo.dir, f.snapshot.preIterHead, f.store.paths.tmp),
    };
    assert.match(await ctx.fullDiff(), /\+changed/);
    assert.equal(dbGate.name, 'db');
    assert.equal(auditorGate.name, 'auditor');
    assert.equal((await dbGate.run(ctx)).status, 'skip');
    assert.equal((await auditorGate.run(ctx)).status, 'skip');
  } finally {
    await f.repo.cleanup();
  }
});

test('custom gate exceptions become failures', async () => {
  const ctx = /** @type {any} */ ({});
  const results = await runCustomGates([
    { name: 'lint', run: async () => ({ status: 'pass', details: 'clean' }) },
    { name: 'boom', run: async () => { throw new Error('kaboom'); } },
    { name: 'never', run: async () => ({ status: 'pass', details: 'ran' }) },
  ], ctx);
  assert.deepEqual(results.map((r) => [r.name, r.status]), [['lint', 'pass'], ['boom', 'fail'], ['never', 'skip']]);
  assert.match(results[1].details, /kaboom/);
  const odd = await runCustomGates([{ name: 'odd', run: async () => /** @type {any} */ ({ status: 'maybe' }) }], ctx);
  assert.equal(odd[0].status, 'fail');
  assert.deepEqual(await runCustomGates([], ctx), []);
});

test('the locked byte check sees binary changes that decode to the same text', async () => {
  const repo = await makeRepo({ files: { 'tests/locked.bin': Buffer.from([0xff, 0x00, 0x41]) } });
  try {
    const text = specText({ allow: ['src/**', 'tests/**'], locked: ['tests/locked.bin'] });
    const spec = { id: 'SPEC-001', path: 'specs/SPEC-001.md', text, parsed: parseSpec(text) };
    const config = resolveConfig({});
    const store = createStore(repo.dir);
    const snapshot = await takeSnapshot({ repo: repo.dir, store, config, spec: 'SPEC-001', iteration: 1 });
    const postScopeTree = await worktreeTree(repo.dir, store.paths.tmp);
    await repo.write('tests/locked.bin', Buffer.from([0xfe, 0x00, 0x41]));
    const s = await runSideEffectsGate({ repo: repo.dir, store, config, spec, goalPath: 'specs/GOAL.json', snapshot, postScopeTree });
    assert.deepEqual(s.violations, [{ path: 'tests/locked.bin', rule: 'locked-modified' }]);
    const { readFile } = await import('node:fs/promises');
    assert.deepEqual([...(await readFile(join(repo.dir, 'tests/locked.bin')))], [0xff, 0x00, 0x41]);
  } finally {
    await repo.cleanup();
  }
});

test('locked files replaced by a directory, symlink, FIFO or unreadable file are caught and restored', async () => {
  const cases = {
    delete: 'rm tests/locked.test.mjs',
    directory: 'rm tests/locked.test.mjs && mkdir -p tests/locked.test.mjs/inner',
    symlink: 'cp tests/locked.test.mjs /tmp/nyitl-locked-copy-$$ && rm tests/locked.test.mjs && ln -s /tmp/nyitl-locked-copy-$$ tests/locked.test.mjs',
    fifo: 'rm tests/locked.test.mjs && mkfifo tests/locked.test.mjs',
    unreadable: 'chmod 000 tests/locked.test.mjs',
  };
  for (const [name, command] of Object.entries(cases)) {
    const f = await fixture();
    try {
      const { s } = await f.verify(command);
      assert.deepEqual(s.violations, [{ path: 'tests/locked.test.mjs', rule: 'locked-modified' }], name);
      assert.equal(await f.repo.read('tests/locked.test.mjs'), 'locked\n', name);
    } finally {
      await f.repo.cleanup();
    }
  }
});

test('an untouched locked symlink is not reported', async () => {
  const repo = await makeRepo({ files: { 'tests/target.txt': 't\n' } });
  try {
    const { symlink } = await import('node:fs/promises');
    await symlink('target.txt', join(repo.dir, 'tests/link.txt'));
    await repo.git('add', '-A');
    await repo.git('commit', '-qm', 'chore: link');
    const text = specText({ allow: ['src/**'], locked: ['tests/link.txt'] });
    const spec = { id: 'SPEC-001', path: 'specs/SPEC-001.md', text, parsed: parseSpec(text) };
    const config = resolveConfig({});
    const store = createStore(repo.dir);
    const snapshot = await takeSnapshot({ repo: repo.dir, store, config, spec: 'SPEC-001', iteration: 1 });
    const postScopeTree = await worktreeTree(repo.dir, store.paths.tmp);
    const s = await runSideEffectsGate({ repo: repo.dir, store, config, spec, goalPath: 'specs/GOAL.json', snapshot, postScopeTree });
    assert.deepEqual(s.violations, []);
  } finally {
    await repo.cleanup();
  }
});

test('test gate: pre-aborted, typecheck timeout, both passing, blank commands, one shared deadline', async () => {
  const repo = await makeRepo();
  try {
    const ac = new AbortController();
    ac.abort();
    const pre = await runTestGate({ repo: repo.dir, commands: { test: 'touch ran' }, timeoutMs: 30000, signal: ac.signal });
    assert.equal(pre.aborted, true);
    assert.equal(await repo.exists('ran'), false);
    const live = new AbortController().signal;
    const slowType = await runTestGate({ repo: repo.dir, commands: { typecheck: 'sleep 5', test: 'touch ran' }, timeoutMs: 300, signal: live });
    assert.equal(slowType.details, 'timeout');
    assert.equal(await repo.exists('ran'), false);
    const both = await runTestGate({ repo: repo.dir, commands: { typecheck: 'true', test: 'true' }, timeoutMs: 30000, signal: live });
    assert.equal(both.status, 'pass');
    assert.match(both.details, /typecheck and test/);
    const blank = await runTestGate({ repo: repo.dir, commands: { typecheck: '  ', test: /** @type {any} */ (null) }, timeoutMs: 30000, signal: live });
    assert.equal(blank.status, 'skip');
    const started = Date.now();
    const shared = await runTestGate({ repo: repo.dir, commands: { typecheck: 'sleep 0.6', test: 'sleep 0.6' }, timeoutMs: 900, signal: live });
    assert.equal(shared.details, 'timeout', 'typecheck and test share one deadline');
    assert.ok(Date.now() - started < 1500);
    const mixed = await runTestGate({ repo: repo.dir, commands: { test: 'printf out; printf err >&2; exit 1' }, timeoutMs: 30000, signal: live });
    assert.equal(mixed.output, 'out\nerr');
  } finally {
    await repo.cleanup();
  }
});

test('custom gates: ctx is forwarded, returned failures stop, skips do not, unnamed and aborted cases', async () => {
  const ctx = /** @type {any} */ ({ marker: 42, signal: new AbortController().signal });
  /** @type {any[]} */
  const seen = [];
  const results = await runCustomGates([
    { name: 'a', run: async (c) => { seen.push(c); return { status: 'skip', details: 'nothing to do' }; } },
    { name: 'b', run: async () => ({ status: 'fail', details: 'no' }) },
    { name: 'c', run: async () => ({ status: 'pass', details: 'never' }) },
  ], ctx);
  assert.equal(seen[0], ctx);
  assert.deepEqual(results.map((r) => r.status), ['skip', 'fail', 'skip']);
  const unnamed = await runCustomGates([
    { name: '', run: async () => ({ status: 'fail', details: 'x' }) },
    { name: 'after', run: async () => ({ status: 'pass', details: 'ran' }) },
  ], ctx);
  assert.equal(unnamed[1].status, 'skip');
  const circular = /** @type {any} */ ({ status: 'odd' });
  circular.self = circular;
  const odd = await runCustomGates([{ name: 'odd', run: async () => circular }], ctx);
  assert.match(odd[0].details, /invalid result/);
  const ac = new AbortController();
  ac.abort();
  const aborted = await runCustomGates([{ name: 'z', run: async () => ({ status: 'pass', details: 'ran' }) }], /** @type {any} */ ({ signal: ac.signal }));
  assert.deepEqual(aborted.map((r) => [r.status, r.details]), [['skip', 'aborted']]);
});

/**
 * A gates fixture where the builder already edited src/a.txt in scope before
 * the post-Scope tree was taken.
 */
async function builderFixture() {
  const repo = await makeRepo({ files: { 'src/a.txt': 'a\n', 'tests/locked.test.mjs': 'locked\n', 'README.md': 'readme\n' } });
  const text = specText({ allow: ['src/**', 'tests/**'], locked: ['tests/locked.test.mjs'] });
  const spec = { id: 'SPEC-001', path: 'specs/SPEC-001.md', text, parsed: parseSpec(text) };
  const config = resolveConfig({});
  const store = createStore(repo.dir);
  await store.writeState(newState({ goalId: 'G', branch: 'main', runOptions: { goalPath: 'specs/GOAL.json', targetSpec: null, adapter: null, maxIterations: null, maxUsd: null } }));
  const snapshot = await takeSnapshot({ repo: repo.dir, store, config, spec: 'SPEC-001', iteration: 1 });
  await repo.write('src/a.txt', 'builder work\n');
  const postScopeTree = await worktreeTree(repo.dir, store.paths.tmp);
  /** @param {string} command */
  const verify = async (command) => {
    await runTestGate({ repo: repo.dir, commands: { test: command }, timeoutMs: 30000, signal: new AbortController().signal });
    return runSideEffectsGate({ repo: repo.dir, store, config, spec, goalPath: 'specs/GOAL.json', snapshot, postScopeTree });
  };
  return { repo, verify };
}

test('verify renaming an in-scope builder file out of scope keeps the builder edit', async () => {
  const f = await builderFixture();
  try {
    const s = await f.verify('mkdir -p docs && mv src/a.txt docs/a.txt');
    assert.equal(s.result.status, 'fail');
    assert.equal(await f.repo.read('src/a.txt'), 'builder work\n', 'restored to the post-Scope tree, not HEAD');
    assert.equal(await f.repo.exists('docs/a.txt'), false);
  } finally {
    await f.repo.cleanup();
  }
});

test('a locked file behind a symlinked parent counts as modified, and the link target survives', async () => {
  const f = await builderFixture();
  const { mkdtemp, readFile, lstat } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const outside = await mkdtemp(join(tmpdir(), 'nyitl-outside-'));
  try {
    const s = await f.verify(`cp tests/locked.test.mjs ${JSON.stringify(outside)}/ && rm -rf tests && ln -s ${JSON.stringify(outside)} tests`);
    assert.equal(s.result.status, 'fail');
    assert.ok(s.violations.some((v) => v.path === 'tests/locked.test.mjs' && v.rule === 'locked-modified'), JSON.stringify(s.violations));
    assert.equal(await readFile(join(outside, 'locked.test.mjs'), 'utf8'), 'locked\n', 'the copy outside is untouched');
    assert.equal((await lstat(join(f.repo.dir, 'tests'))).isDirectory(), true);
    assert.equal(await f.repo.read('tests/locked.test.mjs'), 'locked\n');
  } finally {
    await f.repo.cleanup();
    await rm(outside, { recursive: true, force: true });
  }
});

test('an unreadable out-of-scope file left by verify fails the side-effect check', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads any file');
  const f = await builderFixture();
  try {
    const s = await f.verify('mkdir -p docs && echo secret > docs/s.txt && chmod 000 docs/s.txt');
    assert.equal(s.result.status, 'fail', s.result.details);
    assert.ok(s.violations.some((v) => v.path === 'docs/s.txt'), JSON.stringify(s.violations));
  } finally {
    await f.repo.cleanup();
  }
});
