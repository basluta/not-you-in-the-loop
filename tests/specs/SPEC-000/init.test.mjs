import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath, writeFile, mkdir, readFile } from 'node:fs/promises';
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
    assert.deepEqual(r.hooks, { tool: 'lefthook', commitlint: true, tamperWatch: ['lefthook-local.yml'] });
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
    assert.deepEqual(config.tamper.watch, ['lefthook-local.yml']);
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
    const out = { text: '' };
    const sink = new Writable({ write(chunk, _enc, cb) { out.text += String(chunk); cb(); } });
    const stdin = new PassThrough();
    stdin.end();
    const code = await main(['init'], { stdin, stdout: sink, stderr: sink, isTTY: false, cwd: repo.dir });
    assert.equal(code, 0, out.text);
    assert.match(out.text, /created specs\/SPEC-001\.md/);
    assert.match(out.text, /commit the generated files before nyitl run\n$/);
    const plain = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-plain-')));
    try {
      const err = { text: '' };
      const errSink = new Writable({ write(chunk, _enc, cb) { err.text += String(chunk); cb(); } });
      const refused = await main(['init'], { stdin, stdout: errSink, stderr: errSink, isTTY: false, cwd: plain });
      assert.equal(refused, 1);
      assert.match(err.text, /git repository/);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
    assert.equal(await readFile(join(repo.dir, '.gitignore'), 'utf8'), '.nyitl/\n', 'an existing entry is not appended again');
  } finally {
    await repo.cleanup();
  }
});
