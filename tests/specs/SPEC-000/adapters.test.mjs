import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath, readFile, readdir, writeFile, chmod, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getAdapter, emptyUsage, totalTokens, parseNyitlUsage, claudeArgv, parseClaudeUsage,
  codexArgv, parseCodexUsage, agyArgv, parseAgyUsage,
} from '../../../packages/core/src/adapters/index.mjs';
import { ConfigError } from '../../../packages/core/src/config.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/adapters/', import.meta.url));
const node = process.execPath;

/** @param {(dir: string) => Promise<void>} fn */
async function inTempDir(fn) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-adapter-')));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** @param {string} cwd @param {string} prompt */
const input = (cwd, prompt) => ({ prompt, cwd, signal: new AbortController().signal, timeoutMs: 30000, verifyCommands: [] });

/**
 * Puts an executable named `name` (a node script) first on PATH while `fn` runs.
 * @param {string} name
 * @param {string} script
 * @param {(dir: string) => Promise<void>} fn
 */
async function withFakeBinary(name, script, fn) {
  await inTempDir(async (dir) => {
    const bin = join(dir, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, name), `#!${node}\n${script}\n`);
    await chmod(join(bin, name), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      await fn(dir);
    } finally {
      process.env.PATH = saved;
    }
  });
}

test('command adapter passes the prompt by stdin or by a temp file that is removed', async () => {
  await inTempDir(async (cwd) => {
    const echo = "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write('stdin:'+s))";
    const viaStdin = await getAdapter('command', { argv: [node, '-e', echo] }).run(input(cwd, 'hello prompt'));
    assert.equal(viaStdin.exitCode, 0);
    assert.equal(viaStdin.stdoutTail, 'stdin:hello prompt');
    assert.equal(viaStdin.resultText, 'stdin:hello prompt');

    const cat = "const f=process.argv[1];process.stdout.write(f+'|'+require('fs').readFileSync(f,'utf8'))";
    const viaFile = await getAdapter('command', { argv: [node, '-e', cat, '{promptFile}'] }).run(input(cwd, 'file prompt'));
    const [file, content] = viaFile.stdoutTail.split('|');
    assert.equal(content, 'file prompt');
    assert.ok(file.startsWith(join(cwd, '.nyitl', 'tmp')));
    assert.equal(existsSync(file), false);
    assert.deepEqual(await readdir(join(cwd, '.nyitl', 'tmp')), []);
  });
});

test('command adapter never uses a shell', async () => {
  await inTempDir(async (cwd) => {
    const r = await getAdapter('command', { argv: ['echo', '; touch pwned', '$(touch pwned2)'] }).run(input(cwd, ''));
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdoutTail, '; touch pwned $(touch pwned2)\n');
    assert.equal(existsSync(join(cwd, 'pwned')), false);
    assert.equal(existsSync(join(cwd, 'pwned2')), false);
    assert.throws(() => getAdapter('command', {}), ConfigError);
    assert.throws(() => getAdapter('command', { argv: [] }), ConfigError);
  });
});

test('parses the nyitlUsage line; missing usage is all null', async () => {
  const u = parseNyitlUsage('work done\n{"nyitlUsage":{"inputTokens":10,"outputTokens":5,"costUsd":0.25}}\n');
  assert.deepEqual(u, { inputTokens: 10, outputTokens: 5, cacheTokens: null, costUsd: 0.25 });
  assert.deepEqual(parseNyitlUsage('no usage here\n'), emptyUsage());
  assert.deepEqual(parseNyitlUsage('{"nyitlUsage":{"inputTokens":"lots"}}'), emptyUsage());
  assert.deepEqual(emptyUsage(), { inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null });
  assert.equal(totalTokens(emptyUsage()), null);
  assert.equal(totalTokens({ inputTokens: 10, outputTokens: null, cacheTokens: 5, costUsd: null }), 15);
  await inTempDir(async (cwd) => {
    const script = "console.log('did it'); console.log(JSON.stringify({nyitlUsage:{inputTokens:7,outputTokens:3}}))";
    const r = await getAdapter('command', { argv: [node, '-e', script] }).run(input(cwd, ''));
    assert.deepEqual(r.usage, { inputTokens: 7, outputTokens: 3, cacheTokens: null, costUsd: null });
    assert.equal(r.resultText, 'did it\n');
  });
});

