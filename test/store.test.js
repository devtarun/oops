import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { gzipSync as gz } from 'node:zlib';

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'oops-store-')));
process.env.OOPS_HOME = path.join(base, 'home');
const { MAX_BYTES, Store, diffFiles } = await import('../lib/store.js');
const { parseRules, verdict } = await import('../lib/ignore.js');
const { lineDiff } = await import('../lib/diff.js');
after(() => fs.rmSync(base, { recursive: true, force: true }));

let root;
let store;
let n = 0;
const at = (p) => path.join(root, p);
const put = (p, text) => { fs.mkdirSync(path.dirname(at(p)), { recursive: true }); fs.writeFileSync(at(p), text); };
const get = (p) => fs.readFileSync(at(p), 'utf8');
const has = (p) => fs.existsSync(at(p));
beforeEach(() => {
  root = path.join(base, `project${n++}`);
  fs.mkdirSync(root);
  store = new Store(root);
});

test('restores edited, deleted and added files, and the undo can be undone', () => {
  put('a.txt', 'one'); put('deep/er/b.txt', 'two'); put('.env', 'SECRET=1');
  const good = store.snapshot('start').snap;
  put('a.txt', 'ruined'); put('new/c.txt', 'three');
  fs.rmSync(at('deep'), { recursive: true }); fs.rmSync(at('.env'));
  const result = store.restore(good);
  assert.deepEqual([result.done, result.failed, result.blocked], [4, [], []]);
  assert.deepEqual([get('a.txt'), get('deep/er/b.txt'), get('.env'), has('new')], ['one', 'two', 'SECRET=1', false]);
  store.restore(store.load(result.before));
  assert.deepEqual([get('a.txt'), get('new/c.txt'), has('deep'), has('.env')], ['ruined', 'three', false, false]);
});

test('edits that were never saved are saved before an undo overwrites them', () => {
  put('a.txt', 'one');
  const first = store.snapshot('start').snap;
  put('a.txt', 'precious');
  const { before } = store.restore(first);
  assert.equal(store.read(store.load(before).files['a.txt']).toString(), 'precious');
});

test('binary, empty and oddly named files survive exactly', () => {
  const bytes = Buffer.from(Array.from({ length: 70000 }, (_, i) => (i * 7) % 256));
  put('x.bin', bytes); put('empty', ''); put('__proto__', 'p'); put('constructor', 'c'); put('héllo wörld [1].txt', 'crlf\r\n');
  const snap = store.snapshot('start').snap;
  for (const f of fs.readdirSync(root)) fs.rmSync(at(f));
  store.restore(snap);
  assert.ok(fs.readFileSync(at('x.bin')).equals(bytes));
  assert.deepEqual([get('empty'), get('__proto__'), get('constructor'), get('héllo wörld [1].txt')], ['', 'p', 'c', 'crlf\r\n']);
});

test('restores one file or folder and leaves the rest', () => {
  put('src/a', '1'); put('src/b', '1'); put('srcs', '1');
  const snap = store.snapshot('start').snap;
  put('src/a', '2'); put('src/b', '2'); put('srcs', '2');
  store.restore(snap, 'src/a');
  assert.deepEqual([get('src/a'), get('src/b'), get('srcs')], ['1', '2', '2']);
  store.restore(snap, 'src');
  assert.deepEqual([get('src/b'), get('srcs')], ['1', '2']);
});

test('a file that grew too big to save is never overwritten', () => {
  put('data', 'small');
  const snap = store.snapshot('start').snap;
  fs.writeFileSync(at('data'), Buffer.alloc(MAX_BYTES + 1, 1));
  const { blocked, done } = store.restore(snap);
  assert.deepEqual([blocked.length, done, fs.statSync(at('data')).size], [1, 0, MAX_BYTES + 1]);
});

