// The background watcher: one process for every protected folder.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, Store, sha, writeAtomic } from './store.js';

const SETTLE = 1500; // wait for changes to stop for this long...
const MAX_WAIT = 10e3; // ...but never longer than this
const RECHECK = 5 * 60e3; // in case the system dropped an event
const PRUNE = 3600e3;
const FORMAT = 2; // raise when an older watcher could not read what this version saves
const CONFIG = path.join(HOME, 'config.json');
const LOG = path.join(HOME, 'daemon.log');
// The socket doubles as the "only one watcher" lock.
const ADDRESS = process.platform === 'win32' ? `\\\\.\\pipe\\oops-${sha(HOME.toLowerCase()).slice(0, 16)}` : path.join(HOME, 'daemon.sock');
const QUIET = /(^|[\\/])(\.git|node_modules|__pycache__|\.venv)([\\/]|$)/;

export function config() {
  let text;
  try { text = fs.readFileSync(CONFIG, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { folders: [] }; throw e; }
  return JSON.parse(text);
}
export const configure = (changes) => writeAtomic(CONFIG, JSON.stringify({ ...config(), ...changes }, null, 2));
export const folders = () => config().folders;

export function ask(command) {
  return new Promise((resolve) => {
    const socket = net.connect(ADDRESS, () => socket.write(`${command}\n`));
    let reply = '';
    const finish = (v) => { socket.destroy(); resolve(v); };
    socket.setTimeout(15e3, () => finish(null)); // it may be busy with a large folder
    socket.on('data', (d) => { reply += d; if (reply.includes('\n')) finish(JSON.parse(reply)); });
    socket.on('error', () => finish(null));
    socket.on('close', () => finish(null));
  });
}

// Makes sure the watcher runs and knows the current folders.
export async function ensure() {
  const running = await ask('reload');
  if (running?.format === FORMAT) return { ...running, started: false };
  if (running) { // left from before an update: replace it
    await ask('stop');
    for (let i = 0; i < 50 && (await ask('ping')); i++) await new Promise((r) => setTimeout(r, 100));
  }
  const script = fileURLToPath(new URL('../bin/oops.js', import.meta.url));
  // Started from HOME, so that it never keeps a project folder in use.
  spawn(process.execPath, [script, '__watch'], { cwd: HOME, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const reply = await ask('ping');
    if (reply) return { ...reply, started: !running };
  }
  return null;
}

export async function run() {
  const log = (text) => {
    try {
      if (fs.statSync(LOG, { throwIfNoEntry: false })?.size > 1e6) fs.rmSync(LOG);
      fs.appendFileSync(LOG, `${new Date().toISOString()} ${text}\n`);
    } catch { /* nowhere to report it */ }
  };
  const watched = new Map();

  const save = (w) => {
    clearTimeout(w.timer);
    w.timer = w.since = null;
    try { w.store.snapshot('change'); w.error = null; } catch (e) {
      const text = `${e.code ?? ''} ${e.message}`.trim();
      if (w.error !== text) log(`${w.root}: ${text}`);
      w.error = text;
    }
  };
  const touch = (w, name) => {
    if (name && QUIET.test(name)) return;
    w.since ??= Date.now();
    clearTimeout(w.timer);
    w.timer = setTimeout(save, Math.max(0, Math.min(SETTLE, w.since + MAX_WAIT - Date.now())), w);
  };
  const open = (w) => {
    if (w.watcher || !fs.existsSync(w.root)) return;
    try {
      w.watcher = fs.watch(w.root, { recursive: true }, (_, name) => {
        touch(w, name);
        if (!fs.existsSync(w.root)) close(w);
      });
      w.watcher.on('error', (e) => { if (fs.existsSync(w.root)) log(`${w.root}: watching failed: ${e.message}`); close(w); });
      touch(w);
    } catch (e) { log(`${w.root}: cannot watch: ${e.message}`); }
  };
  const close = (w) => { w.watcher?.close(); w.watcher = null; };
  const reload = () => {
    let list;
    try { list = folders(); } catch (e) { log(`config: ${e.message}`); return; } // keep watching what we have
    for (const [root, w] of watched) if (!list.includes(root)) { close(w); clearTimeout(w.timer); watched.delete(root); }
    for (const root of list) if (!watched.has(root)) watched.set(root, { root, store: new Store(root), watcher: null, timer: null, since: null, error: null });
    for (const w of watched.values()) open(w);
    if (!watched.size) setTimeout(() => process.exit(0), 200);
  };
  const prune = () => { for (const w of watched.values()) try { w.store.prune(); } catch (e) { log(`${w.root}: tidying failed: ${e.message}`); } };

  process.on('uncaughtException', (e) => { log(`stopped: ${e.stack}`); process.exit(1); });

  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (d) => {
      const command = String(d).trim();
      if (command === 'reload') reload();
      const states = [...watched.values()].map((w) => ({ root: w.root, watching: !!w.watcher, error: w.error }));
      socket.end(`${JSON.stringify({ pid: process.pid, format: FORMAT, states })}\n`);
      if (command === 'stop') setTimeout(() => process.exit(0), 100);
    });
  });
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32' && !(await ask('ping'))) fs.rmSync(ADDRESS, { force: true }); // left by a crash
  server.on('error', (e) => { if (e.code !== 'EADDRINUSE') log(`could not start: ${e.message}`); process.exit(0); });
  await new Promise((r) => server.listen(ADDRESS, r));
  reload();
  setInterval(() => { for (const w of watched.values()) open(w); }, 3000); // folders that come back
  setInterval(() => { for (const w of watched.values()) if (w.watcher) touch(w); }, RECHECK);
  setInterval(prune, PRUNE);
  setTimeout(prune, 30e3);
}
