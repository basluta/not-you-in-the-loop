#!/usr/bin/env node
import { version } from '@nyitl/core';

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}
process.stderr.write('usage: nyitl --version\n');
process.exit(1);
