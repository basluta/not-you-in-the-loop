// Opt-in smoke tests against the real agent CLIs (design §5.3, §5.15). They
// spend real tokens, so each one is skipped unless NYITL_SMOKE=1 and its CLI is
// on PATH. Run them only with the owner's OK: `NYITL_SMOKE=1 npm run smoke`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, stat, constants } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { delimiter, join } from 'node:path';
import { makeRepo } from '../helpers/repo.mjs';
import { getAdapter } from '../../packages/core/src/adapters/index.mjs';

const TIMEOUT_MS = 300000;
const SENTINEL = 'SMOKE_OK';

/** True when an executable regular file `name` is on PATH. @param {string} name */
async function onPath(name) {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return true;
    } catch {
      // not here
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
 * A repo whose `test:smoke` script writes the SHA-256 of a per-run nonce, so a
 * passing check proves that the verify command with a `:` in it (like metrima's
 * `pnpm test:address`) really ran: a model with file tools only cannot forge it.
 */
async function smokeRepo() {
  const nonce = randomBytes(16).toString('hex');
  const script = `node -e "const c=require('crypto'),f=require('fs');f.writeFileSync('ran.txt',c.createHash('sha256').update('${nonce}').digest('hex'))"`;
  const repo = await makeRepo({ files: { 'package.json': `${JSON.stringify({ name: 'smoke', private: true, scripts: { 'test:smoke': script } }, null, 2)}\n` } });
  return { repo, digest: createHash('sha256').update(nonce).digest('hex') };
}

const PROMPT = `Create a file named hello.txt whose whole content is the two letters hi. Then run the command \`npm run test:smoke\` once. Then reply with ${SENTINEL} and nothing else.`;

/** @param {import('../../packages/core/src/types.mjs').Usage} usage */
function assertUsageShape(usage) {
  for (const [k, v] of Object.entries(usage)) {
    assert.ok(v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0), `usage.${k} is null or a finite non-negative number: ${v}`);
  }
}

/**
 * @param {string} adapter
 * @param {Record<string, any>} options
 * @param {AbortSignal} signal the test's own signal, so a cancelled run kills the CLI
 */
async function smoke(adapter, options, signal) {
  const { repo, digest } = await smokeRepo();
  try {
    const r = await getAdapter(adapter, options).run({
      prompt: PROMPT,
      cwd: repo.dir,
      signal,
      timeoutMs: TIMEOUT_MS,
      verifyCommands: ['npm run test:smoke'],
    });
    const diag = `\nstderr: ${r.stderrTail}\nstdout: ${r.stdoutTail}\nresultText: ${r.resultText}`;
    assert.equal(r.timedOut, false, `the CLI finished in time${diag}`);
    assert.equal(r.exitCode, 0, `the CLI exited 0${diag}`);
    assert.ok(await repo.exists('hello.txt'), `the file tools work${diag}`);
    assert.equal((await repo.read('hello.txt')).trim(), 'hi', `hello.txt holds hi${diag}`);
    assert.ok(await repo.exists('ran.txt'), `the verify command with a colon was allowed${diag}`);
    assert.equal((await repo.read('ran.txt')).trim(), digest, `ran.txt was written by the verify command itself${diag}`);
    assert.equal(typeof r.resultText, 'string');
    assert.ok(r.resultText.includes(SENTINEL), `resultText holds the final answer${diag}`);
    assert.ok(!/"(session_id|total_cost_usd|usage)"\s*:/.test(r.resultText), `resultText is unwrapped from the envelope${diag}`);
    assertUsageShape(r.usage);
    assert.ok((r.usage.inputTokens ?? 0) > 0, 'input tokens parsed');
    assert.ok((r.usage.outputTokens ?? 0) > 0, 'output tokens parsed');
    return r;
  } finally {
    await repo.cleanup();
  }
}

test('claude: the Bash rule for a verify command with a colon is accepted, and result and usage parse', async (t) => {
  const why = await skipReason('claude');
  if (why) return t.skip(why);
  const r = await smoke('claude', {}, t.signal);
  assert.notEqual(r.usage.cacheTokens, null, 'cache read and creation tokens parsed');
  assert.ok((r.usage.costUsd ?? 0) > 0, 'cost parsed from total_cost_usd');
});

test('agy: the generated --settings allow the file tools and the verify command, and result and usage parse', async (t) => {
  const why = await skipReason('agy');
  if (why) return t.skip(why);
  await smoke('agy', { model: process.env.NYITL_SMOKE_AGY_MODEL ?? 'gemini-4-neon-xhigh' }, t.signal);
});

test('codex: the prompt goes on stdin and the JSONL result and usage events parse', async (t) => {
  const why = await skipReason('codex');
  if (why) return t.skip(why);
  const r = await smoke('codex', {}, t.signal);
  assert.equal(r.usage.costUsd, null, 'codex reports no cost');
});
