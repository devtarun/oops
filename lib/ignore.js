// Decides what is left out of snapshots, using .gitignore syntax.

// Never saved, and cannot be re-included.
export const HARD_SKIP = new Set(['.git', '.hg', '.svn']);

// Skipped by default. `!name/` in .oopsignore brings one back.
const DEFAULTS = `
node_modules/
.venv/
venv/
__pycache__/
.next/
.nuxt/
.turbo/
.cache/
.gradle/
.tox/
.mypy_cache/
.pytest_cache/
.parcel-cache/
.svelte-kit/
.DS_Store
Thumbs.db
*.swp
*~
`;

const escape = (s) => s.replace(/[.+^${}()|[\]\\*?/]/g, '\\$&');

function toRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        while (pattern[i + 1] === '*') i++;
        if (pattern[i + 1] === '/') { i++; out += '(?:.*/)?'; } else out += '.*';
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 2);
      if (end === -1) { out += '\\['; continue; }
      const body = pattern.slice(i + 1, end).replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/^!/, '^');
      out += `[${body}]`;
      i = end;
    } else if (c === '\\' && i + 1 < pattern.length) out += escape(pattern[++i]);
    else out += escape(c);
  }
  return new RegExp(`^${out}$`, process.platform === 'win32' ? 'i' : '');
}

// `base` is the folder holding the ignore file, relative to the root ('' for the root).
export function parseRules(text, base = '') {
  const rules = [];
  for (let line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    line = line.replace(/(?<!\\)\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1);
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.includes('/');
    if (line.startsWith('/')) line = line.slice(1);
    if (!line) continue;
    try {
      rules.push({ regex: toRegex(anchored ? line : `**/${line}`), negate, dirOnly, base });
    } catch { /* an invalid pattern matches nothing, as in git */ }
  }
  return rules;
}

export const defaultRules = () => parseRules(DEFAULTS);

// Returns true (ignored), false (re-included) or null (no rule applies). The last match wins.
export function verdict(rules, path, isDir) {
  for (let i = rules.length - 1; i >= 0; i--) {
    const { regex, negate, dirOnly, base } = rules[i];
    if (dirOnly && !isDir) continue;
    if (base && !path.startsWith(`${base}/`)) continue;
    if (regex.test(base ? path.slice(base.length + 1) : path)) return !negate;
  }
  return null;
}
