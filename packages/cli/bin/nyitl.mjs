#!/usr/bin/env node
import { main } from '../src/main.mjs';

const code = await main(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  cwd: process.cwd(),
});
// Piped output is written asynchronously: wait for it, then exit even if a handle lingers.
await new Promise((resolve) => process.stdout.write('', resolve));
await new Promise((resolve) => process.stderr.write('', resolve));
process.exit(code);
