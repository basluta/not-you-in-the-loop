// `nyitl init [--force] [--specs-dir <p>]` (design §5.12).
import { repoRootOf } from '@nyitl/core';
import { runInit } from '../init.mjs';
import { stringOption } from '../options.mjs';

/**
 * @param {import('../options.mjs').Values} values
 * @param {import('../options.mjs').Io} io
 * @returns {Promise<number>}
 */
export async function initCommand(values, io) {
  const repo = await repoRootOf(io.cwd);
  if (!repo) {
    io.stderr.write('nyitl init must run inside a git repository: run git init first\n');
    return 1;
  }
  const r = await runInit({ repoRoot: repo, force: values.force === true, specsDir: stringOption(values, 'specs-dir') });
  for (const f of r.created) io.stdout.write(`created ${f}\n`);
  for (const f of r.skipped) io.stdout.write(`kept ${f} (--force overwrites it)\n`);
  for (const line of r.reminders) io.stdout.write(`${line}\n`);
  return 0;
}
