import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { styleText } from 'node:util';
import * as autostart from './autostart.js';
import { ask, config, configure, ensure, folders, run } from './daemon.js';
import { isBinary, lineDiff } from './diff.js';
import { HOME, Store, diffFiles } from './store.js';

const HELP = `oops: undo for any folder

  oops on               protect this folder
  oops                  show what changed, and pick a point to go back to
  oops undo             undo the last change
  oops undo 3           go back to before change 3
  oops undo 10m         go back to 10 minutes ago (s, m, h or d)
  oops undo <path>      bring back one file or folder
  oops undo 3 <path>    bring back one file or folder from before change 3
  oops show [n]         show the lines that changed
  oops status           what is protected, and what is skipped
  oops autostart off    don't start watching at login (on to turn it back on)
  oops off [--forget]   stop protecting this folder (--forget deletes its history)

  -y, --yes             do not ask first
  --in <folder>         work on another folder, even a deleted one
  -n <count>            how many changes to list (15)

Undoing is itself a change, so you can undo it too.`;

const MAX_FILES = 50_000;
const color = (style, text) => (process.stdout.hasColors?.() && !process.env.NO_COLOR ? styleText(style, text, { validateStream: false }) : text);
const dim = (s) => color('dim', s);
const bold = (s) => color('bold', s);
// File names can contain control characters, which a terminal would act on.
const clean = (s) => s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '?');
const say = (s = '') => console.log(s);
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const MARK = { added: ['green', '+'], modified: ['yellow', '~'], deleted: ['red', '-'] };
const mark = ({ type, path: p }) => color(MARK[type][0], `${MARK[type][1]} ${clean(p)}`);
const tilde = (p) => (p.startsWith(os.homedir() + path.sep) ? `~${p.slice(os.homedir().length)}` : p);
const size = (n) => (n < 1e6 ? `${Math.ceil(n / 1e3)} KB` : `${(n / 1e6).toFixed(1)} MB`);

class Problem extends Error {}

function startup() {
  if (!autostart.exists()) return "Doesn't start at login: after a restart, run any oops command.";
  const where = autostart.switchedOff();
  if (where) return color('yellow', `Won't start at login: it's switched off ${where}.`);
  return 'Starts when you log in.';
}

