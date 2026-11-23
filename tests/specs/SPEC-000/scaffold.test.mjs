import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { version } from '@nyitl/core';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('core exports the root package version', () => {
  assert.equal(version, '0.1.0');
});

test('bin prints the version', () => {
  const r = spawnSync(process.execPath, ['packages/cli/bin/nyitl.mjs', '--version'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.stdout, '0.1.0\n');
  assert.equal(r.status, 0);
});
