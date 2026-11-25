// The init-scanner (design §5.12): reads a repository's tooling so `nyitl
// init` can propose a config. It only reads; DB detection is SPEC-003's.
import { readFile, readdir, stat, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, delimiter } from 'node:path';

/**
 * @typedef {object} ScanResult
 * @property {'npm'|'pnpm'|'yarn'|'bun'|null} packageManager
 * @property {{workspaces: boolean, pnpmWorkspace: boolean, nx: boolean}} monorepo
 * @property {boolean} typescript
 * @property {{test?: string, typecheck?: string}} scripts
 * @property {{tool: 'lefthook'|'husky'|null, commitlint: boolean, tamperWatch: string[]}} hooks
 * @property {string[]} contextFiles
 * @property {{claude: boolean, codex: boolean, agy: boolean, gemini: boolean}} clis
 * @property {{test: string|null, typecheck: string|null}} verify
 * @property {string[]} warnings
 */

/** @typedef {'npm'|'pnpm'|'yarn'|'bun'} PackageManager */

/** @type {[string, PackageManager][]} Lockfiles, the first match wins. */
const LOCKFILES = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['bun.lock', 'bun'], ['package-lock.json', 'npm']];
const LEFTHOOK = ['lefthook.yml', 'lefthook.yaml', '.lefthook.yml', '.lefthook.yaml'];
/** Lefthook reads every one of these local overrides, whichever main config name the repo uses. */
const LEFTHOOK_LOCAL = ['lefthook-local.yml', 'lefthook-local.yaml', '.lefthook-local.yml', '.lefthook-local.yaml'];
const COMMITLINT = /^(commitlint\.config\.[cm]?[jt]s|\.commitlintrc(\.(json|ya?ml|[cm]?[jt]s))?)$/;
const CONTEXT_FILES = ['AGENTS.md', 'CLAUDE.md'];
const TYPECHECK_SCRIPTS = ['typecheck', 'type-check'];

/**
 * How each package manager runs the test script, another script, and a
 * package binary (`bun test` is bun's own runner, not the script).
 * @type {Record<PackageManager, {test: string, run: (script: string) => string, exec: string}>}
 */
const RUNNERS = {
  npm: { test: 'npm test', run: (s) => `npm run ${s}`, exec: 'npx' },
  pnpm: { test: 'pnpm test', run: (s) => `pnpm run ${s}`, exec: 'pnpm' },
  yarn: { test: 'yarn test', run: (s) => `yarn run ${s}`, exec: 'yarn' },
  bun: { test: 'bun run test', run: (s) => `bun run ${s}`, exec: 'bunx' },
};

/** @param {string} path */
async function kindOf(path) {
  try {
    const s = await stat(path);
    return s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other';
  } catch {
    return null;
  }
}

/**
 * True when an executable file `name` is on PATH.
 * @param {string} name
 */
async function onPath(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const path = join(dir, name);
    if ((await kindOf(path)) !== 'file') continue;
    try {
      await access(path, constants.X_OK);
      return true;
    } catch {
      // not executable: keep looking
    }
  }
  return false;
}

/**
 * Scans the repository at `repoRoot`. `hasCommand` replaces the PATH lookup.
 * @param {string} repoRoot
 * @param {{hasCommand?: (name: string) => Promise<boolean>}} [opts]
 * @returns {Promise<ScanResult>}
 */
export async function scanProject(repoRoot, { hasCommand = onPath } = {}) {
  /** @type {string[]} */
  const warnings = [];
  const entries = new Set(await readdir(repoRoot));
  const has = (/** @type {string} */ name) => entries.has(name);

  /** @type {Record<string, any>|null} */
  let pkg = null;
  if (has('package.json')) {
    try {
      const parsed = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) pkg = parsed;
      else {
        warnings.push('package.json is not a JSON object: its scripts were not read');
        pkg = {};
      }
    } catch {
      warnings.push('package.json is not valid JSON: its scripts were not read');
      pkg = {};
    }
  }

  const locks = LOCKFILES.filter(([file]) => has(file));
  /** @type {PackageManager|null} */
  const packageManager = locks[0]?.[1] ?? (pkg ? 'npm' : null);
  if (new Set(locks.map(([, pm]) => pm)).size > 1) warnings.push(`several lockfiles (${locks.map(([f]) => f).join(', ')}): ${packageManager} was chosen`);

  const ws = pkg?.workspaces;
  const workspaces = (Array.isArray(ws) && ws.length > 0) || (Array.isArray(ws?.packages) && ws.packages.length > 0);
  const monorepo = { workspaces, pnpmWorkspace: has('pnpm-workspace.yaml'), nx: has('nx.json') };
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const typescript = has('tsconfig.json') || has('tsconfig.base.json') || 'typescript' in deps;

  const pkgScripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  /** @type {{test?: string, typecheck?: string}} */
  const scripts = {};
  /** A script counts only when it has a command. @param {string} name */
  const present = (name) => typeof pkgScripts[name] === 'string' && pkgScripts[name].trim() !== '';
  if (present('test')) scripts.test = pkgScripts.test;
  const typecheckName = TYPECHECK_SCRIPTS.find(present);
  if (typecheckName) scripts.typecheck = pkgScripts[typecheckName];

  /** @type {string[]} */
  const tamperWatch = [];
  /** @type {'lefthook'|'husky'|null} */
  let tool = null;
  if (LEFTHOOK.some(has)) {
    tool = 'lefthook';
    tamperWatch.push(...LEFTHOOK_LOCAL);
  }
  if ((await kindOf(join(repoRoot, '.husky'))) === 'dir') {
    tool ??= 'husky';
    tamperWatch.push('.husky/_/**');
  }
  const commitlint = [...entries].some((e) => COMMITLINT.test(e)) || Boolean(pkg?.commitlint && typeof pkg.commitlint === 'object');

  /** @type {string[]} */
  const contextFiles = [];
  for (const f of CONTEXT_FILES) if (has(f) && (await kindOf(join(repoRoot, f))) === 'file') contextFiles.push(f);

  const clis = { claude: await hasCommand('claude'), codex: await hasCommand('codex'), agy: await hasCommand('agy'), gemini: await hasCommand('gemini') };

  const runner = RUNNERS[packageManager ?? 'npm'];
  /** @type {string|null} */
  let test = null;
  if (monorepo.nx) {
    test = `${runner.exec} nx affected -t test --base={base}`;
    warnings.push('verify.test uses nx affected: add exclusions such as --exclude=<project> by hand');
  } else if (scripts.test && packageManager) {
    test = runner.test;
  } else {
    warnings.push('no test command was found: set verify.test in nyitl.config.mjs before nyitl run');
  }
  const typecheck = typecheckName && packageManager ? runner.run(typecheckName) : null;

  return {
    packageManager,
    monorepo,
    typescript,
    scripts,
    hooks: { tool, commitlint, tamperWatch },
    contextFiles,
    clis,
    verify: { test, typecheck },
    warnings,
  };
}