test('a file that was not being saved back then is never deleted', () => {
  fs.writeFileSync(at('data'), Buffer.alloc(MAX_BYTES + 1, 1));
  put('.gitignore', 'out/\n'); put('out/x', 'x');
  const snap = store.snapshot('start').snap;
  put('data', 'small now'); put('.gitignore', '');
  const { blocked } = store.restore(snap);
  assert.deepEqual(blocked.map((b) => b.path), ['data', 'out/x']);
  assert.deepEqual([get('data'), get('out/x')], ['small now', 'x']);
});

test('a file that cannot be read counts as neither deleted nor safe to overwrite', () => {
  put('a', 'v1');
  const first = store.snapshot('start').snap;
  put('a', 'v2 is longer');
  const real = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => { if (p === at('a')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real(p, ...rest); };
  try {
    const now = store.snapshot('change');
    assert.ok(now.snap.files.a && now.stale.has('a'));
    const older = { ...first, files: { a: ['0'.repeat(64), 1, 1, 1, 0] } };
    assert.equal(store.plan(older, now).blocked[0].path, 'a');
  } finally { fs.readFileSync = real; }
  assert.equal(get('a'), 'v2 is longer');
  assert.equal(store.snapshot('change').changed, true); // picked up once readable
});

test('never writes or deletes through a link that leaves the folder', () => {
  const outside = path.join(base, `outside${n}`);
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'f'), 'theirs');
  put('dir/f', 'mine');
  const snap = store.snapshot('start').snap;
  fs.rmSync(at('dir'), { recursive: true });
  fs.symlinkSync(outside, at('dir'), 'junction');
  assert.equal(store.restore(snap).blocked.length, 1);
  assert.equal(fs.readFileSync(path.join(outside, 'f'), 'utf8'), 'theirs');
});

test('swaps a file for a folder and back', () => {
  put('x', 'file');
  const file = store.snapshot('start').snap;
  fs.rmSync(at('x')); put('x/y', 'inside');
  const folder = store.snapshot('change').snap;
  assert.deepEqual(store.restore(file).failed, []);
  assert.equal(get('x'), 'file');
  assert.deepEqual(store.restore(folder).failed, []);
  assert.equal(get('x/y'), 'inside');
});

test('a missing folder is an error by default, and can be recorded and brought back', () => {
  put('a/b', '1');
  const snap = store.snapshot('start').snap;
  fs.rmSync(root, { recursive: true });
  assert.throws(() => store.snapshot('change'), { code: 'ENOENT' });
  assert.equal(store.ids().length, 1);
  store.snapshot('change', true);
  store.restore(snap);
  assert.equal(get('a/b'), '1');
});

test('a damaged saved copy is reported, not written', () => {
  put('a', 'good');
  const snap = store.snapshot('start').snap;
  put('a', 'newer');
  fs.writeFileSync(path.join(store.dir, 'packs', String(snap.files.a[5])), 'junk');
  assert.equal(store.restore(snap).failed.length, 1);
  assert.equal(get('a'), 'newer');
});

test('saves nothing new when nothing changed, and clears a dead lock', () => {
  put('a', '1');
  store.snapshot('start');
  fs.writeFileSync(path.join(store.dir, 'lock'), '999999999');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(at('a'), later, later);
  assert.equal(store.snapshot('change').changed, false);
  assert.equal(store.ids().length, 1);
});

test('tidying thins old history but keeps what a recent change replaced', () => {
  const DAY = 86400e3;
  const now = Date.now();
  put('a', '1');
  const base1 = store.snapshot('start').snap;
  const copy = (id, text) => { // a snapshot as if made at another time
    put('a', text);
    const s = store.snapshot('x').snap;
    fs.renameSync(path.join(store.dir, 'snaps', `${s.id}.gz`), path.join(store.dir, 'snaps', 'tmp'));
    s.id = id;
    return s;
  };
  const write = (s) => fs.writeFileSync(path.join(store.dir, 'snaps', `${s.id}.gz`), gz(JSON.stringify(s)));
  fs.rmSync(path.join(store.dir, 'snaps', `${base1.id}.gz`));
  const times = [now - 60 * DAY, now - 45 * DAY, now - 45 * DAY + 1, now - 1000];
  const snaps = times.map((t, i) => copy(t, `version ${i}`));
  fs.rmSync(path.join(store.dir, 'snaps', 'tmp'));
  snaps.forEach(write);
  assert.equal(store.prune(now), 2);
  // The 45-day-old state was replaced only a second ago, so it stays, contents included.
  assert.deepEqual(store.ids(), [times[2], times[3]]);
  assert.equal(store.read(store.load(times[2]).files.a).toString(), 'version 2');
  assert.throws(() => store.read(snaps[0].files.a));
});

