#!/usr/bin/env node
import { main } from '../src/main.mjs';

const code = await main(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  cwd: process.cwd(),
});
process.exit(code);
