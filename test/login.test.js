// Starting at login, with a real but separately named startup entry that is removed afterwards.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'oops login-')));
const root = path.join(base, 'project');
fs.mkdirSync(root);
process.env.OOPS_HOME = path.join(base, 'home');
process.env.NO_COLOR = '1';
const { ask } = await import('../lib/daemon.js');
const { Store } = await import('../lib/store.js');
const autostart = await import('../lib/autostart.js');
const bin = fileURLToPath(new URL('../bin/oops.js', import.meta.url));
const oops = (...args) => spawnSync(process.execPath, [bin, ...args], { cwd: root, encoding: 'utf8', input: '' }).stdout;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn) => {
  for (let i = 0; i < 100; i++) { if (await fn()) return; await sleep(100); }
  assert.fail(`timed out waiting for ${what}`);
};

after(async () => {
  if (autostart.supported) autostart.disable();
  await ask('stop');
  await sleep(300);
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10 });
});

test('starts at login, saves what changed meanwhile, and can be turned off', { skip: !autostart.supported }, async () => {
  assert.match(autostart.NAME, /^oops-[0-9a-f]{8}$/); // never the real entry
  fs.writeFileSync(path.join(root, 'a'), 'before');
  oops('on');
  assert.match(oops('status'), /Doesn't start at login/);
  assert.match(oops('autostart', 'on'), /Starts when you log in/);

  await ask('stop');
  await until('the watcher to stop', async () => !(await ask('ping')));
  fs.writeFileSync(path.join(root, 'a'), 'while it was off');
  // Run the entry as Windows stored it, through the Windows shell, and without our settings.
  const { OOPS_HOME, ...env } = process.env;
  const run = `(New-Object -ComObject WScript.Shell).Run((Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run).'${autostart.NAME}', 1, $false)`;
  spawnSync('powershell', ['-NoProfile', '-Command', run], { env, cwd: process.env.SystemRoot });
  await until('the watcher to start', () => ask('ping'));
  const store = new Store(root);
  await until('a save of what changed meanwhile', () => store.ids().length === 2);
  fs.writeFileSync(path.join(root, 'a'), 'after login');
  await until('a save after login', () => store.ids().length === 3);

  assert.match(oops('autostart', 'off'), /Doesn't start at login/);
  assert.equal(autostart.exists(), false);
  oops('autostart', 'on');
  oops('off');
  assert.equal(autostart.exists(), false); // nothing left to watch, so nothing to start
});