test('claude argv grants file tools and exactly the verify commands', () => {
  const argv = claudeArgv({ verifyCommands: ['pnpm test:address', 'npm run typecheck'], options: {} });
  assert.deepEqual(argv.slice(0, 6), ['claude', '-p', '--output-format', 'json', '--permission-mode', 'acceptEdits']);
  const tools = argv.slice(argv.indexOf('--allowedTools') + 1);
  assert.deepEqual(tools, ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(pnpm test:address)', 'Bash(npm run typecheck)']);
  assert.ok(!argv.includes('--dangerously-skip-permissions'));
  const bypass = claudeArgv({ verifyCommands: ['x'], options: { bypassPermissions: true } });
  assert.ok(bypass.includes('--dangerously-skip-permissions'));
  assert.ok(!bypass.includes('--permission-mode'));
  assert.ok(!bypass.includes('--allowedTools'));
});

test('claude usage sums cache tokens', async () => {
  const stdout = await readFile(join(fixtures, 'claude-result.json'), 'utf8');
  assert.deepEqual(parseClaudeUsage(stdout), { inputTokens: 1200, outputTokens: 800, cacheTokens: 4800, costUsd: 0.0421 });
  assert.deepEqual(parseClaudeUsage('not json'), emptyUsage());
  assert.deepEqual(parseClaudeUsage('{"usage":{"input_tokens":5}}'), { inputTokens: 5, outputTokens: null, cacheTokens: null, costUsd: null });
});

test('codex and agy usage parse fixtures tolerantly', async () => {
  const codex = await readFile(join(fixtures, 'codex-events.jsonl'), 'utf8');
  assert.deepEqual(parseCodexUsage(codex), { inputTokens: 2000, outputTokens: 150, cacheTokens: 700, costUsd: null });
  assert.deepEqual(parseCodexUsage('{"type":"turn.started"}\n'), emptyUsage());
  const agy = await readFile(join(fixtures, 'agy-stream.ndjson'), 'utf8');
  assert.deepEqual(parseAgyUsage(agy), { inputTokens: 15029, outputTokens: 1064, cacheTokens: 16324, costUsd: null });
  assert.deepEqual(parseAgyUsage('{"event":"result","result":{"usage":{}}}'), emptyUsage());
  assert.deepEqual(parseAgyUsage('garbage'), emptyUsage());
});

test('a JSON envelope larger than 64 KiB still yields usage and resultText', async () => {
  const big = 'x'.repeat(200 * 1024);
  const claudeScript = `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ type: 'result', result: ${JSON.stringify(big)} + 'END', total_cost_usd: 1.5, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } })));`;
  await withFakeBinary('claude', claudeScript, async (cwd) => {
    const r = await getAdapter('claude', {}).run(input(cwd, 'go'));
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.usage, { inputTokens: 1, outputTokens: 2, cacheTokens: 7, costUsd: 1.5 });
    assert.equal(r.resultText.length, big.length + 3);
    assert.ok(r.stdoutTail.length <= 65536);
    assert.deepEqual(await readdir(join(cwd, '.nyitl', 'tmp')), []);
  });
  const codexScript = `process.stdin.resume(); process.stdin.on('end', () => {
    for (let i = 0; i < 400; i++) console.log(JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'r'.repeat(512) } }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'final words' } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 11, cached_input_tokens: 2, output_tokens: 3 } }));
    for (let i = 0; i < 400; i++) console.log(JSON.stringify({ type: 'noise', text: 'n'.repeat(512) }));
  });`;
  await withFakeBinary('codex', codexScript, async (cwd) => {
    const r = await getAdapter('codex', {}).run(input(cwd, 'go'));
    assert.deepEqual(r.usage, { inputTokens: 11, outputTokens: 3, cacheTokens: 2, costUsd: null });
    assert.equal(r.resultText, 'final words');
  });
  const agyScript = `process.stdin.resume(); process.stdin.on('end', () => {
    for (let i = 0; i < 400; i++) console.log(JSON.stringify({ event: 'message', text: 'm'.repeat(512) }));
    console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: ${JSON.stringify(big)} + 'END', usage: { input_tokens: 5, output_tokens: 6, cache_read_tokens: 7 } } }));
  });`;
  await withFakeBinary('agy', agyScript, async (cwd) => {
    const r = await getAdapter('agy', { model: 'm' }).run(input(cwd, 'go'));
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.usage, { inputTokens: 5, outputTokens: 6, cacheTokens: 7, costUsd: null });
    assert.equal(r.resultText, `${big}END`);
    assert.equal(r.stdoutTail.length, 65536);
    assert.ok(r.stdoutTail.endsWith('END","usage":{"input_tokens":5,"output_tokens":6,"cache_read_tokens":7}}}\n'));
    assert.deepEqual(await readdir(join(cwd, '.nyitl', 'tmp')), []);
  });
});

