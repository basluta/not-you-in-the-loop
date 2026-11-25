import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath, writeFile, mkdir, readFile, symlink, lstat, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { makeRepo } from '../../helpers/repo.mjs';
import { scanProject } from '../../../packages/core/src/init-scanner.mjs';
import { loadConfig } from '../../../packages/core/src/config.mjs';
import { parseSpec } from '../../../packages/core/src/spec-parser.mjs';
import { loadSpecIndex, loadGoal, validateGraph } from '../../../packages/core/src/spec-index.mjs';
import { runInit } from '../../../packages/cli/src/init.mjs';
import { main } from '../../../packages/cli/src/main.mjs';

const none = async () => false;

const LEFTHOOK_LOCAL = ['lefthook-local.yml', 'lefthook-local.yaml', '.lefthook-local.yml', '.lefthook-local.yaml'];

/**
 * A temporary directory holding `files`.
 * @param {Record<string, string>} files
 */
async function fixture(files) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-scan-')));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const GENERATED = ['nyitl.config.mjs', 'specs/constitution.md', 'specs/SPEC-001.md', 'specs/GOAL.json', 'specs/personas/example.md', 'specs/skills/goal-planner.skill.md'];

test('scans a metrima-like pnpm + Nx + lefthook + commitlint repo', async () => {
  const f = await fixture({
    'package.json': JSON.stringify({ name: 'metrima-like', private: true, scripts: { test: 'nx run-many -t test', lint: 'nx run-many -t lint' }, devDependencies: { typescript: '5.6.0', nx: '20.0.0' } }),
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'nx.json': '{}\n',
    'tsconfig.base.json': '{}\n',
    'lefthook.yml': 'pre-commit:\n  commands: {}\n',
    'commitlint.config.mjs': 'export default {};\n',
    'AGENTS.md': '# Rules\n',
  });
  try {
    const r = await scanProject(f.dir, { hasCommand: none });
    assert.equal(r.packageManager, 'pnpm');
    assert.deepEqual(r.monorepo, { workspaces: false, pnpmWorkspace: true, nx: true });
    assert.equal(r.typescript, true);
    assert.deepEqual(r.scripts, { test: 'nx run-many -t test' });
    assert.deepEqual(r.hooks, { tool: 'lefthook', commitlint: true, tamperWatch: LEFTHOOK_LOCAL });
    assert.deepEqual(r.contextFiles, ['AGENTS.md']);
    assert.deepEqual(r.verify, { test: 'pnpm nx affected -t test --base={base}', typecheck: null });
    assert.ok(r.warnings.some((w) => w.includes('add exclusions such as --exclude=<project> by hand')), r.warnings.join('\n'));
  } finally {
    await f.cleanup();
  }
});

test('scans an npm TypeScript repo with a typecheck script', async () => {
  const f = await fixture({
    'package.json': JSON.stringify({ name: 'app', scripts: { test: 'node --test', typecheck: 'tsc --noEmit' } }),
    'package-lock.json': '{}\n',
    'tsconfig.json': '{}\n',
    'CLAUDE.md': '# Claude rules\n',
    'AGENTS.md': '# Agent rules\n',
  });
  try {
    const r = await scanProject(f.dir, { hasCommand: none });
    assert.deepEqual(r, {
      packageManager: 'npm',
      monorepo: { workspaces: false, pnpmWorkspace: false, nx: false },
      typescript: true,
      scripts: { test: 'node --test', typecheck: 'tsc --noEmit' },
      hooks: { tool: null, commitlint: false, tamperWatch: [] },
      contextFiles: ['AGENTS.md', 'CLAUDE.md'],
      clis: { claude: false, codex: false, agy: false, gemini: false },
      verify: { test: 'npm test', typecheck: 'npm run typecheck' },
      warnings: [],
    });
  } finally {
    await f.cleanup();
  }
});

test('husky adds .husky/_/** to tamper.watch', async () => {
  const f = await fixture({
    'package.json': JSON.stringify({ name: 'app', workspaces: ['packages/*'], scripts: { test: 'vitest' } }),
    'yarn.lock': '# yarn\n',
    '.husky/pre-commit': 'npx lint-staged\n',
    '.commitlintrc.json': '{}\n',
  });
  try {
    const r = await scanProject(f.dir, { hasCommand: none });
    assert.deepEqual(r.hooks, { tool: 'husky', commitlint: true, tamperWatch: ['.husky/_/**'] });
    assert.equal(r.packageManager, 'yarn');
    assert.equal(r.monorepo.workspaces, true);
    assert.equal(r.verify.test, 'yarn test');
    assert.equal(r.typescript, false);
  } finally {
    await f.cleanup();
  }
});

