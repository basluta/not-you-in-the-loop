// `nyitl init` (design §5.12): writes the project files from the templates,
// filled from a scan of the repository. It never overwrites a file without
// `force`, and adds `.nyitl/` to .gitignore once.
import { readFile, lstat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { scanProject, writeFileAtomic } from '@nyitl/core';
import { UsageError } from './options.mjs';

const TEMPLATES = new URL('../templates/', import.meta.url);
const BUILDERS = /** @type {const} */ (['claude', 'codex', 'agy']);
/** agy needs an explicit model; this is the Gemini model nyitl's own auditor uses. */
const AGY_MODEL = 'gemini-4-neon-xhigh';

/**
 * True when anything sits at `path`, a broken symbolic link included; only a
 * missing entry is false.
 * @param {string} path
 */
async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * `--specs-dir` as a clean repository-relative path.
 * @param {string} dir
 * @returns {string}
 */
function specsPath(dir) {
  const p = posix.normalize(dir.replaceAll('\\', '/')).replace(/\/+$/, '');
  const first = p.split('/')[0];
  // The same rules as paths.specs in loadConfig: no surrounding spaces, no glob or escape characters.
  if (dir.trim() === '' || dir !== dir.trim() || p === '.' || p.startsWith('/') || first === '..' || first === '.git' || first === '.nyitl' || /[*?[\]{}!\\]/.test(p)) {
    throw new UsageError(`--specs-dir must be a path inside the repository, not ${JSON.stringify(dir)}`);
  }
  return p;
}

/**
 * Replaces every `{{name}}`; a placeholder without a value is a template bug.
 * @param {string} text
 * @param {Record<string, string>} values
 */
function fill(text, values) {
  return text.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`template placeholder {{${name}}} has no value`);
    return values[name];
  });
}

/**
 * Appends `.nyitl/` to .gitignore unless an entry already ignores it.
 * @param {string} repoRoot
 * @returns {Promise<boolean>} true when the file changed
 */
async function ensureIgnored(repoRoot) {
  const path = join(repoRoot, '.gitignore');
  const text = await readFile(path, 'utf8').catch((e) => {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return '';
    throw e;
  });
  // Git ignores unescaped trailing spaces in a pattern, never leading ones.
  const lines = text.split(/\r?\n/).map((l) => l.replace(/(?<!\\) +$/, ''));
  if (lines.some((l) => ['.nyitl', '.nyitl/', '/.nyitl', '/.nyitl/'].includes(l))) return false;
  await writeFileAtomic(path, `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}.nyitl/\n`);
  return true;
}

/**
 * @param {{repoRoot: string, force?: boolean, specsDir?: string, hasCommand?: (name: string) => Promise<boolean>}} args
 *   `hasCommand` replaces the PATH lookup of the AI CLIs.
 * @returns {Promise<{created: string[], skipped: string[], reminders: string[]}>}
 */
export async function runInit({ repoRoot, force = false, specsDir = 'specs', hasCommand }) {
  const specs = specsPath(specsDir);
  const scan = await scanProject(repoRoot, hasCommand ? { hasCommand } : {});
  const builder = BUILDERS.find((name) => scan.clis[name]);
  const j = JSON.stringify;
  const values = {
    builder: j(builder ?? 'claude'),
    builderOptions: builder === 'agy' ? `, options: { model: ${j(AGY_MODEL)} }` : '',
    specs: j(specs),
    contextFiles: j(scan.contextFiles),
    tamperWatch: j(scan.hooks.tamperWatch),
    verify: [
      scan.verify.test ? `    test: ${j(scan.verify.test)},` : '    // test: no test command was found; set one before nyitl run',
      scan.verify.typecheck ? `    typecheck: ${j(scan.verify.typecheck)},` : '    // typecheck: optional, and none was found',
    ].join('\n'),
    projectRules: scan.contextFiles.length
      ? `Follow the project's own rules in ${scan.contextFiles.map((f) => `\`${f}\``).join(' and ')}. nyitl adds them to every prompt (\`context.files\` in \`nyitl.config.mjs\`), so they are referenced here, not copied.`
      : 'This repository has no agent rule files (`AGENTS.md`, `CLAUDE.md`) yet: write its rules here.',
  };
  /** @type {[string, string][]} target, template */
  const files = [
    ['nyitl.config.mjs', 'nyitl.config.mjs.tpl'],
    [`${specs}/constitution.md`, 'constitution.md'],
    [`${specs}/SPEC-001.md`, 'SPEC-001.md'],
    [`${specs}/GOAL.json`, 'GOAL.json'],
    [`${specs}/personas/example.md`, 'personas/example.md'],
    [`${specs}/skills/goal-planner.skill.md`, 'skills/goal-planner.skill.md'],
  ];
  /** @type {string[]} */
  const created = [];
  /** @type {string[]} */
  const skipped = [];
  for (const [target, template] of files) {
    const path = join(repoRoot, target);
    if (!force && (await exists(path))) {
      skipped.push(target);
      continue;
    }
    const text = fill(await readFile(new URL(template, TEMPLATES), 'utf8'), values);
    // A temp file renamed into place replaces a symbolic link instead of writing through it.
    await writeFileAtomic(path, text);
    created.push(target);
  }
  if (await ensureIgnored(repoRoot)) created.push('.gitignore');

  const reminders = [...scan.warnings];
  if (builder === 'agy') reminders.push(`the agy builder runs ${AGY_MODEL}: change builder.options.model in nyitl.config.mjs if your account uses another model`);
  if (!builder) reminders.push('no builder CLI (claude, codex or agy) was found on PATH: install one, or set builder.adapter in nyitl.config.mjs');
  reminders.push(`${specs}/SPEC-001.md is a draft: write its requirements, its scope and, in your own words, its human verification objective before setting it ready`);
  reminders.push('commit the generated files before nyitl run');
  return { created, skipped, reminders };
}