test('agy receives the prompt as one stream-json line and reports the result event', async () => {
  const agyScript = `let s=''; process.stdin.on('data', d => s += d).on('end', () => {
    const args = process.argv.slice(2);
    const settings = JSON.parse(require('fs').readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
    const msg = JSON.parse(s.trim());
    console.log(JSON.stringify({ event: 'init', init: {} }));
    console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: JSON.stringify({ msg, settings, args }), usage: { input_tokens: 4, output_tokens: 2, cache_read_tokens: 1 } } }));
  });`;
  await withFakeBinary('agy', agyScript, async (cwd) => {
    const r = await getAdapter('agy', { model: 'gemini-4-neon-xhigh' }).run({ ...input(cwd, 'line one\nline two'), verifyCommands: ['npm test'] });
    assert.equal(r.exitCode, 0);
    const seen = JSON.parse(r.resultText);
    assert.deepEqual(seen.msg, { event: 'user', message: { role: 'user', content: 'line one\nline two' } });
    assert.deepEqual(seen.settings, { permissions: { allow: ['command(npm test)'] } });
    assert.ok(!seen.args.some((/** @type {string} */ a) => a.includes('line one')), 'the prompt never goes in argv');
    assert.deepEqual(r.usage, { inputTokens: 4, outputTokens: 2, cacheTokens: 1, costUsd: null });
    assert.deepEqual(await readdir(join(cwd, '.nyitl', 'tmp')), []);
  });
});

