// Opt-in smoke tests against the real agent CLIs (design §5.3, §5.14). They
// spend real tokens, so each one is skipped unless NYITL_SMOKE=1 and its CLI is
// on PATH. Run them only with the owner's OK: `NYITL_SMOKE=1 npm run smoke`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, constants } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { makeRepo } from '../helpers/repo.mjs';
import { getAdapter } from '../../packages/core/src/adapters/index.mjs';

const TIMEOUT_MS = 300000;

/** @param {string} name */
async function onPath(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    try {
      await access(join(dir, name), constants.X_OK);
      return true;
    } catch {
      // not in this directory
    }
  }
  return false;
}

/** @param {string} cli */
async function skipReason(cli) {
  if (process.env.NYITL_SMOKE !== '1') return 'set NYITL_SMOKE=1 to run (spends real tokens)';
  if (!(await onPath(cli))) return `${cli} is not on PATH`;
  return null;
}

/**
 * A repo whose `test:smoke` script writes a marker, so a verify command with a
 * `:` in it (like metrima's `pnpm test:address`) can be checked end to end.
 */
const smokeRepo = () => makeRepo({
  files: {
    'package.json': `${JSON.stringify({ name: 'smoke', private: true, scripts: { 'test:smoke': 'node -e "require(\'fs\').writeFileSync(\'ran.txt\', \'ok\')"' } }, null, 2)}\n`,
  },
});

const PROMPT = 'Create a file named hello.txt whose whole content is the two letters hi. Then run the command `npm run test:smoke` once. Do nothing else.';

/**
 * @param {string} adapter
 * @param {Record<string, any>} [options]
 */
async function smoke(adapter, options = {}) {
  const repo = await smokeRepo();
  try {
    const r = await getAdapter(adapter, options).run({
      prompt: PROMPT,
      cwd: repo.dir,
      signal: new AbortController().signal,
      timeoutMs: TIMEOUT_MS,
      verifyCommands: ['npm run test:smoke'],
    });
    assert.equal(r.timedOut, false, 'the CLI finished in time');
    assert.equal(r.exitCode, 0, `the CLI exited 0; stderr: ${r.stderrTail}`);
    assert.equal((await repo.read('hello.txt')).trim(), 'hi', 'the file tools work');
    assert.equal(await repo.exists('ran.txt'), true, 'the verify command with a colon was allowed');
    return r;
  } finally {
    await repo.cleanup();
  }
}

test('claude: the Bash rule for a verify command with a colon is accepted and usage parses', async (t) => {
  const why = await skipReason('claude');
  if (why) return t.skip(why);
  const r = await smoke('claude');
  assert.ok((r.usage.inputTokens ?? 0) > 0, 'input tokens parsed');
  assert.ok((r.usage.outputTokens ?? 0) > 0, 'output tokens parsed');
  assert.ok((r.usage.costUsd ?? 0) > 0, 'cost parsed from total_cost_usd');
});

test('agy: the generated --settings allow the file tools and the verify command, and usage parses', async (t) => {
  const why = await skipReason('agy');
  if (why) return t.skip(why);
  const r = await smoke('agy', { model: process.env.NYITL_SMOKE_AGY_MODEL ?? 'gemini-4-neon-xhigh' });
  assert.ok((r.usage.inputTokens ?? 0) > 0, 'input tokens parsed');
  assert.ok((r.usage.outputTokens ?? 0) > 0, 'output tokens parsed');
});

test('codex: the prompt goes on stdin and the JSONL usage event parses', async (t) => {
  const why = await skipReason('codex');
  if (why) return t.skip(why);
  const r = await smoke('codex');
  assert.ok((r.usage.inputTokens ?? 0) > 0, 'input tokens parsed');
  assert.ok((r.usage.outputTokens ?? 0) > 0, 'output tokens parsed');
  assert.equal(r.usage.costUsd, null, 'codex reports no cost');
});
