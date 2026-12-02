// Desktop registration used by install.sh / uninstall.sh.
//
//   node app/desktop.mjs install     register "Roblox Web" in the app menu + as roblox:// handler
//   node app/desktop.mjs uninstall   undo all of that (restores the previous roblox:// handlers)
//
// Everything the app needs lives in this folder. The only things touched outside it are the two
// spots a Linux desktop reads app registrations from:
//   ~/.local/share/applications/roblox-web.desktop   a symlink to ./roblox-web.desktop
//   ~/.config/mimeapps.list                           "x-scheme-handler/roblox(-player)=roblox-web.desktop"
// (plus asking the desktop to refresh its app cache).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const APP_FILE = 'roblox-web.desktop';
const LOCAL_ENTRY = path.join(ROOT, APP_FILE);
const STATE_FILE = path.join(DATA, 'install-state.json');
const SCHEMES = ['x-scheme-handler/roblox', 'x-scheme-handler/roblox-player'];

const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const APPS_DIR = path.join(dataHome, 'applications');
const MENU_LINK = path.join(APPS_DIR, APP_FILE);
const MIMEAPPS = path.join(configHome, 'mimeapps.list');

const say = (...a) => console.log('  ', ...a);

// ---------------------------------------------------------------- mimeapps.list (tiny INI editor)
function readIni(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  const sections = [];
  let cur = { name: null, lines: [] };
  sections.push(cur);
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*\[(.+)\]\s*$/);
    if (m) { cur = { name: m[1], lines: [] }; sections.push(cur); } else cur.lines.push(line);
  }
  return sections;
}

function writeIni(file, sections) {
  let out = '';
  for (const s of sections) {
    if (s.name !== null) out += `[${s.name}]\n`;
    const lines = [...s.lines];
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    if (lines.length) out += lines.join('\n') + '\n';
    if (s.name !== null) out += '\n';
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, out.replace(/\n{3,}/g, '\n\n'));
}

function section(sections, name) {
  let s = sections.find((x) => x.name === name);
  if (!s) { s = { name, lines: [] }; sections.push(s); }
  return s;
}

function getKey(s, key) {
  const line = s.lines.find((l) => l.split('=')[0].trim() === key);
  return line ? line.slice(line.indexOf('=') + 1).trim() : undefined;
}

function setKey(s, key, value) {
  const i = s.lines.findIndex((l) => l.split('=')[0].trim() === key);
  if (value === undefined) { if (i >= 0) s.lines.splice(i, 1); return; }
  if (i >= 0) { s.lines[i] = `${key}=${value}`; return; }
  let at = s.lines.length;
  while (at > 0 && s.lines[at - 1].trim() === '') at--; // keep it inside the section's block
  s.lines.splice(at, 0, `${key}=${value}`);
}

const list = (v) => (v ?? '').split(';').map((x) => x.trim()).filter(Boolean);

