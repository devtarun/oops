// Starts the watcher at login, through the per-user startup list that Task Manager shows.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, sha } from './store.js';

const KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion';
const RUN = `${KEY}\\Run`;
const APPROVED = `${KEY}\\Explorer\\StartupApproved\\Run`; // where Task Manager records its on/off switch
const MAX_COMMAND = 260; // Windows ignores longer entries

export const supported = process.platform === 'win32';
export const customHome = !!process.env.OOPS_HOME;
export const NAME = customHome ? `oops-${sha(HOME.toLowerCase()).slice(0, 8)}` : 'oops';

const system = (exe) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);
const reg = (...args) => spawnSync(system('reg.exe'), args, { encoding: 'utf8', windowsHide: true });

// Throws if the entry can't be made.
export function enable() {
  const script = fileURLToPath(new URL('../bin/oops.js', import.meta.url));
  // conhost --headless keeps a console window from flashing up at login.
  const command = `${system('conhost.exe')} --headless "${process.execPath}" "${script}" __login${customHome ? ` "${HOME}"` : ''}`;
  if (command.length > MAX_COMMAND) throw new Error('the path to oops is too long for Windows to start it at login');
  const r = reg('add', RUN, '/v', NAME, '/t', 'REG_SZ', '/d', command, '/f');
  if (r.status !== 0) throw new Error((r.stderr || r.error?.message || 'Windows refused').trim());
}

export const exists = () => supported && reg('query', RUN, '/v', NAME).status === 0;

export function disable() {
  if (!exists()) return;
  const r = reg('delete', RUN, '/v', NAME, '/f');
  if (r.status !== 0) throw new Error((r.stderr || 'Windows refused').trim());
}

// Task Manager keeps the entry and marks it with an odd first byte.
export const switchedOff = () => supported && /REG_BINARY\s+.[13579BDF]/i.test(reg('query', APPROVED, '/v', NAME).stdout ?? '');