test('detects CLIs through the injected lookup', async () => {
  const f = await fixture({});
  try {
    /** @type {string[]} */
    const asked = [];
    const r = await scanProject(f.dir, { hasCommand: async (name) => { asked.push(name); return name === 'claude' || name === 'agy'; } });
    assert.deepEqual(r.clis, { claude: true, codex: false, agy: true, gemini: false });
    assert.deepEqual(asked.sort(), ['agy', 'claude', 'codex', 'gemini']);
    assert.equal(r.packageManager, null);
    assert.deepEqual(r.verify, { test: null, typecheck: null });
    assert.ok(r.warnings.some((w) => /verify\.test/.test(w)), 'a missing test command is reported');
  } finally {
    await f.cleanup();
  }
});

test('init generates every file, appends .nyitl/ once and is idempotent', async () => {
  const repo = await makeRepo({ files: { 'package.json': JSON.stringify({ name: 'app', scripts: { test: 'node --test' } }), 'package-lock.json': '{}\n' } });
  try {
    await writeFile(join(repo.dir, '.gitignore'), 'node_modules/');
    const first = await runInit({ repoRoot: repo.dir, hasCommand: none });
    assert.deepEqual([...first.created].sort(), [...GENERATED, '.gitignore'].sort());
    assert.deepEqual(first.skipped, []);
    assert.equal(first.reminders.at(-1), 'commit the generated files before nyitl run');
    assert.equal(await repo.read('.gitignore'), 'node_modules/\n.nyitl/\n');
    const second = await runInit({ repoRoot: repo.dir, hasCommand: none });
    assert.deepEqual(second.created, []);
    assert.deepEqual([...second.skipped].sort(), [...GENERATED].sort());
    assert.equal(await repo.read('.gitignore'), 'node_modules/\n.nyitl/\n', '.nyitl/ is appended once');
    assert.equal(second.reminders.at(-1), 'commit the generated files before nyitl run');
  } finally {
    await repo.cleanup();
  }
});

test('--force overwrites; --specs-dir relocates', async () => {
  const repo = await makeRepo({ files: { 'nyitl.config.mjs': 'export default {};\n' } });
  try {
    const kept = await runInit({ repoRoot: repo.dir, hasCommand: none });
    assert.ok(kept.skipped.includes('nyitl.config.mjs'));
    assert.equal(await repo.read('nyitl.config.mjs'), 'export default {};\n');
    const forced = await runInit({ repoRoot: repo.dir, force: true, specsDir: 'docs/specs', hasCommand: none });
    assert.ok(forced.created.includes('nyitl.config.mjs'));
    for (const f of GENERATED.filter((g) => g.startsWith('specs/'))) assert.ok(forced.created.includes(f.replace('specs/', 'docs/specs/')), f);
    assert.notEqual(await repo.read('nyitl.config.mjs'), 'export default {};\n');
    const config = await loadConfig(repo.dir);
    assert.equal(config.paths.specs, 'docs/specs');
    assert.equal(config.paths.constitution, 'docs/specs/constitution.md');
    assert.ok(await repo.exists('docs/specs/GOAL.json'));
  } finally {
    await repo.cleanup();
  }
});

