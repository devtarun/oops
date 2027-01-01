// Runs the real command against a real background watcher.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'oops-cli-')));
const root = path.join(base, 'my project');
process.env.OOPS_HOME = path.join(base, 'home');
process.env.NO_COLOR = '1';
const { ask } = await import('../lib/daemon.js');
const { Store } = await import('../lib/store.js');
const bin = fileURLToPath(new URL('../bin/oops.js', import.meta.url));
const oops = (...args) => {
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: fs.existsSync(root) ? root : base, encoding: 'utf8', input: '' });
  return { code: r.status, out: r.stdout + r.stderr };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn) => {
  for (let i = 0; i < 100; i++) { if (fn()) return; await sleep(100); }
  assert.fail(`timed out waiting for ${what}`);
};
const file = (p) => path.join(root, p);
const store = new Store(root);

after(async () => {
  await ask('stop');
  await sleep(300);
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10 });
});

test('the whole story', async () => {
  fs.mkdirSync(file('src'), { recursive: true });
  fs.writeFileSync(file('src/app.js'), 'const a = 1;\n');
  fs.writeFileSync(file('.env'), 'KEY=1\n');
  assert.match(oops().out, /isn't protected yet/);
  assert.match(oops('on').out, /is protected\. 2 files saved/);

  // The watcher saves on its own.
  fs.writeFileSync(file('src/app.js'), 'const a = 2;\n');
  await until('an automatic save', () => store.ids().length === 2);
  fs.rmSync(file('.env'));
  await until('a second save', () => store.ids().length === 3);
  assert.match(oops().out, /1 .*- \.env[\s\S]*2 .*~ src\/app\.js/);
  assert.match(oops('show', '2').out, /- const a = 1;\s+\+ const a = 2;/);

  // Without -y and without a terminal, nothing happens.
  const refused = oops('undo');
  assert.equal(refused.code, 1);
  assert.match(refused.out, /Nothing was changed/);
  assert.equal(fs.existsSync(file('.env')), false);

  assert.equal(oops('undo', '-y').code, 0);
  assert.equal(fs.readFileSync(file('.env'), 'utf8'), 'KEY=1\n');
  assert.equal(oops('undo', '-y', 'src/app.js').code, 0);
  assert.equal(fs.readFileSync(file('src/app.js'), 'utf8'), 'const a = 1;\n');
  assert.match(oops('undo', '../x').out, /outside/);
  assert.match(oops('undo', '99').out, /no change 99/);

  // The whole folder disappears and comes back, and watching picks up again.
  fs.rmSync(root, { recursive: true, maxRetries: 10 });
  assert.match(oops('--in', root).out, /gone, but its files are saved/);
  assert.equal(oops('undo', '-y', '--in', root).code, 0);
  assert.equal(fs.readFileSync(file('.env'), 'utf8'), 'KEY=1\n');
  await sleep(4000);
  let saved = store.ids().length;
  fs.writeFileSync(file('later.txt'), 'x');
  await until('a save after the folder came back', () => store.ids().length > saved);

  // Edits inside folders made after watching began.
  fs.mkdirSync(file('new/deeper'), { recursive: true });
  fs.writeFileSync(file('new/deeper/f.txt'), '1');
  await until('a save of a new folder', () => store.latest().files['new/deeper/f.txt']);
  const hash = store.latest().files['new/deeper/f.txt'][0];
  fs.writeFileSync(file('new/deeper/f.txt'), '22');
  await until('a save inside a new folder', () => store.latest().files['new/deeper/f.txt'][0] !== hash);

  // A killed watcher is noticed, and restarted.
  process.kill((await ask('ping')).pid);
  await sleep(500);
  assert.match(oops().out, /Watching had stopped/);
  saved = store.ids().length;
  fs.writeFileSync(file('later.txt'), 'y');
  await until('a save after a restart', () => store.ids().length > saved);

  assert.match(oops('off', '--forget', '-y').out, /no longer protected.*deleted/);
  assert.equal(fs.existsSync(store.dir), false);
  assert.equal(fs.readFileSync(file('later.txt'), 'utf8'), 'y');
});
