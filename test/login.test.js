// Starting at login, with a real but separately named startup entry that is removed afterwards.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "oops $x 100% & 'login'-")));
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

// Has the system itself start the entry, as it would at login, without our settings.
function login() {
  const { OOPS_HOME, ...env } = process.env;
  const run = (...args) => {
    const r = spawnSync(args[0], args.slice(1), { env, cwd: os.tmpdir(), encoding: 'utf8' });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr || r.error}`);
    return r.stdout.trim();
  };
  if (process.platform === 'win32') {
    run('powershell', '-NoProfile', '-Command', `(New-Object -ComObject WScript.Shell).Run((Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run).'${autostart.NAME}', 1, $false)`);
  } else if (process.platform === 'darwin') {
    run('plutil', '-lint', autostart.FILE);
    run('launchctl', 'bootstrap', `gui/${process.getuid()}`, autostart.FILE);
  } else if (process.env.CI) {
    run('sudo', 'systemctl', 'restart', `user@${process.getuid()}.service`); // starts all that a login does
  } else {
    run('systemctl', '--user', 'daemon-reload');
    assert.equal(run('systemctl', '--user', 'is-enabled', autostart.NAME), 'enabled');
    run('systemctl', '--user', 'start', autostart.NAME);
  }
}

after(async () => {
  if (autostart.supported) autostart.disable();
  if (process.platform === 'darwin') spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${autostart.NAME}`]);
  await ask('stop');
  await sleep(300);
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10 });
});

test('starts at login, saves what changed meanwhile, and can be turned off', { skip: !autostart.supported }, async () => {
  assert.match(autostart.NAME, /oops-[0-9a-f]{8}(\.service)?$/); // never the real entry
  fs.writeFileSync(path.join(root, 'a'), 'before');
  oops('on');
  assert.match(oops('status'), /Doesn't start at login/);
  assert.match(oops('autostart', 'on'), /Starts when you log in/);

  await ask('stop');
  await until('the watcher to stop', async () => !(await ask('ping')));
  fs.writeFileSync(path.join(root, 'a'), 'while it was off');
  login();
  await until('the watcher to start', () => ask('ping'));
  const store = new Store(root);
  await until('a save of what changed meanwhile', () => store.ids().length === 2);
  fs.writeFileSync(path.join(root, 'a'), 'after login');
  await until('a save after login', () => store.ids().length === 3);

  assert.match(oops('autostart', 'off'), /Doesn't start at login/);
  assert.equal(autostart.exists(), false);

  // An entry that points nowhere, as after an update of Node, is repaired once the watcher is found stopped.
  oops('autostart', 'on');
  if (autostart.FILE) {
    const good = fs.readFileSync(autostart.FILE, 'utf8');
    fs.writeFileSync(autostart.FILE, 'outdated');
    await ask('stop');
    await until('the watcher to stop', async () => !(await ask('ping')));
    oops();
    assert.equal(fs.readFileSync(autostart.FILE, 'utf8'), good);
  }
  oops('off');
  assert.equal(autostart.exists(), false); // nothing left to watch, so nothing to start
});