function ago(ms) {
  const s = Math.round(ms / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

const when = (id) => {
  const d = new Date(id);
  const time = d.toLocaleTimeString([], { hour12: false });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
};

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const within = (child, parent) => {
  const rel = path.relative(parent, child);
  return !rel || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

function realpath(p) {
  try { return fs.realpathSync.native(p); } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(realpath(parent), path.basename(p));
  }
}

function parse(argv) {
  const o = { args: [], yes: false, forget: false, limit: 15, dir: process.cwd() };
  const value = (i) => { if (argv[i] === undefined) throw new Problem(`${argv[i - 1]} needs a value.`); return argv[i]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { o.args.push(...argv.slice(i + 1)); break; }
    if (a === '-y' || a === '--yes') o.yes = true;
    else if (a === '--forget') o.forget = true;
    else if (a === '--in') o.dir = path.resolve(value(++i));
    else if (a === '-n') { o.limit = Number(value(++i)); if (!(o.limit > 0)) throw new Problem('-n needs a number.'); }
    else if (a === '-h' || a === '--help') o.args.unshift('help');
    else if (a === '-v' || a === '--version') o.args.unshift('version');
    else if (a.startsWith('-')) throw new Problem(`Unknown option ${a}. Try: oops help`);
    else o.args.push(a);
  }
  o.dir = realpath(o.dir);
  return o;
}

const rootFor = (dir) => folders().filter((f) => within(dir, f)).sort((a, b) => b.length - a.length)[0];

function need(o) {
  const root = rootFor(o.dir);
  if (!root) throw new Problem(`${tilde(o.dir)} isn't protected yet. To start: oops on`);
  return new Store(root);
}

async function confirm(question, o) {
  if (o.yes) return true;
  if (!process.stdin.isTTY) throw new Problem('Nothing was changed. Add -y to go ahead without being asked.');
  return /^y(es)?$/i.test((await prompt(`${question} [y/N] `)).trim());
}

async function prompt(text) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const closed = new Promise((r) => rl.once('close', () => r('')));
  try { return await Promise.race([rl.question(text).catch(() => ''), closed]); } finally { rl.close(); }
}

// If the watcher had to be started, its login entry may be out of date, so that is renewed too.
async function revive() {
  const state = await ensure();
  if (state?.started) try { autostart.refresh(); } catch { /* status shows whether it starts at login */ }
  return state;
}

// Restarts the watcher if a reboot or crash stopped it, and says so: there may be a gap.
async function wake(store) {
  const state = await revive();
  if (!state) say(color('red', `The background watcher won't start, so changes aren't being saved. See ${path.join(HOME, 'daemon.log')}\n`));
  else {
    if (state.started) say(color('yellow', "Watching had stopped. It's on again; changes made in between show up as one.\n"));
    const error = state.states.find((s) => same(s.root, store.root))?.error;
    if (error && fs.existsSync(store.root)) say(color('red', `The last automatic save failed: ${error}\n`));
  }
}

// Saves pending edits first, so that they show up as a change.
const current = (store) => store.snapshot('change', !fs.existsSync(store.root));

// Changes, newest first. Each one is the step between two snapshots.
function timeline(store, limit) {
  const ids = store.ids().slice(-(limit + 1));
  const list = [];
  let next = ids.length ? store.load(ids.at(-1)) : null;
  for (let i = ids.length - 2; i >= 0; i--) {
    const before = store.load(ids[i]);
    list.push({ before, after: next, changes: diffFiles(before.files, next.files) });
    next = before;
  }
  return list;
}

function summary(changes) {
  const order = { deleted: 0, modified: 1, added: 2 };
  const names = [...changes].sort((a, b) => order[a.type] - order[b.type]).slice(0, 3).map(mark).join('  ');
  return changes.length > 3 ? `${names}  ${dim(`and ${changes.length - 3} more`)}` : names;
}

function printPlan({ actions, blocked }) {
  for (const a of actions.slice(0, 12)) say(`  ${mark(a)}`);
  if (actions.length > 12) say(dim(`  and ${actions.length - 12} more`));
  printLeft(blocked);
}

function printLeft(list, title = 'Will be left alone:') {
  if (!list.length) return;
  say(color('yellow', `  ${title}`));
  for (const b of list.slice(0, 12)) say(`    ${clean(b.path)}  ${dim(b.why)}`);
  if (list.length > 12) say(dim(`    and ${list.length - 12} more`));
}

async function goBack(store, target, now, only, o) {
  const plan = store.plan(target, now, only);
  if (!plan.actions.length) {
    printLeft(plan.blocked, 'Left alone:');
    say(plan.blocked.length ? 'Nothing else to put back.' : 'Nothing to undo: it already looks like that.');
    return plan.blocked.length ? 1 : 0;
  }
  say(`${bold(only ? `Put ${clean(only)} back` : 'Go back')} to how it was at ${when(target.id)}:`);
  printPlan(plan);
  if (!(await confirm(`Change ${count(plan.actions.length, 'file')}?`, o))) { say('Nothing was changed.'); return 0; }
  const { done, blocked, failed } = store.restore(target, only);
  say(color('green', `Done. ${count(done, 'file')} put back.`) + dim(' Changed your mind? oops undo'));
  if (blocked.length > plan.blocked.length) printLeft(blocked, 'Left alone:');
  printLeft(failed, 'Failed:');
  return failed.length ? 1 : 0;
}

const commands = {
  async on(o) {
    const root = o.dir;
    if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Problem(`${root} isn't a folder.`);
    if (within(realpath(HOME), root) || within(root, realpath(HOME)) || within(realpath(os.homedir()), root)) throw new Problem(`${tilde(root)} is too broad to protect. Pick a project folder.`);
    const list = folders();
    const covered = rootFor(root);
    const store = new Store(covered ?? root);
    if (!covered) {
      const { found } = store.scan();
      if (found.length > MAX_FILES) throw new Problem(`That's ${found.length.toLocaleString()} files, too many to save on every change. Pick a smaller folder, or list folders to skip in .oopsignore.`);
      if (found.length > 2000) say(dim(`Saving ${found.length.toLocaleString()} files. Only the first time takes a while.`));
      store.snapshot('start');
      configure({ folders: [...list, root] });
    }
    const state = await ensure();
    if (!state) throw new Problem(`The background watcher won't start. See ${path.join(HOME, 'daemon.log')}`);
    const { snap } = store.snapshot('change');
    say(covered ? `Already protected${same(covered, root) ? '' : ` as part of ${tilde(covered)}`}.` : color('green', `${tilde(root)} is protected.`) + ` ${count(Object.keys(snap.files).length, 'file')} saved.`);
    const missed = snap.skipped.filter((s) => s.why === 'over 20 MB' || s.why === 'could not be read');
    printLeft(missed, 'Not covered:');
    // A trial with its own OOPS_HOME only starts at login if asked to.
    if (autostart.supported && !autostart.customHome && config().autostart !== false && !(autostart.exists() && autostart.switchedOff())) {
      const had = autostart.exists();
      try {
        autostart.enable(); // also when it exists: node or oops may have moved
        if (!had) say('oops will start when you log in. To stop that: oops autostart off');
      } catch (e) { say(color('yellow', `oops won't start at login: ${e.message}. After a restart, run any oops command.`)); }
    }
    if (!covered) say(dim('When something goes wrong: oops'));
    return 0;
  },

  async list(o) {
    const store = need(o);
    await wake(store);
    const now = current(store);
    const items = timeline(store, o.limit);
    say(`${bold(tilde(store.root))}${fs.existsSync(store.root) ? '' : color('red', '  This folder is gone, but its files are saved.')}\n`);
    if (!items.length) { say(`No changes since ${when(now.snap.id)}. Carry on, oops is watching.`); return 0; }
    items.forEach(({ after, changes }, i) => {
      const label = after.label === 'undo' ? color('cyan', 'undo  ') : '';
      say(`${String(i + 1).padStart(4)}  ${when(after.id)}  ${dim(ago(Date.now() - after.id).padEnd(8))}  ${label}${summary(changes)}`);
    });
    say();
    if (!process.stdin.isTTY || !process.stdout.isTTY) { say(dim('oops show <n> to look closer, oops undo <n> to go back to before a change')); return 0; }
    const answer = (await prompt('Go back to before which change? (Enter to leave things as they are) ')).trim();
    if (!answer) return 0;
    const pick = /^\d+$/.test(answer) && items[answer - 1];
    if (!pick) throw new Problem(`There's no change ${answer}. Nothing was changed.`);
    return goBack(store, pick.before, current(store), null, o);
  },

  async undo(o) {
    const store = need(o);
    await wake(store);
    const now = current(store);
    const [first, second, extra] = o.args;
    if (extra) throw new Problem('That is too many arguments. Try: oops help');
    const isPoint = first !== undefined && /^\d+[smhd]?$/.test(first);
    const point = isPoint ? first : undefined;
    const file = isPoint ? second : first;
    if (!isPoint && second) throw new Problem('Put the number first: oops undo 3 <path>');

    let only = null;
    if (file) {
      const abs = realpath(path.dirname(path.resolve(o.dir, file)));
      only = path.relative(store.root, path.join(abs, path.basename(path.resolve(o.dir, file)))).split(path.sep).join('/');
      if (only.startsWith('../') || only === '..' || path.isAbsolute(only)) throw new Problem(`${file} is outside ${tilde(store.root)}.`);
      if (process.platform === 'win32' && only) only = matchCase(store, only);
      only ||= null;
    }

    let target;
    if (point && /[smhd]$/.test(point)) {
      const time = Date.now() - parseInt(point, 10) * { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 }[point.at(-1)];
      const id = store.ids().filter((i) => i <= time).at(-1);
      if (!id) throw new Problem(`Nothing was saved that long ago. The oldest is from ${when(store.ids()[0])}.`);
      target = store.load(id);
    } else if (point) {
      const ids = store.ids();
      const n = Number(point);
      if (n < 1 || n >= ids.length) throw new Problem(`There's no change ${point}. To see them: oops`);
      target = store.load(ids.at(-1 - n));
    } else if (only) {
      target = store.lastDifferent(only, now.snap);
      if (!target) throw new Problem(`No other version of ${clean(only)} is saved.`);
    } else {
      const ids = store.ids();
      if (ids.length < 2) { say('Nothing to undo: no changes yet.'); return 0; }
      target = store.load(ids.at(-2));
    }
    return goBack(store, target, now, only, o);
  },

  async show(o) {
    const store = need(o);
    await wake(store);
    current(store);
    const n = Number(o.args[0] ?? 1);
    const item = Number.isInteger(n) && n > 0 && timeline(store, n)[n - 1];
    if (!item) throw new Problem(`There's no change ${o.args[0] ?? 1}. To see them: oops`);
    say(`${bold(`Change ${n}`)}  ${when(item.after.id)}  ${dim(count(item.changes.length, 'file'))}`);
    for (const c of item.changes) {
      say(`\n${mark(c)}`);
      let a;
      let b;
      try {
        a = c.type === 'added' ? Buffer.alloc(0) : store.read(item.before.files[c.path]);
        b = c.type === 'deleted' ? Buffer.alloc(0) : store.read(item.after.files[c.path]);
      } catch (e) { say(color('red', `  ${e.message}`)); continue; }
      if (isBinary(a) || isBinary(b)) { say(dim(`  not text, ${size(a.length)} → ${size(b.length)}`)); continue; }
      const lines = lineDiff(a.toString(), b.toString());
      for (const { sign, text } of lines.slice(0, 200)) {
        const line = `  ${sign} ${clean(text)}`;
        say(sign === '+' ? color('green', line) : sign === '-' ? color('red', line) : dim(line));
      }
      if (lines.length > 200) say(dim(`  and ${lines.length - 200} more lines`));
      if (!lines.length) say(dim('  only line endings or permissions changed'));
    }
    return 0;
  },

  async autostart(o) {
    if (!autostart.supported) throw new Problem('Starting at login needs Windows, macOS, or Linux with systemd. After a restart, run any oops command.');
    const [to] = o.args;
    if (to === 'on') {
      try { autostart.enable(); } catch (e) { throw new Problem(`oops can't start at login: ${e.message}`); }
      configure({ autostart: true });
    } else if (to === 'off') {
      try { autostart.disable(); } catch (e) { throw new Problem(`Couldn't remove oops from the startup list: ${e.message}`); }
      configure({ autostart: false });
    } else if (to !== undefined) throw new Problem('Use: oops autostart on, or oops autostart off');
    say(startup());
    return 0;
  },

  async status() {
    const list = folders();
    if (!list.length) { say('No folders are protected. In a project folder: oops on'); return 0; }
    const state = await revive();
    say(state ? `Watching ${count(list.length, 'folder')}.${state.started ? color('yellow', ' It had stopped, and is on again.') : ''}` : color('red', 'The background watcher is not running.'));
    say(startup());
    for (const root of list) {
      const store = new Store(root);
      const last = store.latest();
      const error = state?.states.find((s) => s.root === root)?.error;
      say(`\n${bold(tilde(root))}${fs.existsSync(root) ? '' : color('red', '  gone. To bring it back: oops undo --in <folder>')}`);
      if (error && fs.existsSync(root)) say(color('red', `  The last save failed: ${error}`));
      if (!last) continue;
      say(`  ${count(Object.keys(last.files).length, 'file')}, ${count(store.ids().length, 'snapshot')}, ${size(store.bytes())} on disk, last change ${ago(Date.now() - last.id)}`);
      if (last.skipped.length) {
        say(dim('  Not covered:'));
        for (const s of last.skipped.slice(0, 10)) say(dim(`    ${clean(s.path)}  (${s.why})`));
        if (last.skipped.length > 10) say(dim(`    and ${last.skipped.length - 10} more`));
      }
    }
    return 0;
  },

  async off(o) {
    const store = need(o);
    if (!same(store.root, o.dir)) throw new Problem(`${tilde(o.dir)} is covered by ${tilde(store.root)}. To stop that: oops off --in "${store.root}"`);
    if (o.forget && !(await confirm(`Delete all saved history of ${tilde(store.root)}? This can't be undone.`, o))) { say('Nothing was changed.'); return 0; }
    configure({ folders: folders().filter((f) => f !== store.root) });
    if (!folders().length) try { autostart.disable(); } catch (e) { say(color('yellow', `Couldn't remove oops from the startup list: ${e.message}`)); }
    await ask('reload');
    if (o.forget) store.forget();
    say(`${tilde(store.root)} is no longer protected.${o.forget ? ' Its history is deleted.' : ' Its history is kept, and oops on picks it up again.'}`);
    return 0;
  },
};

// Windows ignores case in names, so use the spelling that was saved.
function matchCase(store, p) {
  const lower = p.toLowerCase();
  for (const id of store.ids().reverse()) {
    const hit = Object.keys(store.load(id).files).find((f) => f.toLowerCase() === lower || f.toLowerCase().startsWith(`${lower}/`));
    if (hit) return hit.slice(0, p.length);
  }
  return p;
}

export async function main(argv) {
  if (argv[0] === '__watch') { await run(); return 0; }
  if (argv[0] === '__login') return !folders().length || (await ensure()) ? 0 : 1;
  try {
    const o = parse(argv);
    const name = o.args.shift() ?? 'list';
    if (name === 'help') { say(HELP); return 0; }
    if (name === 'version') { say(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version); return 0; }
    if (!Object.hasOwn(commands, name)) throw new Problem(`Unknown command "${name}". Try: oops help`);
    return await commands[name](o);
  } catch (e) {
    console.error(color('red', e instanceof Problem ? e.message : `oops hit a problem: ${e.message}`));
    if (process.env.OOPS_DEBUG) console.error(e);
    return 1;
  }
}
