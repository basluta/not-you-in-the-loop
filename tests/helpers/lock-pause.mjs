// A preload for run-lock race tests: `node --import lock-pause.mjs ...`
// pauses the process once, at the point NYITL_LOCK_PAUSE names, so a test can
// interleave real processes deterministically.
//
// NYITL_LOCK_PAUSE = {lock, ctl, on, pid?}, with `lock` the absolute run.lock:
//   on: 'created'   just after this process makes `lock` exist (open or link);
//       'replacing' just before a rename onto `lock` (a takeover's write);
//       'read-pid'  just after a read of a file next to `lock` returns text
//                   naming `pid`.
// At the pause it writes `<ctl>/paused` and waits for `<ctl>/go` to exist.
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const cfg = process.env.NYITL_LOCK_PAUSE ? JSON.parse(process.env.NYITL_LOCK_PAUSE) : null;
if (cfg) {
  const fsp = createRequire(import.meta.url)('node:fs/promises');
  const { open, link, rename, readFile } = fsp;
  let paused = false;
  const pause = async () => {
    if (paused) return;
    paused = true;
    writeFileSync(join(cfg.ctl, 'paused'), String(process.pid));
    while (!existsSync(join(cfg.ctl, 'go'))) await sleep(10);
  };
  fsp.open = async (path, flags, ...rest) => {
    const fh = await open(path, flags, ...rest);
    if (cfg.on === 'created' && String(path) === cfg.lock && /[wax]/.test(String(flags ?? 'r'))) await pause();
    return fh;
  };
  fsp.link = async (from, to) => {
    await link(from, to);
    if (cfg.on === 'created' && String(to) === cfg.lock) await pause();
  };
  fsp.rename = async (from, to) => {
    if (cfg.on === 'replacing' && String(to) === cfg.lock) await pause();
    await rename(from, to);
  };
  fsp.readFile = async (path, ...rest) => {
    const text = await readFile(path, ...rest);
    if (cfg.on === 'read-pid' && dirname(String(path)) === dirname(cfg.lock) && String(text).includes(`"pid":${cfg.pid}`)) await pause();
    return text;
  };
  syncBuiltinESMExports();
}