test('a full disk stops the undo before it touches anything', () => {
  put('a', 'v1');
  const snap = store.snapshot('start').snap;
  put('a', 'unsaved');
  const real = fs.writeSync;
  for (const stage of [0, 1, 2]) { // while writing the lock, the contents, the file list
    let writes = 0;
    fs.writeSync = (...args) => {
      if (writes++ >= stage) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      return real(...args);
    };
    try { assert.throws(() => store.restore(snap), { code: 'ENOSPC' }); } finally { fs.writeSync = real; }
    assert.equal(get('a'), 'unsaved');
    assert.equal(fs.existsSync(path.join(store.dir, 'lock')), false);
  }
  const { before, done } = store.restore(snap);
  assert.deepEqual([get('a'), done, store.read(store.load(before).files.a).toString()], ['v1', 1, 'unsaved']);
});

test('an empty lock left by a crash does not block for long', () => {
  put('a', '1');
  store.snapshot('start');
  const lock = path.join(store.dir, 'lock');
  const old = new Date(Date.now() - 6000);
  fs.writeFileSync(lock, ''); fs.utimesSync(lock, old, old);
  put('a', '22');
  assert.equal(store.snapshot('change').changed, true);
});

test('each save stores only what changed in the file list, and every version stays exact', () => {
  for (let i = 0; i < 400; i++) put(`d/f${i}`, `file ${i}`);
  store.snapshot('start');
  const dir = (name) => fs.readdirSync(path.join(store.dir, name));
  const versions = [];
  const everything = () => Object.fromEntries(fs.readdirSync(root, { recursive: true }).filter((f) => fs.statSync(at(f)).isFile()).map((f) => [f, get(f)]));
  for (let v = 0; v < 12; v++) {
    put('d/f1', `edit ${v}`);
    if (v % 3 === 0) fs.rmSync(at(`d/f${100 + v}`));
    if (v % 4 === 0) put(`new${v}`, 'n');
    if (v === 6) for (let i = 200; i < 320; i++) put(`d/f${i}`, 'rewritten'); // enough for a new full list
    versions.push([store.snapshot('change').snap.id, everything()]);
  }
  assert.equal(dir('lists').length, 2);
  const small = fs.statSync(path.join(store.dir, 'snaps', `${versions[3][0]}.gz`)).size;
  assert.ok(small < 1000, `${small} bytes`);
  for (const [id, expected] of [...versions].reverse()) {
    store.restore(new Store(root).load(id));
    assert.deepEqual(everything(), expected);
  }
});

test('tidying deletes full lists that nothing uses, and keeps the ones in use', () => {
  const DAY = 86400e3;
  for (let i = 0; i < 100; i++) put(`f${i}`, 'one');
  store.snapshot('start');
  for (let i = 0; i < 100; i++) put(`f${i}`, 'second');
  const kept = store.snapshot('change').snap;
  put('f0', 'third one');
  store.snapshot('change');
  const lists = () => fs.readdirSync(path.join(store.dir, 'lists')).length;
  assert.equal(lists(), 2);
  assert.equal(store.prune(), 0);
  // Much later, both older snapshots are past keeping; what the newest one needs must survive.
  assert.equal(store.prune(Date.now() + 40 * DAY), 2);
  assert.equal(lists(), 1);
  fs.rmSync(at('f0')); fs.rmSync(at('f5'));
  store.restore(store.latest());
  assert.deepEqual([get('f0'), get('f5'), store.ids().includes(kept.id)], ['third one', 'second', false]);
});

