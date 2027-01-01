// Snapshots of one folder, kept outside it:
//   lists/<hash>.gz  a full file list: path -> [hash, size, mtime, ctime, mode, pack, offset, length]
//   snaps/<id>.gz    one moment, as its differences from a full list. Many snapshots share a list, but
//                    none depends on another snapshot, so any of them can be deleted
//   packs/<id>       the contents that were new in that snapshot, compressed, one after the other
// One pack per snapshot, because creating thousands of small files is very slow on Windows.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { HARD_SKIP, defaultRules, parseRules, verdict } from './ignore.js';

export const HOME = path.resolve(process.env.OOPS_HOME || path.join(os.homedir(), '.oops'));
export const MAX_BYTES = 20 * 1024 * 1024;

const HOUR = 3600e3;
const DAY = 24 * HOUR;

export const sha = (data) => createHash('sha256').update(data).digest('hex');
export const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isMissing = (e) => e.code === 'ENOENT' || e.code === 'ENOTDIR'; // ENOTDIR: a parent is now a file
const lstat = (p) => {
  try { return fs.lstatSync(p); } catch (e) { if (isMissing(e)) return undefined; throw e; }
};

export function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  // Flushed, so that a power cut can't leave an empty file under the final name.
  try { fs.writeFileSync(tmp, data, { mode: 0o600, flush: true }); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  for (let tries = 0; ; tries++) {
    try { return fs.renameSync(tmp, file); } catch (e) {
      // Windows refuses for a moment while another process has the file open.
      if (tries >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      pause(25);
    }
  }
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

const inside = (file, prefix) => file === prefix || file.startsWith(`${prefix}/`);

const sameEntry = (a, b) => a === b || (!!a && !!b && a.every((v, i) => v === b[i]));
const readJson = (file) => JSON.parse(gunzipSync(fs.readFileSync(file)));
const isDamage = (e) => e instanceof SyntaxError || e.code === 'ENOENT' || /^Z_|^ERR_/.test(e.code ?? '');

export class Store {
  #list = null; // the full list used last

  constructor(root) {
    this.root = root;
    this.dir = path.join(HOME, 'store', sha(process.platform === 'win32' ? root.toLowerCase() : root).slice(0, 16));
    this.held = false;
  }

  // Runs fn while no other oops process touches this store. Can be nested.
  locked(fn) {
    if (this.held) return fn();
    const file = path.join(this.dir, 'lock');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + 60e3;
    for (;;) {
      try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); break; } catch (e) {
        if (!['EEXIST', 'EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
          fs.rmSync(file, { force: true }); // created but not written, as on a full disk
          throw e;
        }
        let pid = 0;
        try { pid = Number(fs.readFileSync(file, 'utf8')); } catch { /* released just now */ }
        const abandoned = pid ? !alive(pid) : Date.now() - (lstat(file)?.mtimeMs ?? Infinity) > 5000;
        if (abandoned) { fs.rmSync(file, { force: true }); continue; }
        if (Date.now() > deadline) throw new Error(`Another oops process is busy with this folder. If that is wrong, delete ${file}`);
        pause(40);
      }
    }
    this.held = true;
    try { return fn(); } finally {
      this.held = false;
      fs.rmSync(file, { force: true, maxRetries: 5 });
    }
  }

  // Snapshot ids, oldest first.
  ids() {
    try {
      return fs.readdirSync(path.join(this.dir, 'snaps')).filter((f) => /^\d+\.gz$/.test(f)).map((f) => Number(f.slice(0, -3))).sort((a, b) => a - b);
    } catch { return []; }
  }

  load(id) {
    const raw = readJson(this.#snapFile(id));
    const files = Object.create(null); // a file may be called __proto__
    if (raw.files) return { ...raw, list: null, files: Object.assign(files, raw.files) }; // as version 0.1.0 saved them
    const base = this.#loadList(raw.list);
    Object.assign(files, base.files, raw.set);
    for (const p of raw.del) delete files[p];
    return { id: raw.id, label: raw.label, list: raw.list, files, skipped: raw.skipped ?? base.skipped };
  }

  #listFile(name) { return path.join(this.dir, 'lists', `${name}.gz`); }

  #loadList(name) {
    if (this.#list?.name !== name) this.#list = { ...readJson(this.#listFile(name)), name };
    return this.#list;
  }

  latest() {
    const ids = this.ids();
    return ids.length ? this.load(ids.at(-1)) : null;
  }

  #snapFile(id) { return path.join(this.dir, 'snaps', `${id}.gz`); }

  // Saves the differences from the list in use, or a new full list once those grow large.
  #save(snap, list) {
    const paths = Object.keys(snap.files);
    if (list) {
      const base = this.#loadList(list);
      const set = Object.create(null);
      const changed = paths.filter((p) => !sameEntry(snap.files[p], base.files[p]));
      const del = Object.keys(base.files).filter((p) => !snap.files[p]);
      if (changed.length + del.length <= Math.max(50, 4 * Math.sqrt(paths.length))) {
        for (const p of changed) set[p] = snap.files[p];
        const skipped = JSON.stringify(snap.skipped) === JSON.stringify(base.skipped) ? undefined : snap.skipped;
        writeAtomic(this.#snapFile(snap.id), gzipSync(JSON.stringify({ id: snap.id, label: snap.label, list, set, del, skipped })));
        return;
      }
    }
    const text = JSON.stringify({ files: snap.files, skipped: snap.skipped });
    const name = sha(text).slice(0, 32);
    writeAtomic(this.#listFile(name), gzipSync(text, { level: 3 }));
    writeAtomic(this.#snapFile(snap.id), gzipSync(JSON.stringify({ id: snap.id, label: snap.label, list: name, set: {}, del: [] })));
  }

  // The newest snapshot that can be read. Damaged ones are set aside, so that saving carries on.
  #newest() {
    for (const id of this.ids().reverse()) {
      try { return this.load(id); } catch (e) {
        if (!isDamage(e)) throw e;
        fs.renameSync(this.#snapFile(id), `${this.#snapFile(id)}.damaged`);
      }
    }
    return null;
  }
  #packFile(id) { return path.join(this.dir, 'packs', String(id)); }

  // Collects the contents that `known` file lists don't already hold.
  #packer(id, known) {
    const places = new Map();
    for (const files of known) for (const f of Object.values(files)) places.set(f[0], f.slice(5));
    const tmp = `${this.#packFile(id)}.tmp`;
    let fd = null;
    let offset = 0;
    return {
      add: (data) => {
        const hash = sha(data);
        if (!places.has(hash)) {
          if (fd === null) { fs.mkdirSync(path.dirname(tmp), { recursive: true, mode: 0o700 }); fd = fs.openSync(tmp, 'w', 0o600); }
          const packed = gzipSync(data, { level: 3 });
          for (let sent = 0; sent < packed.length;) sent += fs.writeSync(fd, packed, sent);
          places.set(hash, [id, offset, packed.length]);
          offset += packed.length;
        }
        return [hash, places.get(hash)];
      },
      // Must finish before the snapshot that refers to it is saved.
      finish: () => { if (fd !== null) { fs.fsyncSync(fd); fs.closeSync(fd); fd = null; fs.renameSync(tmp, this.#packFile(id)); } },
      abandon: () => { if (fd !== null) { fs.closeSync(fd); fs.rmSync(tmp, { force: true }); } },
    };
  }

  // The contents of a file in a snapshot. Throws if the saved copy is missing or damaged.
  read([hash, , , , , pack, offset, length]) {
    const packed = Buffer.alloc(length);
    const fd = fs.openSync(this.#packFile(pack), 'r');
    try { fs.readSync(fd, packed, 0, length, offset); } finally { fs.closeSync(fd); }
    let data;
    try { data = gunzipSync(packed); } catch { /* reported below */ }
    if (!data || sha(data) !== hash) throw new Error('the saved copy is damaged');
    return data;
  }

  // Lists the folder without reading file contents.
  scan() {
    const found = [];
    const skipped = [];
    const unreadable = [];
    const walk = (rel, inherited) => {
      const abs = path.join(this.root, rel);
      let entries;
      try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch (e) {
        if (!rel) throw e;
        unreadable.push(rel);
        return;
      }
      const rules = { ...inherited };
      for (const [file, key] of [['.gitignore', 'git'], ['.oopsignore', 'oops']]) {
        if (!entries.some((e) => e.name === file && e.isFile())) continue;
        try { rules[key] = [...rules[key], ...parseRules(fs.readFileSync(path.join(abs, file), 'utf8'), rel)]; } catch { /* unreadable: ignore it */ }
      }
      for (const entry of entries) {
        const p = rel ? `${rel}/${entry.name}` : entry.name;
        const isDir = entry.isDirectory();
        if (HARD_SKIP.has(entry.name)) { skipped.push({ path: p, why: 'version control' }); continue; }
        // .oopsignore beats .gitignore, and .gitignore only counts for folders: ignored files such
        // as .env are the ones git cannot bring back.
        const own = verdict(rules.oops, p, isDir);
        if (own ?? (isDir && verdict(rules.git, p, true))) { skipped.push({ path: p, why: 'ignored' }); continue; }
        if (isDir) { walk(p, rules); continue; }
        if (!entry.isFile()) { skipped.push({ path: p, why: 'link or special file' }); continue; }
        const stat = lstat(path.join(this.root, p));
        if (!stat) continue;
        if (stat.size > MAX_BYTES) skipped.push({ path: p, why: 'over 20 MB' });
        else found.push({ path: p, stat });
      }
    };
    walk('', { git: [], oops: defaultRules() });
    return { found, skipped, unreadable };
  }

  // Saves the folder as it is now. `stale` lists files whose current contents could not be read:
  // the snapshot keeps their previous version, and restoring must leave them alone.
  // A missing folder is an error unless `gone` is set, which records everything in it as deleted.
  // `known` is another snapshot likely to hold the same contents, so that they aren't stored twice.
  snapshot(label, gone = false, known = null) {
    return this.locked(() => {
      const prev = this.#newest();
      const id = Math.max(Date.now(), (prev?.id ?? 0) + 1);
      const packer = this.#packer(id, [prev, known].filter(Boolean).map((s) => s.files));
      try { return this.#take(label, gone, prev, id, packer); } catch (e) { packer.abandon(); throw e; }
    });
  }

  #take(label, gone, prev, id, packer) {
    const { found, skipped, unreadable } = gone ? { found: [], skipped: [], unreadable: [] } : this.scan();
    const files = Object.create(null);
    const stale = new Set();
    for (const { path: p, stat } of found) {
      const old = prev?.files[p];
      const meta = (s) => [s.size, s.mtimeMs, s.ctimeMs, s.mode & 0o777];
      let now = meta(stat);
      if (old && now.every((v, i) => v === old[i + 1])) { files[p] = old; continue; }
      let data;
      try {
        const abs = path.join(this.root, p);
        for (let tries = 0; ; tries++) {
          data = fs.readFileSync(abs);
          const after = meta(fs.lstatSync(abs));
          const steady = data.length === after[0] && after.every((v, i) => v === now[i]);
          now = after;
          if (steady) break;
          // Still being written: keep what we read, but make the next snapshot look again.
          if (tries === 2) { now[1] = -1; stale.add(p); break; }
        }
      } catch (e) {
        if (isMissing(e) && !lstat(path.join(this.root, p))) continue;
        stale.add(p);
        if (old) files[p] = old; else skipped.push({ path: p, why: 'could not be read' });
        continue;
      }
      const [hash, place] = packer.add(data); // failing to save stops the snapshot
      files[p] = [hash, ...now, ...place];
    }
    for (const dir of unreadable) {
      skipped.push({ path: dir, why: 'could not be read' });
      for (const p in prev?.files) if (inside(p, dir)) { files[p] = prev.files[p]; stale.add(p); }
    }
    const same = prev && !diffFiles(prev.files, files).length;
    const snap = {
      id: same ? prev.id : id,
      label: same ? prev.label : label,
      files,
      skipped,
    };
    packer.finish();
    // Even if nothing changed, new timestamps are worth keeping: they save reading the files again.
    if (!same || Object.keys(files).some((p) => files[p] !== prev.files[p]) || JSON.stringify(prev.skipped) !== JSON.stringify(skipped)) this.#save(snap, prev?.list);
    return { snap, changed: !same, stale };
  }

  // What restoring `target` over the folder would do. `current` comes from snapshot().
  plan(target, current, only) {
    const actions = [];
    const blocked = [];
    const uncovered = target.skipped.map((s) => s.path);
    for (const change of diffFiles(current.snap.files, target.files)) {
      const { path: p, type } = change;
      if (only && !inside(p, only)) continue;
      const abs = path.join(this.root, p);
      let why;
      if (this.#throughLink(p)) why = 'it is reached through a link';
      else if (current.stale.has(p)) why = 'its current contents could not be saved first';
      else if (type === 'added' && lstat(abs) && !lstat(abs).isDirectory()) why = 'a file is there now that oops does not save';
      else if (type === 'deleted' && uncovered.some((u) => inside(p, u))) why = 'it was not being saved at that point';
      else if (type !== 'deleted' && !fs.existsSync(this.#packFile(target.files[p][5]))) why = 'its saved copy is missing';
      if (why) blocked.push({ path: p, why }); else actions.push(change);
    }
    return { actions, blocked };
  }

  #throughLink(p) {
    const parts = p.split('/').slice(0, -1);
    return parts.some((_, i) => lstat(path.join(this.root, ...parts.slice(0, i + 1)))?.isSymbolicLink());
  }

  // Puts the folder, or the part under `only`, back to a snapshot. What is there now is saved first.
  restore(target, only, label = 'undo') {
    return this.locked(() => {
      if (!fs.existsSync(this.root)) fs.mkdirSync(this.root, { recursive: true });
      const current = this.snapshot('before undo');
      const { actions, blocked } = this.plan(target, current, only);
      const failed = [];
      let done = 0;
      const attempt = (p, fn) => {
        try { fn(path.join(this.root, p)); done++; } catch (e) { failed.push({ path: p, why: e.code ? `${e.code}: could not be written` : e.message }); }
      };
      for (const { path: p } of actions.filter((a) => a.type === 'deleted')) {
        attempt(p, (abs) => {
          fs.unlinkSync(abs);
          for (let dir = path.dirname(abs); dir !== this.root; dir = path.dirname(dir)) {
            try { fs.rmdirSync(dir); } catch { break; } // not empty
          }
        });
      }
      for (const { path: p } of actions.filter((a) => a.type !== 'deleted')) {
        attempt(p, (abs) => {
          const data = this.read(target.files[p]);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, data);
          if (process.platform !== 'win32') fs.chmodSync(abs, target.files[p][4]);
        });
      }
      try { this.snapshot(label, false, target); } catch { /* the watcher will save it; what was there before is safe */ }
      return { done, blocked, failed, before: current.snap.id };
    });
  }

  // The newest snapshot in which `p` (a file or folder) differed from now.
  lastDifferent(p, current) {
    for (const id of this.ids().reverse()) {
      const snap = this.load(id);
      if (diffFiles(current.files, snap.files).some((c) => inside(c.path, p))) return snap;
    }
    return null;
  }

  // Keeps everything for a day, then one an hour for a week, then one a day for 30 days. Age counts
  // from when a snapshot was replaced, so the state before a recent change is always kept.
  prune(now = Date.now()) {
    return this.locked(() => {
      const ids = this.ids();
      const seen = new Set();
      const drop = [];
      for (let i = ids.length - 2; i >= 0; i--) {
        const replaced = ids[i + 1];
        const age = now - replaced;
        if (age < DAY) continue;
        const bucket = age < 7 * DAY ? `h${Math.floor(replaced / HOUR)}` : `d${Math.floor(replaced / DAY)}`;
        if (age > 30 * DAY || seen.has(bucket)) drop.push(ids[i]); else seen.add(bucket);
      }
      if (!drop.length) return 0;
      const dropped = new Set(drop);
      const lists = new Set();
      const packs = new Set();
      const use = (files) => { for (const f of Object.values(files)) packs.add(String(f[5])); };
      // Read every snapshot that stays before deleting anything: if one fails, nothing is lost.
      for (const id of ids) {
        if (dropped.has(id)) continue;
        const raw = readJson(this.#snapFile(id));
        use(raw.files ?? raw.set);
        if (raw.list && !raw.files && !lists.has(`${raw.list}.gz`)) { lists.add(`${raw.list}.gz`); use(readJson(this.#listFile(raw.list)).files); }
      }
      for (const id of drop) fs.rmSync(this.#snapFile(id));
      for (const [name, used] of [['lists', lists], ['packs', packs]]) {
        const dir = path.join(this.dir, name);
        if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) if (!used.has(f)) fs.rmSync(path.join(dir, f), { force: true });
      }
      return drop.length;
    });
  }

  bytes() {
    let total = 0;
    try {
      for (const e of fs.readdirSync(this.dir, { recursive: true, withFileTypes: true })) if (e.isFile()) total += lstat(path.join(e.parentPath, e.name))?.size ?? 0;
    } catch { /* nothing saved */ }
    return total;
  }

  forget() { fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 }); }
}

// How to get from one file list to another.
export function diffFiles(from, to) {
  const changes = [];
  for (const p in to) {
    if (!from[p]) changes.push({ path: p, type: 'added' });
    else if (from[p][0] !== to[p][0] || (process.platform !== 'win32' && from[p][4] !== to[p][4])) changes.push({ path: p, type: 'modified' });
  }
  for (const p in from) if (!to[p]) changes.push({ path: p, type: 'deleted' });
  return changes.sort((a, b) => (a.path < b.path ? -1 : 1));
}
