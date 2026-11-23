#!/usr/bin/env node
import { version } from '@nyitl/core';

if (process.argv.includes('--version')) {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}
process.stderr.write('usage: nyitl --version\n');
process.exit(1);