test('a damaged file list is set aside, and saving carries on', () => {
  for (let i = 0; i < 100; i++) put(`f${i}`, 'one');
  store.snapshot('start');
  const first = fs.readdirSync(path.join(store.dir, 'lists'))[0];
  for (let i = 0; i < 100; i++) put(`f${i}`, 'second');
  store.snapshot('change');
  put('f0', 'edit'); store.snapshot('change');
  const second = fs.readdirSync(path.join(store.dir, 'lists')).find((f) => f !== first);
  fs.writeFileSync(path.join(store.dir, 'lists', second), '');
  const fresh = new Store(root);
  put('f0', 'after the damage');
  assert.equal(fresh.snapshot('change').changed, true);
  assert.deepEqual(fresh.ids().map((id) => fresh.read(fresh.load(id).files.f0).toString()), ['one', 'after the damage']);
});

test('restores permissions', { skip: process.platform === 'win32' }, () => {
  put('run.sh', '#!/bin/sh\n');
  fs.chmodSync(at('run.sh'), 0o755);
  const snap = store.snapshot('start').snap;
  fs.chmodSync(at('run.sh'), 0o644);
  assert.equal(store.snapshot('change').changed, true);
  store.restore(snap);
  assert.equal(fs.statSync(at('run.sh')).mode & 0o777, 0o755);
  fs.rmSync(at('run.sh'));
  store.restore(snap);
  assert.equal(fs.statSync(at('run.sh')).mode & 0o777, 0o755);
});

test('contents already saved are not stored again', () => {
  put('a', 'x'.repeat(100));
  const snap = store.snapshot('start').snap;
  fs.renameSync(at('a'), at('moved')); put('copy', 'x'.repeat(100));
  store.snapshot('change');
  store.restore(snap);
  assert.equal(get('a'), 'x'.repeat(100));
  assert.equal(fs.readdirSync(path.join(store.dir, 'packs')).length, 1);
});

test('skips what it should', () => {
  put('.gitignore', '/dist/\n*.log\n.env\n'); put('.oopsignore', '*.sqlite\n!keep/\n');
  for (const p of ['dist/x', 'src/dist/x', 'a.log', '.env', 'node_modules/x', 'sub/node_modules/x', 'db.sqlite', '.git/HEAD', 'pkg/tmp/x', 'pkg/ok']) put(p, 'x');
  put('pkg/.gitignore', 'tmp/\n');
  assert.deepEqual(Object.keys(store.snapshot('start').snap.files).sort(), ['.env', '.gitignore', '.oopsignore', 'a.log', 'pkg/.gitignore', 'pkg/ok', 'src/dist/x']);
});

test('ignore patterns follow git', () => {
  const is = (rules, p, dir = false) => verdict(parseRules(rules), p, dir);
  assert.equal(is('*.js', 'a/b.js'), true);
  assert.equal(is('/a.js', 'x/a.js'), null);
  assert.equal(is('a/**/z', 'a/z'), true);
  assert.equal(is('a/**/z', 'a/b/c/z'), true);
  assert.equal(is('*.js\n!b.js', 'b.js'), false);
  assert.equal(is('build/', 'build'), null);
  assert.equal(is('f[0-9].txt', 'f3.txt'), true);
  assert.equal(is('\\#x', '#x'), true);
});

test('line diff', () => {
  const show = (a, b) => lineDiff(a, b).map((o) => o.sign + o.text);
  assert.deepEqual(show('a\nb\nc\n', 'a\nX\nc\n'), [' a', '-b', '+X', ' c']);
  assert.deepEqual(show('', 'a\n'), ['+a']);
  assert.deepEqual(show('a\n', 'a\n'), []);
  assert.deepEqual(diffFiles({}, {}), []);
});
