import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../../../packages/core/src/process.mjs';
import { isPidAlive } from '../../../packages/core/src/state-store.mjs';

const FAKE = fileURLToPath(new URL('../../helpers/fake-builder.mjs', import.meta.url));

test('fake builder: steps, clamped iteration counter, prompt capture and usage line', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nyitl-fake-')));
  /** @type {number[]} */
  const children = [];
  /** The pid the last run wrote, removed so the next run must write its own. */
  const takeChild = async () => {
    const file = join(dir, 'pids/child.pid');
    const pid = Number((await readFile(file, 'utf8')).trim());
    await rm(file);
    assert.ok(Number.isInteger(pid) && pid > 0, 'the pid file holds a pid');
    children.push(pid);
    return pid;
  };
  try {
    const scenario = join(dir, 'scenario.json');
    await writeFile(scenario, JSON.stringify({
      iterations: [
        [{ write: 'src/a.txt', content: 'one' }, { rename: ['src/a.txt', 'src/b.txt'] }, { savePrompt: 'out/prompt.txt' }, { usage: { inputTokens: 3 } }],
        [{ copy: ['src/b.txt', 'src/c.txt'] }, { spawnChild: 'pids/child.pid' }, { exit: 2 }, { write: 'never.txt' }],
      ],
    }));
    const run = () => runProcess([process.execPath, FAKE, scenario], { cwd: dir, input: 'the prompt' });
    const first = await run();
    assert.equal(first.exitCode, 0);
    assert.equal(await readFile(join(dir, 'src/b.txt'), 'utf8'), 'one');
    assert.equal(existsSync(join(dir, 'src/a.txt')), false);
    assert.equal(await readFile(join(dir, 'out/prompt.txt'), 'utf8'), 'the prompt');
    assert.deepEqual(JSON.parse(first.stdoutTail.trim()), { nyitlUsage: { inputTokens: 3 } });
    const second = await run();
    assert.equal(second.exitCode, 2);
    assert.equal(await readFile(join(dir, 'src/c.txt'), 'utf8'), 'one');
    assert.equal(isPidAlive(await takeChild()), false, 'the child shares the group, so runProcess ends it with the builder');
    assert.equal(existsSync(join(dir, 'never.txt')), false);
    const third = await run();
    assert.equal(third.exitCode, 2, 'later iterations repeat the last one');
    assert.equal(await readFile(`${scenario}.count`, 'utf8'), '3');
    const again = await takeChild();
    assert.notEqual(again, children[0]);
    assert.equal(isPidAlive(again), false, 'no child outlives the third run either');
  } finally {
    // A failed assertion must not leave a child behind.
    for (const pid of children) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
});
