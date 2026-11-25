#!/usr/bin/env node
// A scenario-driven stand-in for an AI builder, run through the `command`
// adapter: `node fake-builder.mjs <scenarioPath> [promptFile]`.
//
// Scenario: { iterations: Step[][] }. Iteration k (counted in
// `<scenarioPath>.count`) runs iterations[min(k, len - 1)]. Steps run in order
// in the current directory:
//   {write, content} {delete} {rename: [from, to]} {copy: [from, to]}
//   {git: string[]} {sleepMs} {exit} {usage: Usage} {spawnChild: pidFile}
//   {savePrompt: path} {exec: argv} (runs a program, no shell)
// `{exit: n}` stops the remaining steps. With `{usage}`, the last stdout line
// is `{"nyitlUsage": {...}}`.
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, renameSync, copyFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const [scenarioPath, promptFile] = process.argv.slice(2);

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
let prompt = Buffer.concat(chunks).toString('utf8');
if (!prompt && promptFile) prompt = readFileSync(promptFile, 'utf8');

const scenario = JSON.parse(readFileSync(scenarioPath, 'utf8'));
const countFile = `${scenarioPath}.count`;
const k = existsSync(countFile) ? Number(readFileSync(countFile, 'utf8')) : 0;
writeFileSync(countFile, String(k + 1));
const steps = scenario.iterations[Math.min(k, scenario.iterations.length - 1)] ?? [];

/** @param {string} p */
const ensureDir = (p) => mkdirSync(dirname(p), { recursive: true });

let exitCode = 0;
let usage = null;
for (const step of steps) {
  if ('write' in step) {
    ensureDir(step.write);
    writeFileSync(step.write, step.content ?? '');
  } else if ('delete' in step) {
    rmSync(step.delete, { recursive: true, force: true });
  } else if ('rename' in step) {
    ensureDir(step.rename[1]);
    renameSync(step.rename[0], step.rename[1]);
  } else if ('copy' in step) {
    ensureDir(step.copy[1]);
    copyFileSync(step.copy[0], step.copy[1]);
  } else if ('git' in step) {
    spawnSync('git', step.git, { stdio: 'ignore' });
  } else if ('exec' in step) {
    spawnSync(step.exec[0], step.exec.slice(1), { stdio: 'ignore' });
  } else if ('sleepMs' in step) {
    await sleep(step.sleepMs);
  } else if ('usage' in step) {
    usage = step.usage;
  } else if ('spawnChild' in step) {
    // Same process group, outliving the builder unless the harness kills it.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    ensureDir(step.spawnChild);
    writeFileSync(step.spawnChild, String(child.pid));
    child.unref();
  } else if ('savePrompt' in step) {
    ensureDir(step.savePrompt);
    writeFileSync(step.savePrompt, prompt);
  } else if ('exit' in step) {
    exitCode = step.exit;
    break;
  }
}
if (usage) process.stdout.write(`${JSON.stringify({ nyitlUsage: usage })}\n`);
process.exitCode = exitCode;
