// Starts the watcher at login, in the way each system expects:
//   Windows  the per-user startup list that Task Manager shows
//   macOS    a LaunchAgent
//   Linux    a systemd user service
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, sha } from './store.js';

export const customHome = !!process.env.OOPS_HOME;
const SUFFIX = customHome ? `-${sha(process.platform === 'win32' ? HOME.toLowerCase() : HOME).slice(0, 8)}` : '';
const SCRIPT = fileURLToPath(new URL('../bin/oops.js', import.meta.url));

// Homebrew and others delete the versioned folder that execPath names when Node is updated, so
// prefer the path on PATH that leads to it. fnm's are made for one terminal and don't last.
function nodePath() {
  const real = fs.realpathSync(process.execPath);
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const file = path.join(dir, 'node');
    if (!path.isAbsolute(dir) || /fnm_multishells|^\/(tmp|run)\//.test(dir)) continue;
    try { if (fs.realpathSync(file) === real) return file; } catch { /* not here */ }
  }
  return process.execPath;
}

function windows() {
  const KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion';
  const RUN = `${KEY}\\Run`;
  const APPROVED = `${KEY}\\Explorer\\StartupApproved\\Run`; // where Task Manager records its on/off switch
  const MAX_COMMAND = 260; // Windows ignores longer entries
  const name = `oops${SUFFIX}`;
  const system = (exe) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);
  const reg = (...args) => spawnSync(system('reg.exe'), args, { encoding: 'utf8', windowsHide: true });
  const check = (r) => { if (r.status !== 0) throw new Error((r.stderr || r.error?.message || 'Windows refused').trim()); };
  return {
    name,
    enable() {
      // conhost --headless keeps a console window from flashing up at login.
      const command = `${system('conhost.exe')} --headless "${process.execPath}" "${SCRIPT}" __login${customHome ? ` "${HOME}"` : ''}`;
      if (command.length > MAX_COMMAND) throw new Error('the path to oops is too long for Windows to start it at login');
      check(reg('add', RUN, '/v', name, '/t', 'REG_SZ', '/d', command, '/f'));
    },
    exists: () => reg('query', RUN, '/v', name).status === 0,
    remove: () => check(reg('delete', RUN, '/v', name, '/f')),
    // Task Manager keeps the entry and marks it with an odd first byte.
    switchedOff: () => /REG_BINARY\s+.[13579BDF]/i.test(reg('query', APPROVED, '/v', name).stdout ?? '') && 'in Task Manager, under Startup apps',
  };
}

function mac() {
  const name = `com.github.devtarun.oops${SUFFIX}`;
  const file = path.join(os.homedir(), 'Library', 'LaunchAgents', `${name}.plist`);
  const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return {
    name,
    file,
    enable() {
      const args = [nodePath(), SCRIPT, '__watch', HOME].map((a) => `    <string>${xml(a)}</string>`).join('\n');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${name}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`, { mode: 0o644 });
    },
    exists: () => fs.existsSync(file),
    remove: () => fs.rmSync(file),
    switchedOff: () => false, // macOS doesn't say
  };
}

function linux() {
  const name = `oops${SUFFIX}.service`;
  const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user');
  const file = path.join(dir, name);
  const link = path.join(dir, 'default.target.wants', name); // what `systemctl --user enable` makes
  const quote = (s) => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
  const linked = () => !!fs.lstatSync(link, { throwIfNoEntry: false });
  return {
    name,
    file,
    enable() {
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.writeFileSync(file, `[Unit]
Description=oops, undo for any folder

[Service]
ExecStart=${[nodePath(), SCRIPT, '__watch', HOME].map(quote).join(' ')}

[Install]
WantedBy=default.target
`, { mode: 0o644 });
      if (!linked()) fs.symlinkSync(file, link);
    },
    exists: () => fs.existsSync(file),
    remove() { fs.rmSync(link, { force: true }); fs.rmSync(file); },
    switchedOff: () => !linked() && 'in systemd',
  };
}

const platform = { win32: windows, darwin: mac, linux }[process.platform];
// Linux without systemd, such as most containers, has no common way to do this.
export const supported = !!platform && (process.platform !== 'linux' || fs.existsSync('/run/systemd/system'));
const entry = supported ? platform() : null;

export const NAME = entry?.name;
export const FILE = entry?.file;
export const exists = () => !!entry?.exists();
export const switchedOff = () => entry?.switchedOff() || false; // or where it was switched off
export const enable = () => entry.enable(); // throws if the entry can't be made
export const disable = () => { if (exists()) entry.remove(); };
// Node or oops may have moved since the entry was made. One that was switched off stays off.
export const refresh = () => { if (exists() && !switchedOff()) entry.enable(); };
