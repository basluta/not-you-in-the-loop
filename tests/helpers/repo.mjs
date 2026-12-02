// Temporary git repositories for tests. Importing this module isolates every
// git call in the test process from the developer's global and system config,
// and from git variables set by an enclosing hook, and keeps the developer's
// own nyitl user configuration away from the CLI.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, realpath, writeFile, readFile, mkdir, rm, access } from 'node:fs/promises';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);

const isolation = mkdtempSync(join(tmpdir(), 'nyitl-gitconfig-'));
const emptyConfig = join(isolation, 'gitconfig');
writeFileSync(emptyConfig, '');
process.once('exit', () => rmSync(isolation, { recursive: true, force: true }));
process.env.GIT_CONFIG_GLOBAL = emptyConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_TERMINAL_PROMPT = '0';
// Tests of the user configuration layer clear it in the child's environment.
process.env.NYITL_NO_USER_CONFIG = '1';
for (const v of [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'GIT_COMMON_DIR',
  // An identity or a `-c` setting from the environment would outrank each test repo's own config.
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE', 'EMAIL',
  'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_TEMPLATE_DIR',
  ...Object.keys(process.env).filter((k) => /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)),
]) {
  delete process.env[v];
}

export const TEST_USER = 'Test User';
export const TEST_EMAIL = 'test@example.com';

/**
 * @typedef {object} TestRepo
 * @property {string} dir realpath of the repository root
 * @property {(...args: string[]) => Promise<string>} git runs git in the repo and returns stdout without the trailing newline
 * @property {(path: string, text: string|Buffer) => Promise<void>} write
 * @property {(path: string) => Promise<string>} read
 * @property {(path: string) => Promise<boolean>} exists
 * @property {() => Promise<void>} cleanup
 */

/**
 * @param {string} dir
 * @param {string[]} args
 */
async function gitIn(dir, args) {
  const { stdout } = await run('git', args, { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
  return stdout.replace(/\n$/, '');
}

/**
 * A fresh repository on `main` whose first commit holds `.gitignore` (`.nyitl/`) and `files`.
 * @param {{files?: Record<string, string|Buffer>, commit?: boolean}} [opts] `commit: false` leaves it without commits
 * @returns {Promise<TestRepo>}
 */
export async function makeRepo({ files = {}, commit = true } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-repo-')));
  const repo = {
    dir,
    /** @param {string[]} args */
    git: (...args) => gitIn(dir, args),
    /** @param {string} path @param {string|Buffer} text */
    async write(path, text) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    },
    /** @param {string} path */
    read: (path) => readFile(join(dir, path), 'utf8'),
    /** @param {string} path */
    async exists(path) {
      try {
        await access(join(dir, path));
        return true;
      } catch {
        return false;
      }
    },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
  await repo.git('init', '-q', '-b', 'main');
  await repo.git('config', 'user.name', TEST_USER);
  await repo.git('config', 'user.email', TEST_EMAIL);
  await repo.git('config', 'commit.gpgsign', 'false');
  if (commit) {
    await repo.write('.gitignore', '.nyitl/\n');
    for (const [p, text] of Object.entries(files)) await repo.write(p, text);
    await repo.git('add', '-A');
    await repo.git('commit', '-q', '-m', 'chore: initial commit');
  }
  return repo;
}

export const FAKE_BUILDER = fileURLToPath(new URL('./fake-builder.mjs', import.meta.url));

/**
 * @typedef {TestRepo & {scenarioPath: string, setScenario: (scenario: object) => Promise<void>}} TestProject
 */

/**
 * A committed nyitl project: constitution, specs, GOAL.json and a
 * nyitl.config.mjs whose builder is the fake builder. The scenario file lives
 * outside the repository.
 * @param {{specs: string[], goal?: {id: string, specs: string[], budget?: object, title?: string}, config?: Record<string, unknown>, scenario: object, files?: Record<string, string|Buffer>}} opts
 * @returns {Promise<TestProject>}
 */
export async function makeProject({ specs, goal, config = {}, scenario, files = {} }) {
  const scenarioDir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-scenario-')));
  try {
    return await buildProject(scenarioDir, { specs, goal, config, scenario, files });
  } catch (e) {
    await rm(scenarioDir, { recursive: true, force: true });
    throw e;
  }
}

/**
 * @param {string} scenarioDir
 * @param {{specs: string[], goal?: {id: string, specs: string[], budget?: object, title?: string}, config: Record<string, unknown>, scenario: object, files: Record<string, string|Buffer>}} opts
 * @returns {Promise<TestProject>}
 */
async function buildProject(scenarioDir, { specs, goal, config, scenario, files }) {
  const scenarioPath = join(scenarioDir, 'scenario.json');
  await writeFile(scenarioPath, JSON.stringify(scenario));
  /** @type {Record<string, string|Buffer>} */
  const all = { 'specs/constitution.md': '# Constitution\n\nWrite small, tested changes.\n' };
  const ids = specs.map((text) => {
    const id = /^id: (SPEC-\d{3})$/m.exec(text)?.[1];
    if (!id) throw new Error('makeProject: a spec text has no id line');
    all[`specs/${id}.md`] = text;
    return id;
  });
  all['specs/GOAL.json'] = `${JSON.stringify(goal ?? { id: 'GOAL-test', specs: ids }, null, 2)}\n`;
  const builder = { adapter: 'command', options: { argv: [process.execPath, FAKE_BUILDER, scenarioPath] } };
  all['nyitl.config.mjs'] = `export default ${JSON.stringify({ builder, ...config }, null, 2)};\n`;
  const repo = await makeRepo({ files: { ...all, ...files } });
  return {
    ...repo,
    scenarioPath,
    async setScenario(next) {
      await writeFile(scenarioPath, JSON.stringify(next));
      await rm(`${scenarioPath}.count`, { force: true });
    },
    async cleanup() {
      await repo.cleanup();
      await rm(scenarioDir, { recursive: true, force: true });
    },
  };
}