test('generated files are valid', async () => {
  const repo = await makeRepo({
    files: {
      'package.json': JSON.stringify({ name: 'app', scripts: { test: 'node --test', typecheck: 'tsc --noEmit' } }),
      'package-lock.json': '{}\n',
      'tsconfig.json': '{}\n',
      'AGENTS.md': '# Agent rules\n\nNever use tabs in this repository.\n',
      'lefthook.yml': 'pre-commit: {}\n',
    },
  });
  try {
    await runInit({ repoRoot: repo.dir, hasCommand: async (name) => name === 'codex' });
    const config = await loadConfig(repo.dir);
    assert.equal(config.builder.adapter, 'codex', 'the first builder CLI found on PATH');
    assert.equal(config.verify.test, 'npm test');
    assert.equal(config.verify.typecheck, 'npm run typecheck');
    assert.deepEqual(config.context.files, ['AGENTS.md']);
    assert.deepEqual(config.tamper.watch, LEFTHOOK_LOCAL);
    const specText = await repo.read('specs/SPEC-001.md');
    const spec = parseSpec(specText);
    assert.equal(spec.frontmatter.status, 'draft');
    assert.match(specText, /^## Human verification\n\n\*\*Objective:\*\* TODO\(human\)$/m);
    const index = await loadSpecIndex(repo.dir, config.paths.specs);
    const goal = await loadGoal(repo.dir, 'specs/GOAL.json');
    validateGraph(index, goal);
    assert.deepEqual(JSON.parse(await repo.read('specs/GOAL.json')), { id: 'GOAL-001', specs: ['SPEC-001'] });
    const constitution = await repo.read('specs/constitution.md');
    assert.match(constitution, /`AGENTS\.md`/);
    assert.ok(!constitution.includes('Never use tabs'), 'context files are referenced, not copied');
    const skill = await repo.read('specs/skills/goal-planner.skill.md');
    assert.match(skill, /EARS/);
    assert.match(skill, /verbatim/);
    assert.match(skill, /TODO\(human\)/);
    assert.match(skill, /never invents?/i);
    assert.match(await repo.read('specs/personas/example.md'), /never records a verdict/i);
  } finally {
    await repo.cleanup();
  }
});

test('nyitl init reports what it created and the reminder', async () => {
  const repo = await makeRepo();
  try {
    assert.equal(await repo.read('.gitignore'), '.nyitl/\n', 'the repo starts with .nyitl/ ignored');
    const out = { text: '' };
    const err = { text: '' };
    const sink = (/** @type {{text: string}} */ buf) => new Writable({ write(chunk, _enc, cb) { buf.text += String(chunk); cb(); } });
    const stdin = new PassThrough();
    stdin.end();
    const code = await main(['init'], { stdin, stdout: sink(out), stderr: sink(err), isTTY: false, cwd: repo.dir });
    assert.equal(code, 0, err.text);
    assert.match(out.text, /created specs\/SPEC-001\.md/);
    assert.match(out.text, /commit the generated files before nyitl run\n$/);
    const plain = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-plain-')));
    try {
      const pOut = { text: '' };
      const pErr = { text: '' };
      const refused = await main(['init'], { stdin, stdout: sink(pOut), stderr: sink(pErr), isTTY: false, cwd: plain });
      assert.equal(refused, 1);
      assert.match(pErr.text, /git repository/);
      assert.equal(pOut.text, '', 'the refusal goes to stderr only');
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
    assert.equal(await readFile(join(repo.dir, '.gitignore'), 'utf8'), '.nyitl/\n', 'an existing entry is not appended again');
  } finally {
    await repo.cleanup();
  }
});

/** @param {string} dir */
async function cli(dir, /** @type {string[]} */ args) {
  const out = { text: '' };
  const err = { text: '' };
  const stdin = new PassThrough();
  stdin.end();
  const sink = (/** @type {{text: string}} */ buf) => new Writable({ write(chunk, _enc, cb) { buf.text += String(chunk); cb(); } });
  const code = await main(args, { stdin, stdout: sink(out), stderr: sink(err), isTTY: false, cwd: dir });
  return { code, out: out.text, err: err.text };
}

test('nyitl init --force --specs-dir goes through the CLI, and a second run keeps every file', async () => {
  const repo = await makeRepo();
  try {
    const first = await cli(repo.dir, ['init', '--specs-dir', 'docs/specs']);
    assert.equal(first.code, 0, first.err);
    assert.ok(await repo.exists('docs/specs/GOAL.json'));
    const again = await cli(repo.dir, ['init', '--specs-dir', 'docs/specs']);
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /kept docs\/specs\/GOAL\.json \(--force overwrites it\)/);
    await writeFile(join(repo.dir, 'docs/specs/GOAL.json'), '{}\n');
    const forced = await cli(repo.dir, ['init', '--force', '--specs-dir', 'docs/specs']);
    assert.equal(forced.code, 0, forced.err);
    assert.match(forced.out, /created docs\/specs\/GOAL\.json/);
    assert.notEqual(await repo.read('docs/specs/GOAL.json'), '{}\n');
    const escape = await cli(repo.dir, ['init', '--specs-dir', '../escape']);
    assert.equal(escape.code, 1);
    assert.match(escape.err, /--specs-dir must be/);
  } finally {
    await repo.cleanup();
  }
});

test('--specs-dir refuses paths that are not plain folders inside the repository', async () => {
  const repo = await makeRepo();
  try {
    for (const dir of ['', '   ', '.', '..', '../x', '/abs', '.git', '.git/specs', '.nyitl', '.nyitl/specs', 'specs/{a,b}', 'specs/*', 'spe?cs', 'specs[1]', ' specs ', 'spe!cs']) {
      await assert.rejects(runInit({ repoRoot: repo.dir, specsDir: dir, hasCommand: none }), /--specs-dir must be/, JSON.stringify(dir));
    }
    assert.equal(await repo.exists('nyitl.config.mjs'), false, 'nothing was written');
  } finally {
    await repo.cleanup();
  }
});

test('init never writes through a symbolic link', async () => {
  const repo = await makeRepo();
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-outside-')));
  try {
    await symlink(join(outside, 'missing.mjs'), join(repo.dir, 'nyitl.config.mjs'));
    const kept = await runInit({ repoRoot: repo.dir, hasCommand: none });
    assert.ok(kept.skipped.includes('nyitl.config.mjs'), 'a broken symlink counts as an existing file');
    assert.equal(await repo.exists('../' + outside.split('/').pop() + '/missing.mjs'), false);
    await writeFile(join(outside, 'target.txt'), 'outside\n');
    await rm(join(repo.dir, 'nyitl.config.mjs'));
    await symlink(join(outside, 'target.txt'), join(repo.dir, 'nyitl.config.mjs'));
    await runInit({ repoRoot: repo.dir, force: true, hasCommand: none });
    assert.equal(await readFile(join(outside, 'target.txt'), 'utf8'), 'outside\n', 'the link target is untouched');
    assert.equal((await lstat(join(repo.dir, 'nyitl.config.mjs'))).isSymbolicLink(), false, 'the link was replaced by a file');
    await assert.rejects(readFile(join(outside, 'missing.mjs')), /ENOENT/);
  } finally {
    await repo.cleanup();
    await rm(outside, { recursive: true, force: true });
  }
});

test('init creates .gitignore when there is none, and leading spaces do not count as an entry', async () => {
  const repo = await makeRepo();
  try {
    await repo.git('rm', '-q', '.gitignore');
    await repo.git('commit', '-q', '-m', 'chore: drop gitignore');
    const r = await runInit({ repoRoot: repo.dir, hasCommand: none });
    assert.ok(r.created.includes('.gitignore'));
    assert.equal(await repo.read('.gitignore'), '.nyitl/\n');
    await writeFile(join(repo.dir, '.gitignore'), ' .nyitl/\n');
    await runInit({ repoRoot: repo.dir, hasCommand: none });
    assert.equal(await repo.read('.gitignore'), ' .nyitl/\n.nyitl/\n', 'a leading space makes a different pattern');
    await writeFile(join(repo.dir, '.gitignore'), 'node_modules/\n.nyitl/   \n');
    await runInit({ repoRoot: repo.dir, hasCommand: none });
    assert.equal(await repo.read('.gitignore'), 'node_modules/\n.nyitl/   \n', 'trailing spaces are ignored by git');
  } finally {
    await repo.cleanup();
  }
});

test('scanProject fails on a repository root it cannot read', async () => {
  await assert.rejects(scanProject(join(tmpdir(), `nyitl-missing-${process.pid}-${Date.now()}`), { hasCommand: none }), /ENOENT/);
});

test('lefthook under any of its config names watches every local override file', async () => {
  for (const name of ['lefthook.yaml', '.lefthook.yml', '.lefthook.yaml']) {
    const f = await fixture({ [name]: 'pre-commit: {}\n' });
    try {
      const r = await scanProject(f.dir, { hasCommand: none });
      assert.deepEqual(r.hooks.tamperWatch, LEFTHOOK_LOCAL, name);
    } finally {
      await f.cleanup();
    }
  }
});

test('bun lockfiles select bun, which runs the test script with bun run', async () => {
  for (const lock of ['bun.lockb', 'bun.lock']) {
    const f = await fixture({ 'package.json': JSON.stringify({ name: 'app', scripts: { test: 'bun test' } }), [lock]: '' });
    try {
      const r = await scanProject(f.dir, { hasCommand: none });
      assert.equal(r.packageManager, 'bun', lock);
      assert.equal(r.verify.test, 'bun run test', lock);
    } finally {
      await f.cleanup();
    }
  }
});

test('package.json problems and conflicting lockfiles are warnings', async () => {
  const cases = [
    [{ 'package.json': '{ not json' }, /package\.json is not valid JSON/],
    [{ 'package.json': '[]' }, /package\.json is not a JSON object/],
    [{ 'package.json': '{}', 'pnpm-lock.yaml': '', 'package-lock.json': '{}' }, /several lockfiles \(pnpm-lock\.yaml, package-lock\.json\): pnpm was chosen/],
  ];
  for (const [files, warning] of /** @type {[Record<string, string>, RegExp][]} */ (cases)) {
    const f = await fixture(files);
    try {
      const r = await scanProject(f.dir, { hasCommand: none });
      assert.ok(r.warnings.some((w) => warning.test(w)), `${warning}: ${r.warnings.join(' | ')}`);
    } finally {
      await f.cleanup();
    }
  }
});

test('blank scripts and empty workspaces or commitlint fields count as absent', async () => {
  const f = await fixture({
    'package.json': JSON.stringify({ name: 'app', scripts: { test: '   ', typecheck: '', 'type-check': 'tsc --noEmit' }, workspaces: [], commitlint: null }),
    'package-lock.json': '{}\n',
  });
  try {
    const r = await scanProject(f.dir, { hasCommand: none });
    assert.deepEqual(r.scripts, { typecheck: 'tsc --noEmit' });
    assert.deepEqual(r.verify, { test: null, typecheck: 'npm run type-check' });
    assert.equal(r.monorepo.workspaces, false);
    assert.equal(r.hooks.commitlint, false);
  } finally {
    await f.cleanup();
  }
  const g = await fixture({ 'package.json': JSON.stringify({ name: 'app', workspaces: { packages: ['packages/*'] }, commitlint: { extends: ['@commitlint/config-conventional'] } }) });
  try {
    const r = await scanProject(g.dir, { hasCommand: none });
    assert.equal(r.monorepo.workspaces, true);
    assert.equal(r.hooks.commitlint, true);
  } finally {
    await g.cleanup();
  }
});

test('the default CLI lookup finds executable files on PATH only', async () => {
  const bin = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-path-')));
  const f = await fixture({});
  const saved = process.env.PATH;
  try {
    await writeFile(join(bin, 'claude'), '#!/bin/sh\n');
    await chmod(join(bin, 'claude'), 0o755);
    await writeFile(join(bin, 'codex'), '#!/bin/sh\n');
    await chmod(join(bin, 'codex'), 0o644);
    await mkdir(join(bin, 'agy'));
    process.env.PATH = bin;
    const r = await scanProject(f.dir);
    assert.deepEqual(r.clis, { claude: true, codex: false, agy: false, gemini: false });
  } finally {
    process.env.PATH = saved;
    await f.cleanup();
    await rm(bin, { recursive: true, force: true });
  }
});

test('an agy builder gets a model, so the generated config runs', async () => {
  const repo = await makeRepo({ files: { 'package.json': JSON.stringify({ name: 'app', scripts: { test: 'node --test' } }), 'package-lock.json': '{}\n' } });
  try {
    const r = await runInit({ repoRoot: repo.dir, hasCommand: async (name) => name === 'agy' });
    const config = await loadConfig(repo.dir);
    assert.equal(config.builder.adapter, 'agy');
    assert.equal(config.builder.options?.model, 'gemini-4-neon-xhigh');
    const { getAdapter } = await import('../../../packages/core/src/adapters/index.mjs');
    assert.doesNotThrow(() => getAdapter('agy', config.builder.options));
    assert.ok(r.reminders.some((l) => l.includes('builder.options.model')), r.reminders.join('\n'));
  } finally {
    await repo.cleanup();
  }
});

test('init replaces a symlinked .gitignore instead of writing through it', async () => {
  const repo = await makeRepo();
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-outside-')));
  try {
    await writeFile(join(outside, 'ignore'), 'node_modules/\n');
    await rm(join(repo.dir, '.gitignore'));
    await symlink(join(outside, 'ignore'), join(repo.dir, '.gitignore'));
    await runInit({ repoRoot: repo.dir, hasCommand: none });
    assert.equal(await readFile(join(outside, 'ignore'), 'utf8'), 'node_modules/\n', 'the link target is untouched');
    assert.equal((await lstat(join(repo.dir, '.gitignore'))).isSymbolicLink(), false);
    assert.equal(await repo.read('.gitignore'), 'node_modules/\n.nyitl/\n');
  } finally {
    await repo.cleanup();
    await rm(outside, { recursive: true, force: true });
  }
});