// ---------------------------------------------------------------- helpers
function execArg(p) {
  // Desktop Entry spec quoting.
  return /[\s"'`$\\<>|&;()*?#~]/.test(p) ? `"${p.replace(/(["`$\\])/g, '\\$1')}"` : p;
}

function refreshDesktop() {
  const run = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore', timeout: 20000 });
  // Only refresh the mime cache if the desktop already keeps one there (don't create new files).
  if (fs.existsSync(path.join(APPS_DIR, 'mimeinfo.cache'))) run('update-desktop-database', ['-q', APPS_DIR]);
  run('kbuildsycoca6', []);
  run('kbuildsycoca5', []);
  run('xdg-desktop-menu', ['forceupdate']);
}

// ---------------------------------------------------------------- install
function install() {
  const node = process.execPath;
  const entry = [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=Roblox Web',
    'GenericName=Roblox Player',
    'Comment=Play Roblox in a standalone Chromium window (Web Play)',
    `TryExec=${node}`,
    `Exec=${execArg(node)} ${execArg(path.join(ROOT, 'app', 'main.mjs'))} %u`,
    `Path=${ROOT}`,
    `Icon=${path.join(ROOT, 'assets', 'icon.png')}`,
    'Terminal=false',
    'Categories=Game;',
    'Keywords=roblox;game;web;player;',
    `MimeType=${SCHEMES.join(';')};`,
    'StartupNotify=true',
    'StartupWMClass=RobloxWeb',
    '',
  ].join('\n');
  fs.writeFileSync(LOCAL_ENTRY, entry, { mode: 0o755 });
  say(`App entry:      ${LOCAL_ENTRY}`);

  fs.mkdirSync(APPS_DIR, { recursive: true });
  try {
    const st = fs.lstatSync(MENU_LINK);
    if (!st.isSymbolicLink() && fs.readFileSync(MENU_LINK, 'utf8') !== entry) {
      fs.renameSync(MENU_LINK, `${MENU_LINK}.bak`);
      say(`(an existing ${APP_FILE} was kept as ${APP_FILE}.bak)`);
    } else fs.rmSync(MENU_LINK, { force: true });
  } catch {}
  fs.symlinkSync(LOCAL_ENTRY, MENU_LINK);
  say(`App menu link:  ${MENU_LINK} -> ${LOCAL_ENTRY}`);

  // Make us the handler for roblox:// and roblox-player: links, remembering what was there before.
  const ini = readIni(MIMEAPPS);
  const defaults = section(ini, 'Default Applications');
  const added = section(ini, 'Added Associations');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
  state.previousDefaults ??= {};
  for (const scheme of SCHEMES) {
    const prev = getKey(defaults, scheme);
    if (!(scheme in state.previousDefaults)) {
      state.previousDefaults[scheme] = prev && !list(prev).includes(APP_FILE) ? prev : null;
    }
    setKey(defaults, scheme, `${APP_FILE};`);
    const assoc = list(getKey(added, scheme)).filter((x) => x !== APP_FILE);
    setKey(added, scheme, [APP_FILE, ...assoc].join(';') + ';');
  }
  writeIni(MIMEAPPS, ini);
  fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  say(`Link handler:   roblox:// and roblox-player: -> Roblox Web  (${MIMEAPPS})`);
  const replaced = Object.entries(state.previousDefaults).filter(([, v]) => v);
  if (replaced.length) say(`                (previous handler ${replaced.map(([, v]) => v).join(', ')} is restored on uninstall)`);

  refreshDesktop();
}

// ---------------------------------------------------------------- uninstall
function uninstall() {
  try {
    const st = fs.lstatSync(MENU_LINK);
    if (st.isSymbolicLink() || fs.readFileSync(MENU_LINK, 'utf8').includes(ROOT)) {
      fs.rmSync(MENU_LINK, { force: true });
      say(`Removed ${MENU_LINK}`);
    }
  } catch {}
  if (fs.existsSync(`${MENU_LINK}.bak`)) {
    fs.renameSync(`${MENU_LINK}.bak`, MENU_LINK);
    say(`Restored the earlier ${APP_FILE}`);
  }

  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
  if (fs.existsSync(MIMEAPPS)) {
    const ini = readIni(MIMEAPPS);
    for (const name of ['Default Applications', 'Added Associations', 'Removed Associations']) {
      const s = ini.find((x) => x.name === name);
      if (!s) continue;
      for (const scheme of SCHEMES) {
        const rest = list(getKey(s, scheme)).filter((x) => x !== APP_FILE);
        if (name === 'Default Applications' && state.previousDefaults?.[scheme]) {
          setKey(s, scheme, state.previousDefaults[scheme]);
        } else {
          setKey(s, scheme, rest.length ? rest.join(';') + ';' : undefined);
        }
      }
    }
    writeIni(MIMEAPPS, ini);
    say(`Removed the roblox:// handler from ${MIMEAPPS}${Object.values(state.previousDefaults ?? {}).some(Boolean) ? ' (previous handler restored)' : ''}`);
  }
  fs.rmSync(LOCAL_ENTRY, { force: true });
  refreshDesktop();
}

const cmd = process.argv[2];
if (cmd === 'install') install();
else if (cmd === 'uninstall') uninstall();
else { console.error('usage: node app/desktop.mjs install|uninstall'); process.exit(2); }