test('model flags are forwarded only when set; agy without a model is a config error', () => {
  assert.ok(!claudeArgv({ verifyCommands: [], options: {} }).includes('--model'));
  const withModel = claudeArgv({ verifyCommands: [], options: { model: 'claude-opus-5-5' } });
  assert.equal(withModel[withModel.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.deepEqual(codexArgv({}), ['codex', 'exec', '--json', '--sandbox', 'workspace-write', '-']);
  assert.deepEqual(codexArgv({ model: 'gpt-x' }), ['codex', 'exec', '--json', '--sandbox', 'workspace-write', '-m', 'gpt-x', '-']);
  const agy = agyArgv({ options: { model: 'gemini-4-neon-xhigh' }, settingsPath: '/tmp/s.json' });
  assert.equal(agy[0], 'agy');
  assert.equal(agy[agy.indexOf('--model') + 1], 'gemini-4-neon-xhigh');
  assert.equal(agy[agy.indexOf('--settings') + 1], '/tmp/s.json');
  assert.deepEqual(agy.slice(-2), ['-p', '']);
  assert.throws(() => agyArgv({ options: {}, settingsPath: '/tmp/s.json' }), (/** @type {any} */ e) =>
    e instanceof ConfigError && /auditor\.model/.test(e.message) && /builder\.options\.model/.test(e.message));
  assert.throws(() => getAdapter('agy', {}), ConfigError);
});

test('unknown adapter names the known ones', () => {
  assert.throws(() => getAdapter('gpt', {}), (/** @type {any} */ e) => e instanceof ConfigError && /claude, codex, agy, command/.test(e.message));
});

test('argv builders accept omitted options; bypassPermissions must be a real boolean', () => {
  const argv = claudeArgv({ verifyCommands: ['pnpm test:address'] });
  assert.ok(argv.includes('Bash(pnpm test:address)'));
  assert.ok(!argv.includes('--dangerously-skip-permissions'));
  assert.deepEqual(codexArgv(), ['codex', 'exec', '--json', '--sandbox', 'workspace-write', '-']);
  assert.throws(() => agyArgv({ settingsPath: '/tmp/s.json' }), ConfigError);
  for (const bad of ['false', '0', 1]) {
    assert.throws(() => claudeArgv({ verifyCommands: [], options: { bypassPermissions: bad } }), ConfigError, String(bad));
    assert.throws(() => getAdapter('agy', { model: 'm', bypassPermissions: bad }), ConfigError, String(bad));
  }
  const agyBypass = agyArgv({ options: { model: 'm', bypassPermissions: true }, settingsPath: '/tmp/s.json' });
  assert.ok(agyBypass.includes('--dangerously-skip-permissions'));
  assert.ok(!agyBypass.includes('--settings'));
  assert.ok(!claudeArgv({ verifyCommands: [], options: { model: '   ' } }).includes('--model'));
  assert.deepEqual(codexArgv({ model: true }), ['codex', 'exec', '--json', '--sandbox', 'workspace-write', '-']);
  assert.throws(() => getAdapter('command', { argv: [''] }), ConfigError);
});

test('usage ignores negative numbers and odd usage lines are kept as output', async () => {
  assert.deepEqual(parseNyitlUsage('{"nyitlUsage":{"inputTokens":-5,"outputTokens":2,"costUsd":-1}}'), { inputTokens: null, outputTokens: 2, cacheTokens: null, costUsd: null });
  assert.deepEqual(parseClaudeUsage('{"usage":{"input_tokens":-5},"total_cost_usd":-2}'), emptyUsage());
  await inTempDir(async (cwd) => {
    /** @param {string} out */
    const run = (out) => getAdapter('command', { argv: [node, '-e', `process.stdout.write(${JSON.stringify(out)})`] }).run(input(cwd, ''));
    for (const odd of ['{"nyitlUsage":1}', '{"nyitlUsage":null}', '{"nyitlUsage":[3]}', '{"nyitlUsage":{"inputTokens":3}', 'nyitlUsage: 3']) {
      const r = await run(`work\n${odd}\n`);
      assert.deepEqual(r.usage, emptyUsage(), odd);
      assert.equal(r.resultText, `work\n${odd}\n`, odd);
    }
    const early = await run('{"nyitlUsage":{"inputTokens":3}}\nlater\n');
    assert.deepEqual(early.usage, emptyUsage(), 'only the last line reports usage');
    assert.equal(early.resultText, '{"nyitlUsage":{"inputTokens":3}}\nlater\n');
    const badFields = await run('work\n{"nyitlUsage":{"inputTokens":"lots","outputTokens":4}}\n');
    assert.deepEqual(badFields.usage, { inputTokens: null, outputTokens: 4, cacheTokens: null, costUsd: null });
    assert.equal(badFields.resultText, 'work\n', 'a usage line with odd fields is still the usage line');
    for (const unknown of ['{"nyitlUsage":{}}', '{"nyitlUsage":{"inputTokens":"lots"}}']) {
      const r = await run(`work\n${unknown}\n`);
      assert.deepEqual(r.usage, emptyUsage(), unknown);
      assert.equal(r.resultText, 'work\n', `${unknown} is a usage line reporting nothing`);
    }
  });
});

test('codex usage comes only from usage fields; the last completed message wins', async () => {
  const lines = [
    { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 1, output_tokens: 2 } },
    { type: 'item.completed', item: { type: 'command_execution', aggregated_output: JSON.stringify({ input_tokens: 999 }), extra: { input_tokens: 999, output_tokens: 999 } } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
    { type: 'item.started', item: { type: 'agent_message', text: '' } },
    { msg: { type: 'token_count', info: { total_token_usage: { input_tokens: 20, output_tokens: 4, cached_input_tokens: 3 } } } },
    { type: 'item.completed', item: { type: 'reasoning', list: Array.from({ length: 300 }, (_, i) => i) } },
  ].map((l) => JSON.stringify(l)).join('\n');
  assert.deepEqual(parseCodexUsage(lines), { inputTokens: 20, outputTokens: 4, cacheTokens: 3, costUsd: null });
  const codexScript = `let s=''; process.stdin.on('data', d => s += d).on('end', () => {
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'an earlier message' } }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'got:' + s + ':' + process.argv.slice(2).join(' ') } }));
    console.log(JSON.stringify({ type: 'item.started', item: { type: 'agent_message', text: '' } }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'not a final message' } }));
  });`;
  await withFakeBinary('codex', codexScript, async (cwd) => {
    const r = await getAdapter('codex', { model: 'gpt-x' }).run(input(cwd, 'the prompt'));
    assert.equal(r.exitCode, 0);
    assert.equal(r.resultText, 'got:the prompt:exec --json --sandbox workspace-write -m gpt-x -');
    assert.deepEqual(await readdir(join(cwd, '.nyitl', 'tmp')), []);
  });
});

test('claude receives the prompt on stdin and the verify commands in argv', async () => {
  const claudeScript = `let s=''; process.stdin.on('data', d => s += d).on('end', () => {
    process.stdout.write(JSON.stringify({ type: 'result', result: s + '|' + process.argv.slice(2).join(' ') }));
  });`;
  await withFakeBinary('claude', claudeScript, async (cwd) => {
    const r = await getAdapter('claude', {}).run({ ...input(cwd, 'build it'), verifyCommands: ['npm test'] });
    assert.equal(r.resultText, 'build it|-p --output-format json --permission-mode acceptEdits --allowedTools Read Edit Write Glob Grep Bash(npm test)');
  });
});

test('adapters forward cwd and timeouts and clean their temp files on failure', async () => {
  await inTempDir(async (cwd) => {
    const where = await getAdapter('command', { argv: [node, '-e', 'process.stdout.write(process.cwd())'] }).run(input(cwd, ''));
    assert.equal(where.stdoutTail, cwd);
    const slow = await getAdapter('command', { argv: [node, '-e', 'setTimeout(() => {}, 30000)', '{promptFile}'] }).run({ ...input(cwd, 'p'), timeoutMs: 300 });
    assert.equal(slow.timedOut, true);
    assert.deepEqual(await readdir(join(cwd, '.nyitl', 'tmp')), []);
    const ac = new AbortController();
    ac.abort();
    const aborted = await getAdapter('command', { argv: [node, '-e', 'process.exit(0)'] }).run({ ...input(cwd, ''), signal: ac.signal });
    assert.equal(aborted.exitCode, null);
    const embedded = await getAdapter('command', { argv: [node, '-e', "process.stdout.write(require('fs').readFileSync(process.argv[1].slice(7), 'utf8'))", 'prompt={promptFile}'] }).run(input(cwd, 'embedded prompt'));
    assert.equal(embedded.stdoutTail, 'embedded prompt');
  });
  await withFakeBinary('claude', 'process.exit(3)', async (cwd) => {
    const r = await getAdapter('claude', {}).run(input(cwd, 'x'));
    assert.equal(r.exitCode, 3);
    assert.deepEqual(await readdir(join(cwd, '.nyitl', 'tmp')), []);
  });
  await withFakeBinary('agy', 'process.exit(4)', async (cwd) => {
    const r = await getAdapter('agy', { model: 'm' }).run(input(cwd, 'x'));
    assert.equal(r.exitCode, 4);
    assert.deepEqual(await readdir(join(cwd, '.nyitl', 'tmp')), []);
  });
  await withFakeBinary('agy', "process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({ response: 'plain', usage: { input_tokens: 1, output_tokens: 1 } })))", async (cwd) => {
    const r = await getAdapter('agy', { model: 'm', bypassPermissions: true }).run(input(cwd, 'x'));
    assert.equal(r.resultText, 'plain', 'a single JSON envelope is also understood');
    assert.deepEqual(r.usage, { inputTokens: 1, outputTokens: 1, cacheTokens: null, costUsd: null });
    assert.equal(existsSync(join(cwd, '.nyitl', 'tmp')) ? (await readdir(join(cwd, '.nyitl', 'tmp'))).length : 0, 0);
  });
});

test('the command adapter reads its result and usage from the full stdout, not the tail', async () => {
  const { getAdapter } = await import('../../../packages/core/src/adapters/index.mjs');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-command-big-')));
  try {
    const script = "process.stdout.write('FIRST LINE\\n' + 'x'.repeat(200 * 1024) + '\\n' + JSON.stringify({ nyitlUsage: { inputTokens: 7, outputTokens: 3 } }) + '\\n')";
    const r = await getAdapter('command', { argv: [node, '-e', script] }).run({ prompt: '', cwd: dir, signal: new AbortController().signal, timeoutMs: 30000, verifyCommands: [] });
    assert.equal(r.exitCode, 0);
    assert.ok(r.resultText.startsWith('FIRST LINE\n'), 'resultText starts at the beginning of stdout');
    assert.ok(!r.resultText.includes('nyitlUsage'), 'the usage line is stripped');
    assert.equal(r.usage.inputTokens, 7);
    assert.equal(r.usage.outputTokens, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
