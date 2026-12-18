// Roblox Web — standalone Chromium app for Roblox Web Play.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { checkChromium, installChromium } from './chromium.mjs';
import { PATCHES } from './patch.mjs';
import { startWindowManager } from './x11.mjs';
import { CDP } from './cdp.mjs';
import { Vault } from './vault.mjs';
import { normalizeCookie, joinUrl } from './roblox.mjs';
import { parseLaunchUri, describeLaunch, sanitizeLaunch } from './uri.mjs';
import { chromiumArgs, userAgentOverride } from './browser.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const UI = path.join(ROOT, 'app', 'ui');
const DEBUG = !!process.env.RBXWEB_DEBUG;

// The launcher is served (via DevTools request interception) under the Roblox play origin, so the
// app window never leaves its "app scope" and Chromium never shows an origin/URL bar.
const APP_ORIGIN = 'https://play.roblox.com';
const APP_PREFIX = `${APP_ORIGIN}/__rbxweb/`;

const DEFAULT_CONFIG = {
  // Roblox Web Play only allows Chrome on Windows/macOS/Android; report Windows so Linux isn't blocked.
  spoofWindows: true,
  // Linux: run the window through X11/XWayland when available. There the app sets the window's
  // title and icon itself (app/x11.mjs) without touching Roblox's pages; native-Wayland Chromium
  // gives its window no icon at all. Set to "wayland" to force native Wayland instead.
  linuxDisplay: 'x11',
  // Patches to the downloaded Chromium (see app/patch.mjs); re-applied after every update.
  // Locking the mouse (Roblox right-click camera) never shows "To show your cursor, press Esc".
  patchPointerLockNotice: true,
  // Fullscreen never shows "Press Esc to exit full screen".
  patchFullscreenNotice: true,
  // Esc goes to the game (Roblox's Esc menu works in fullscreen) instead of leaving fullscreen /
  // releasing the mouse. Leave fullscreen from Roblox's settings or with F11.
  patchEscapeKey: true,
  // Exposes experimental WebGPU features (visible to pages). Not needed for WebGPU itself.
  enableUnsafeWebGpu: false,
  // Keep the game at full speed while the window is minimized, unfocused or covered.
  keepRunningInBackground: true,
  windowWidth: 1440,
  windowHeight: 900,
  // Extra command-line switches for Chromium, e.g. ["--force-device-scale-factor=1"].
  extraChromiumFlags: [],
};

// What the launcher's Settings tab can edit (saved to config.json; applies on the next start).
const SETTINGS_SCHEMA = [
  { key: 'spoofWindows', type: 'bool', group: 'Identity', label: 'Present as Chrome on Windows',
    help: 'Roblox only allows Web Play on Windows, macOS and Android. Turning this off reports Linux, which Roblox may block.' },
  { key: 'linuxDisplay', type: 'select', group: 'Display', label: 'Display backend',
    options: [['x11', 'X11 / XWayland (recommended)'], ['wayland', 'Native Wayland']],
    help: 'X11 lets the app set the window icon and title. Native Wayland Chromium has no window icon.' },
  { key: 'windowWidth', type: 'number', group: 'Display', label: 'Window width', min: 640, max: 7680 },
  { key: 'windowHeight', type: 'number', group: 'Display', label: 'Window height', min: 480, max: 4320 },
  { key: 'patchPointerLockNotice', type: 'bool', group: 'Chromium patches', label: 'Hide "To show your cursor, press Esc"' },
  { key: 'patchFullscreenNotice', type: 'bool', group: 'Chromium patches', label: 'Hide "Press Esc to exit full screen"' },
  { key: 'patchEscapeKey', type: 'bool', group: 'Chromium patches', label: 'Send Esc to the game',
    help: "Roblox's Esc menu works in fullscreen; leave fullscreen with F11 or Roblox's settings." },
  { key: 'keepRunningInBackground', type: 'bool', group: 'Performance', label: 'Full speed while the window is in the background' },
  { key: 'enableUnsafeWebGpu', type: 'bool', group: 'Performance', label: 'Experimental WebGPU features',
    help: 'Not needed for WebGPU. Exposes experimental features that pages can see.' },
  { key: 'extraChromiumFlags', type: 'list', group: 'Advanced', label: 'Extra Chromium flags',
    help: 'One per line, each starting with --.' },
];

const log = (...a) => console.log('[roblox-web]', ...a);
const dbg = (...a) => DEBUG && console.log('[debug]', ...a);

// Command line: `node app/main.mjs [--prepare] [roblox link]`
//   --prepare      download/update Chromium and exit (used by install.sh)
//   --quit         ask the running copy to close (used by uninstall.sh)
//   roblox link    roblox://…, roblox-player:…, or a roblox.com game link (passed by the desktop entry)
const ARGS = process.argv.slice(2);
const PREPARE_ONLY = ARGS.includes('--prepare');
const QUIT = ARGS.includes('--quit');
const LAUNCH_ARG = ARGS.find((a) => !a.startsWith('--')) ?? null;

// Started from the app menu there is no terminal: keep a log of the last run in data/.
// Called only once we know we're the running instance (a hand-off launch must not touch it).
function logToFileIfNoTerminal() {
  if (process.stdout.isTTY || PREPARE_ONLY) return;
  try {
    fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true, mode: 0o700 });
    const out = fs.createWriteStream(path.join(ROOT, 'data', 'roblox-web.log'), { flags: 'w' });
    const write = (chunk) => { out.write(chunk); return true; };
    process.stdout.write = write;
    process.stderr.write = write;
  } catch {}
}

function loadConfig() {
  const file = path.join(ROOT, 'config.json');
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

const CONFIG_FILE = path.join(ROOT, 'config.json');

/** The config as currently saved on disk (may differ from the running one until a restart). */
function readSavedConfig() {
  return { ...DEFAULT_CONFIG, ...readJson(CONFIG_FILE, {}) };
}

/** Validates launcher input against SETTINGS_SCHEMA and writes only non-default values. */
function saveConfig(values) {
  const fileValues = readJson(CONFIG_FILE, {});
  const errors = [];
  for (const f of SETTINGS_SCHEMA) {
    if (!(f.key in (values ?? {}))) continue;
    let v = values[f.key];
    if (f.type === 'bool') v = v === true;
    else if (f.type === 'select') { if (!f.options.some(([o]) => o === v)) { errors.push(`${f.label}: invalid choice`); continue; } }
    else if (f.type === 'number') {
      v = Number(v);
      if (!Number.isInteger(v) || v < f.min || v > f.max) { errors.push(`${f.label}: must be a whole number from ${f.min} to ${f.max}`); continue; }
    } else if (f.type === 'list') {
      v = (Array.isArray(v) ? v : String(v ?? '').split('\n')).map((x) => String(x).trim()).filter(Boolean);
      const bad = v.filter((x) => !x.startsWith('--') || /[\0\n]/.test(x));
      if (bad.length || v.length > 50) { errors.push(`${f.label}: each line must start with --`); continue; }
    }
    if (JSON.stringify(v) === JSON.stringify(DEFAULT_CONFIG[f.key])) delete fileValues[f.key];
    else fileValues[f.key] = v;
  }
  if (errors.length) return { errors };
  if (Object.keys(fileValues).length) fs.writeFileSync(CONFIG_FILE, JSON.stringify(fileValues, null, 2) + '\n');
  else fs.rmSync(CONFIG_FILE, { force: true });
  return { ok: true };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// ---------------------------------------------------------------- state
const config = loadConfig();
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
const vault = new Vault(path.join(DATA, 'session.enc'), ROOT);
const prefsFile = path.join(DATA, 'prefs.json');
let prefs = readJson(prefsFile, { recent: [] });
const savePrefs = () => fs.writeFileSync(prefsFile, JSON.stringify(prefs, null, 2));

// Roblox in-game settings carry-over. Each launch uses a fresh browser profile, so the localStorage
// that play.roblox.com keeps (experiment/IXP cache, and any settings Roblox stores there) would be
// lost. We snapshot it to data/roblox-storage.json and restore it into the fresh profile, the same
// way the cookie is restored. Volatile keys (tab lock, crash markers, device probe) are excluded so
// a stale one never carries over. NOTE: truly local toggles like Volume are kept only in the
// engine's in-memory filesystem by Roblox itself (a known Web Play limitation), so those can't be
// persisted from storage until Roblox stores them; account-tied settings (language, chat
// translation) already persist via your login.
const STORAGE_ORIGIN = 'https://play.roblox.com';
const storageFile = path.join(DATA, 'roblox-storage.json');
const VOLATILE_KEYS = new Set(['roblox-webclient-active-tab-v1', 'rbxPerfDeviceId.v1', 'rbxDeviceProbe.v1', 'rbxPerfSamples.v1']);
const isVolatileKey = (k) => VOLATILE_KEYS.has(k) || k.startsWith('rbx.sessionExit.');
let savedStorage = readJson(storageFile, {}); // { key: value } restored into each fresh profile

// Fast Flag overrides for the web player, merged into Roblox's flag response
// (clientsettingscdn.roblox.com/v2/settings/application/<platform>WebClientApp) when a game loads.
const fflagsFile = path.join(DATA, 'fflags.json');
let fflagOverrides = readJson(fflagsFile, {});
const FFLAG_URL_RE = /^https:\/\/clientsettingscdn\.roblox\.com\/v2\/settings\/application\/[A-Za-z]*WebClientApp(?:[/?]|$)/;
const FFLAG_NAME_RE = /^(?:[DS]?F(?:Flag|Int|String|Log)|FFlag)[A-Za-z0-9_]{1,200}$/;
let patchStatus = []; // [{ id, what, status }] for the debug bar

function gitVersion() {
  try {
    const head = fs.readFileSync(path.join(ROOT, '.git', 'HEAD'), 'utf8').trim();
    if (!head.startsWith('ref: ')) return head.slice(0, 7);
    const ref = head.slice(5);
    try { return fs.readFileSync(path.join(ROOT, '.git', ref), 'utf8').trim().slice(0, 7); } catch {}
    const packed = fs.readFileSync(path.join(ROOT, '.git', 'packed-refs'), 'utf8');
    const line = packed.split('\n').find((l) => l.endsWith(' ' + ref));
    return line ? line.slice(0, 7) : 'unknown';
  } catch { return 'unknown'; }
}

let cookie = vault.load();          // decrypted .ROBLOSECURITY (in memory only)
let currentUser = null;             // last validated user
let chromiumInfo = null;
let chrome = null;                  // ChildProcess
let cdp = null;
let profileDir = null;
let scratchDir = null;
let shuttingDown = false;
let mainSession = null;             // DevTools session of the app window's page
let mainTargetId = null;
let pendingLaunch = null;           // parsed roblox link waiting to be joined
let pendingLink = null;             // ...and the link itself, carried over if the app restarts
let chromiumUpdate = null;          // background Chromium update: { status, version, got, total, deferred, error }
let windowManager = null;           // X11 helper: window title/icon + raising the window
let useX11 = false;
let candidateCookie = null;         // a cookie the user just entered, not yet confirmed by Roblox
let windowTitle = 'Roblox Web | Launcher';

// ---------------------------------------------------------------- lifecycle
async function cleanupStaleProfiles() {
  for (const d of await fsp.readdir(DATA).catch(() => [])) {
    if (d.startsWith('profile-')) await fsp.rm(path.join(DATA, d), { recursive: true, force: true }).catch(() => {});
  }
  // Scratch dirs left in the system temp root by a previous crash (named rbxw-*, ours alone).
  const sysTmp = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  for (const d of await fsp.readdir(sysTmp).catch(() => [])) {
    if (d.startsWith('rbxw-')) await fsp.rm(path.join(sysTmp, d), { recursive: true, force: true }).catch(() => {});
  }
}

function killChrome(signal = 'SIGTERM') {
  if (!chrome || chrome.exitCode !== null || chrome.signalCode !== null) return;
  try { process.kill(-chrome.pid, signal); } catch { try { chrome.kill(signal); } catch {} }
}

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('Shutting down...');
  await saveRobloxStorage(); // capture the latest settings while the browser is still alive
  windowManager?.stop();
  killChrome('SIGTERM');
  const deadline = Date.now() + 4000;
  while (chrome && chrome.exitCode === null && chrome.signalCode === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  killChrome('SIGKILL');
  // Make sure every leftover child of the browser (GPU, renderers, zygote) is gone too.
  try { process.kill(-chrome?.pid, 'SIGKILL'); } catch {}
  for (const dir of [profileDir, scratchDir]) {
    if (!dir) continue;
    for (let i = 0; i < 10; i++) {
      try { await fsp.rm(dir, { recursive: true, force: true }); break; }
      catch { await new Promise((r) => setTimeout(r, 200)); }
    }
  }
  log('Browser data wiped. Bye!');
  process.exit(code);
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => shutdown(0));
process.on('uncaughtException', (e) => { console.error(e); shutdown(1); });
process.on('unhandledRejection', (e) => { console.error(e); });

// ---------------------------------------------------------------- cookies in the browser
async function injectCookie(value = cookie) {
  if (!cdp || !value) return;
  await cdp.send('Storage.setCookies', {
    cookies: [{
      name: '.ROBLOSECURITY',
      value,
      domain: '.roblox.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      expires: Math.floor(Date.now() / 1000) + 30 * 24 * 3600,
    }],
  });
  dbg('cookie injected');
}

async function clearBrowserCookies() {
  if (!cdp) return;
  await cdp.send('Storage.clearCookies').catch(() => {});
}

// Roblox can rotate .ROBLOSECURITY while you play; keep the saved copy in sync. The new value was set
// by Roblox's own servers in this browser, so it's stored as-is (no extra requests to Roblox).
async function syncRotatedCookie() {
  if (!cdp || !cookie || !currentUser) return;
  try {
    const { cookies } = await cdp.send('Storage.getCookies');
    const c = cookies.find((x) => x.name === '.ROBLOSECURITY' && x.domain.endsWith('roblox.com'));
    if (!c || !c.value || c.value === cookie) return;
    cookie = c.value;
    vault.save(cookie);
    log('Roblox refreshed your session cookie; saved the new one (encrypted).');
  } catch {}
}

// Snapshot play.roblox.com localStorage (filtered) so settings survive the fresh-profile wipe.
async function saveRobloxStorage() {
  if (!cdp || !mainSession) return;
  try {
    const { entries } = await cdp.send('DOMStorage.getDOMStorageItems', {
      storageId: { securityOrigin: STORAGE_ORIGIN, isLocalStorage: true },
    }, mainSession);
    if (!Array.isArray(entries)) return;
    const snap = {};
    for (const [k, v] of entries) if (!isVolatileKey(k)) snap[k] = v;
    if (JSON.stringify(snap) === JSON.stringify(savedStorage)) return;
    savedStorage = snap;
    fs.writeFileSync(storageFile, JSON.stringify(snap));
    dbg(`saved ${Object.keys(snap).length} Roblox storage keys`);
  } catch (e) {
    dbg('saveRobloxStorage failed', e.message);
  }
}

// A document-start script that seeds the saved localStorage into play.roblox.com before any Roblox
// code runs, without overwriting anything the live session already set (set-if-absent).
function storageRestoreScript() {
  const keep = Object.fromEntries(Object.entries(savedStorage).filter(([k]) => !isVolatileKey(k)));
  if (!Object.keys(keep).length) return null;
  return `(() => { if (location.origin !== ${JSON.stringify(STORAGE_ORIGIN)}) return;
    try { const s = ${JSON.stringify(keep)}; for (const k in s) if (localStorage.getItem(k) === null) localStorage.setItem(k, s[k]); } catch {} })();`;
}

// ---------------------------------------------------------------- launcher API
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

// The launcher page makes every Roblox API call itself (same origin, TLS and headers as Roblox's own
// play page). Node only holds the cookie, puts it into the browser, and starts games.
const placeNames = new Map(); // placeId -> game name, for window titles

function rememberPlace(p) {
  prefs.recent = [p, ...(prefs.recent ?? []).filter((x) => x.placeId !== p.placeId)].slice(0, 8);
  prefs.lastPlaceId = p.placeId;
  savePrefs();
}

const pickUser = (u) => (u && Number.isInteger(u.id) ? { id: u.id, name: String(u.name ?? ''), displayName: String(u.displayName ?? '') } : null);

async function handleApi(route, method, body) {
  switch (route) {
    case 'info':
      return {
        chromium: chromiumInfo && { version: chromiumInfo.stableVersion || chromiumInfo.version, revision: chromiumInfo.revision, channel: chromiumInfo.channel },
        spoofWindows: config.spoofWindows,
        lastPlaceId: prefs.lastPlaceId ?? '',
        recent: prefs.recent ?? [],
        debug: {
          app: gitVersion(),
          node: process.version,
          display: useX11 ? 'X11 (XWayland)' : 'Wayland',
          patches: patchStatus,
          fflagOverrides: Object.keys(fflagOverrides).length,
          profile: profileDir ? path.basename(profileDir) : null,
          os: `${os.type()} ${os.release()}`,
          cpu: `${os.cpus()[0]?.model ?? 'unknown'} (${os.cpus().length} threads)`,
          ram: `${Math.round(os.totalmem() / 1073741824)} GB`,
          pid: process.pid,
        },
      };

    case 'config-get': {
      const saved = readSavedConfig();
      return {
        fields: SETTINGS_SCHEMA.map((f) => ({ ...f, value: saved[f.key], default: DEFAULT_CONFIG[f.key] })),
        restartNeeded: SETTINGS_SCHEMA.some((f) => JSON.stringify(saved[f.key]) !== JSON.stringify(config[f.key])),
      };
    }

    case 'config-set':
      return saveConfig(body?.values);

    case 'restart':
      log('Restarting (settings changed).');
      setTimeout(restartApp, 150);
      return { ok: true };

    case 'fflags-get':
      return { overrides: fflagOverrides, platform: config.spoofWindows ? 'WindowsWebClientApp' : 'WebClientApp' };

    case 'fflags-set': {
      const next = {};
      for (const [k, v] of Object.entries(body?.overrides ?? {})) {
        if (!FFLAG_NAME_RE.test(k)) return { error: `"${k}" isn't a valid Fast Flag name.` };
        const val = String(v ?? '');
        if (val.length > 4000) return { error: `${k}: value too long.` };
        next[k] = val;
      }
      fflagOverrides = next;
      fs.writeFileSync(fflagsFile, JSON.stringify(next, null, 2));
      log(`Fast Flag overrides saved (${Object.keys(next).length}); they apply on the next game join.`);
      return { ok: true, count: Object.keys(next).length };
    }

    case 'session':
      // Put the saved cookie into the browser; the launcher then checks it with Roblox.
      if (!cookie) return { saved: false, undecryptable: vault.exists() };
      await injectCookie(cookie);
      return { saved: true };

    case 'session-result': {
      const user = pickUser(body?.user);
      if (body?.valid && user) {
        if (currentUser?.id !== user.id) log(`Signed in as ${user.displayName} (@${user.name}).`);
        currentUser = user;
      } else {
        currentUser = null;
        await clearBrowserCookies();
      }
      return { ok: true };
    }

    case 'cookie-try': {
      const c = normalizeCookie(body?.cookie);
      if (!c) return { error: 'Paste your .ROBLOSECURITY cookie.' };
      candidateCookie = c;
      await clearBrowserCookies();
      await injectCookie(c);
      return { ok: true };
    }

    case 'cookie-result': {
      const user = pickUser(body?.user);
      if (body?.valid && user && candidateCookie) {
        cookie = candidateCookie;
        currentUser = user;
        vault.save(cookie);
        log(`Signed in as ${user.displayName} (@${user.name}); cookie saved encrypted.`);
      } else {
        await clearBrowserCookies();
        if (cookie) await injectCookie(cookie); // keep the previous login in the browser
      }
      candidateCookie = null;
      return { ok: true };
    }

    case 'signout':
      cookie = null;
      currentUser = null;
      vault.clear();
      await clearBrowserCookies();
      return { ok: true };

    case 'gpu':
      if (body?.ok && /swiftshader/i.test(body.adapter ?? '')) log('WARNING: WebGPU is running in software (SwiftShader), not on your GPU. Check your GPU drivers / Vulkan (vulkaninfo).');
      else if (body?.ok) log(`WebGPU is ON — adapter: ${body.adapter || 'available'}`);
      else log(`WARNING: WebGPU is OFF (${body?.error ?? 'unknown'}). Try setting "linuxDisplay" to "wayland" (or "x11") in config.json.`);
      return { ok: true };

    case 'update':
      return chromiumUpdate ?? {};

    case 'update-skip':
      // Keep using the installed build this session; the download carries on and the new build is
      // used from the next launch.
      if (chromiumUpdate && chromiumUpdate.status !== 'ready') {
        chromiumUpdate.deferred = true;
        log('Chromium update skipped for this session; it will be used from the next launch.');
      }
      return { ok: true };

    case 'pending': {
      // A roblox:// / roblox-player: link opened the app: the launcher joins it once logged in.
      const launch = pendingLaunch;
      pendingLaunch = null;
      pendingLink = null;
      return launch && !launch.open ? { launch } : {};
    }

    case 'play':
      return startJoin(sanitizeLaunch(body?.launch), body?.place);
  }
  return { error: `Unknown route ${route}` };
}

function startJoin(launch, place) {
  if (launch.open) return { error: 'Nothing to join.' };
  if (!currentUser) return { error: 'Not logged in.' };
  if (!mainSession) return { error: 'The window is not ready yet.' };
  let label = describeLaunch(launch);
  if (launch.placeId) {
    const name = typeof place?.name === 'string' && place.name ? place.name.slice(0, 200) : `Place ${launch.placeId}`;
    placeNames.set(launch.placeId, name);
    rememberPlace({
      placeId: launch.placeId,
      name,
      icon: typeof place?.icon === 'string' && /^https:\/\/[a-z0-9.-]+\.rbxcdn\.com\//i.test(place.icon) ? place.icon : null,
      creator: typeof place?.creator === 'string' ? place.creator.slice(0, 100) : null,
    });
    label = `${name} (${describeLaunch(launch)})`;
  }
  log(`Joining ${label}`);
  const url = joinUrl(launch, currentUser.id);
  // Start the game the way a click on roblox.com would: a link navigation with a www.roblox.com
  // referrer (never the launcher's own address). Done after this API response is delivered.
  const session = mainSession;
  setTimeout(() => {
    cdp.send('Page.navigate', { url, referrer: 'https://www.roblox.com/', transitionType: 'link' }, session).catch(() => {});
  }, 0);
  return { ok: true, label };
}

// Relaunch the app (used after changing settings): start a new copy that waits for this one to
// release the single-instance socket, then shut this one down.
function restartApp(link = null) {
  try {
    spawn(process.execPath, [path.join(ROOT, 'app', 'main.mjs'), ...(link ? [link] : [])], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, RBXWEB_RESTART: '1' },
    }).unref();
  } catch (e) {
    log(`Couldn't relaunch: ${e.message}`);
  }
  shutdown(0);
}

// ---------------------------------------------------------------- single instance
// Only one copy runs. The first copy claims an abstract unix socket (no file on disk) the moment it
// starts, before the Chromium update check, so a launch during a long download can't start a second
// copy. A second launch hands its link (or just "show yourself") to the running copy and exits:
//   no link  -> the existing window comes to the front
//   a link   -> the existing window leaves its current game and joins the new one
// If two launches race, only one can claim the socket; the other hands off.
const SOCKET = '\0roblox-web-' + crypto.createHash('sha256').update(ROOT).digest('hex').slice(0, 16);

function claimInstance() {
  return new Promise((resolve) => {
    const server = net.createServer(onInstanceConnection);
    server.once('error', (e) => resolve(e.code === 'EADDRINUSE' ? null : 'unavailable'));
    server.listen(SOCKET, () => { server.unref(); resolve(server); });
  });
}

function onInstanceConnection(sock) {
  let buf = '';
  sock.on('data', (d) => {
    buf += d;
    if (buf.length > 65536) sock.destroy();
  });
  sock.on('end', () => {
    let msg = {};
    try { msg = JSON.parse(buf); } catch {}
    if (msg.quit) { log('Asked to quit.'); shutdown(0); return; }
    onLaunchRequest(msg.link ?? null);
  });
  sock.on('error', () => {});
}

function handOffToRunningInstance() {
  return new Promise((resolve) => {
    const sock = net.connect(SOCKET);
    sock.once('connect', () => {
      sock.end(JSON.stringify(QUIT ? { quit: true } : { link: LAUNCH_ARG }) + '\n');
      resolve(true);
    });
    sock.once('error', () => resolve(false));
  });
}

function queueLaunch(link) {
  const launch = parseLaunchUri(link);
  if (link && !launch) log(`Ignoring unrecognised link: ${link}`);
  if (launch && !launch.open) {
    pendingLaunch = launch;
    pendingLink = link;
    log(`Opened by link: ${describeLaunch(launch)}`);
  }
  return launch;
}

async function onLaunchRequest(link) {
  const launch = queueLaunch(link);
  if (!mainSession) return;
  // Bring the window forward; if there's something to join, go through the launcher (it checks the
  // login, then joins). A bare "open" just focuses the window.
  log(launch && !launch.open ? 'Another launch: switching this window to the new game.' : 'Another launch: bringing the window to the front.');
  windowManager?.activate();
  cdp.send('Page.bringToFront', {}, mainSession).catch(() => {});
  if (mainTargetId) cdp.send('Target.activateTarget', { targetId: mainTargetId }).catch(() => {});
  if (launch && !launch.open) cdp.send('Page.navigate', { url: APP_PREFIX }, mainSession).catch(() => {});
}

async function fulfill(sessionId, requestId, status, contentType, buf) {
  await cdp.send('Fetch.fulfillRequest', {
    requestId,
    responseCode: status,
    responseHeaders: [
      { name: 'Content-Type', value: contentType },
      { name: 'Cache-Control', value: 'no-store' },
    ],
    body: Buffer.from(buf).toString('base64'),
  }, sessionId).catch(() => {});
}

// /__rbxweb/ exists only for the launcher. Roblox's pages, iframes, workers and popups must not be
// able to reach it (that would reveal the app), so anything else is passed through untouched and
// gets Roblox's normal 404.
function launcherMayUse(params, sessionId) {
  if (sessionId !== mainSession || params.frameId !== mainTargetId) return false;
  if (params.resourceType === 'Document') return true;          // top-level navigation of the app window
  return (lastUrl.get(sessionId) ?? '').startsWith(APP_PREFIX); // the launcher page is what's showing
}

// Merges the Fast Flag overrides into Roblox's flag response for the game page. The launcher's own
// fetch of the flag list (for the Fast Flags tab) is left untouched so it shows Roblox's defaults.
async function onFlagsRequest(params, sessionId) {
  const { requestId } = params;
  const pass = () => cdp.send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {});
  if (params.responseStatusCode === undefined) {
    const fromLauncher = (lastUrl.get(sessionId) ?? '').startsWith(APP_PREFIX);
    if (!Object.keys(fflagOverrides).length || fromLauncher) return pass();
    return cdp.send('Fetch.continueRequest', { requestId, interceptResponse: true }, sessionId).catch(() => {});
  }
  const passResponse = () => cdp.send('Fetch.continueResponse', { requestId }, sessionId).catch(pass);
  if (params.responseStatusCode !== 200) return passResponse();
  try {
    const { body, base64Encoded } = await cdp.send('Fetch.getResponseBody', { requestId }, sessionId);
    const json = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body);
    if (!json || typeof json.applicationSettings !== 'object') return passResponse();
    for (const [k, v] of Object.entries(fflagOverrides)) json.applicationSettings[k] = String(v);
    const headers = (params.responseHeaders ?? []).filter((h) => !/^(content-length|content-encoding)$/i.test(h.name));
    await cdp.send('Fetch.fulfillRequest', {
      requestId,
      responseCode: 200,
      responseHeaders: headers,
      body: Buffer.from(JSON.stringify(json)).toString('base64'),
    }, sessionId);
    log(`Applied ${Object.keys(fflagOverrides).length} Fast Flag override(s) to the web player.`);
  } catch (e) {
    dbg('fflag merge failed', e.message);
    passResponse();
  }
}

async function onRequestPaused(params, sessionId) {
  const { requestId, request } = params;
  if (FFLAG_URL_RE.test(request.url)) return onFlagsRequest(params, sessionId);
  if (!launcherMayUse(params, sessionId)) {
    return cdp.send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {});
  }
  const url = new URL(request.url);
  const sub = url.pathname.replace(/^\/__rbxweb\/?/, '');
  dbg('serve', request.method, sub || '(index)');
  try {
    if (sub.startsWith('api/')) {
      let body = null;
      if (request.postData) { try { body = JSON.parse(request.postData); } catch {} }
      const result = await handleApi(sub.slice(4), request.method, body);
      return fulfill(sessionId, requestId, 200, MIME['.json'], JSON.stringify(result));
    }
    const rel = sub === '' ? 'index.html' : sub;
    const assetRoot = rel.startsWith('assets/') ? ROOT : UI;
    const file = path.normalize(path.join(assetRoot, rel));
    const allowedRoot = rel.startsWith('assets/') ? path.join(ROOT, 'assets') : UI;
    if (!file.startsWith(allowedRoot + path.sep)) return fulfill(sessionId, requestId, 403, 'text/plain', 'Forbidden');
    const data = await fsp.readFile(file);
    return fulfill(sessionId, requestId, 200, MIME[path.extname(file)] ?? 'application/octet-stream', data);
  } catch (e) {
    dbg('serve error', e);
    return fulfill(sessionId, requestId, e.code === 'ENOENT' ? 404 : 500, 'text/plain', String(e.message ?? e));
  }
}

// ---------------------------------------------------------------- window title + icon
// X11 (default): the app sets the window's title and icon itself through X11 (app/x11.mjs), so
// Roblox's pages are never modified. Native Wayland has no such channel, so there a small script
// prefixes the page title with "Roblox Web | " (Roblox's page can see that; it's the trade-off).
function titleFor(url) {
  if (!url || url.startsWith(APP_PREFIX)) return 'Roblox Web | Launcher';
  if (isGameUrl(url)) {
    try {
      const id = new URL(url).searchParams.get('placeId');
      return `Roblox Web | ${(id && placeNames.get(id)) || 'Roblox'}`;
    } catch {}
  }
  return 'Roblox Web';
}

function updateWindowTitle(url) {
  windowTitle = titleFor(url);
  windowManager?.setTitle(windowTitle);
}

const WAYLAND_TITLE_SCRIPT = `(() => {
  if (window.top !== window || location.pathname.startsWith('/__rbxweb/')) return;
  const P = 'Roblox Web | ';
  const fix = () => { if (!document.title.startsWith(P)) document.title = P + (document.title || 'Roblox'); };
  new MutationObserver(fix).observe(document, { subtree: true, childList: true, characterData: true });
  fix();
})();`;

// ---------------------------------------------------------------- per-target setup
// When you leave a game, Roblox sends the window to about:blank (or the roblox.com home page).
// In this app that means "go back to the launcher".
const lastUrl = new Map(); // page sessionId -> last main-frame URL

function isGameUrl(u) {
  return /^https:\/\/play\.roblox\.com\/games\/start/.test(u ?? '');
}

function onFrameNavigated({ frame }, sessionId) {
  if (!frame || frame.parentId || !sessionId) return;
  const prev = lastUrl.get(sessionId);
  lastUrl.set(sessionId, frame.url);
  dbg('navigated', prev, '->', frame.url);
  if (sessionId === mainSession) updateWindowTitle(frame.url);
  let back = false;
  if (frame.url === 'about:blank' && prev && prev !== 'about:blank') back = true;
  if (isGameUrl(prev)) {
    try {
      const u = new URL(frame.url);
      if (u.hostname === 'www.roblox.com' && /^\/(home|discover|charts|games\/\d+.*)?\/?$/.test(u.pathname)) back = true;
    } catch {}
  }
  if (back) {
    log('Left the game — back to the launcher.');
    cdp.send('Page.navigate', { url: APP_PREFIX }, sessionId).catch(() => {});
  }
}

async function setupTarget({ sessionId, targetInfo, waitingForDebugger }) {
  const { type } = targetInfo;
  dbg('attached', type, targetInfo.url);
  const ua = config.spoofWindows ? userAgentOverride(chromiumInfo) : null;
  try {
    if (type === 'page') {
      if (!mainSession) { mainSession = sessionId; mainTargetId = targetInfo.targetId; }
      await cdp.send('Fetch.enable', {
        patterns: [
          { urlPattern: `${APP_PREFIX}*`, requestStage: 'Request' },
          { urlPattern: 'https://clientsettingscdn.roblox.com/v2/settings/application/*', requestStage: 'Request' },
        ],
      }, sessionId);
      await cdp.send('Page.enable', {}, sessionId).catch(() => {});
      if (!useX11) await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: WAYLAND_TITLE_SCRIPT }, sessionId).catch(() => {});
      const restore = storageRestoreScript();
      if (restore) await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: restore }, sessionId).catch(() => {});
      await cdp.send('DOMStorage.enable', {}, sessionId).catch(() => {});
      lastUrl.set(sessionId, targetInfo.url);
      if (ua) await cdp.send('Emulation.setUserAgentOverride', ua, sessionId);
    } else if (type === 'iframe') {
      // Cross-site iframes (e.g. captcha frames) are separate targets and need the identity too.
      if (ua) {
        await cdp.send('Emulation.setUserAgentOverride', ua, sessionId)
          .catch(() => cdp.send('Network.setUserAgentOverride', ua, sessionId)).catch(() => {});
      }
    } else if (['worker', 'shared_worker', 'service_worker'].includes(type)) {
      if (ua) await cdp.send('Network.setUserAgentOverride', ua, sessionId).catch(() => {});
    }
    // Follow everything this target spawns (iframes, workers), so the identity applies everywhere.
    if (['page', 'iframe', 'worker', 'shared_worker', 'service_worker'].includes(type)) {
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId).catch(() => {});
    }
  } catch (e) {
    dbg('setup failed', type, e.message);
  } finally {
    if (waitingForDebugger) await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
  }
  // The first window may have started loading before interception was ready; (re)load the launcher.
  if (type === 'page' && sessionId === mainSession && targetInfo.url.startsWith(APP_PREFIX) && !waitingForDebugger) {
    await cdp.send('Page.navigate', { url: APP_PREFIX }, sessionId).catch(() => {});
  }
}

// ---------------------------------------------------------------- Chromium patches
// See app/patch.mjs. Runs on every launch and after every Chromium download/update. What was
// patched is remembered per Chromium revision in chromium/installed.json, so a patched build is
// recognised and a patch can be undone when its config option is turned off.
function applyChromiumPatches() {
  const stateFile = path.join(ROOT, 'chromium', 'installed.json');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  delete state.pointerLockPatch; // older format
  const stored = state.patches?.revision === chromiumInfo.revision ? state.patches.items ?? {} : {};
  const items = {};
  patchStatus = [];
  for (const p of PATCHES) {
    const known = stored[p.id] ?? null;
    if (!config[p.config]) {
      if (known && p.undo(chromiumInfo.binary, known)) log(`Chromium patch removed (${p.config} is off): ${p.what}`);
      patchStatus.push({ id: p.id, what: p.what, status: 'off' });
      continue;
    }
    const r = p.apply(chromiumInfo.binary, known);
    patchStatus.push({ id: p.id, what: p.what, status: r.status === 'skipped' ? 'skipped' : 'active' });
    if (r.status === 'patched' || r.status === 'already') {
      const { status, detail, ...where } = r;
      items[p.id] = where;
      log(`Chromium patch ${r.status === 'patched' ? 'applied' : 'active'}: ${p.what}`);
      if (r.status === 'patched') dbg(`  ${r.detail}`);
    } else {
      log(`WARNING: Chromium patch skipped (${r.detail}); this build keeps the normal behaviour for: ${p.what}`);
    }
  }
  state.patches = { revision: chromiumInfo.revision, items };
  try { fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)); } catch {}
}

// ---------------------------------------------------------------- main
async function main() {
  if (QUIT) {
    console.log((await handOffToRunningInstance()) ? '[roblox-web] Asked the running copy to close.' : '[roblox-web] Not running.');
    process.exit(0);
  }
  if (!PREPARE_ONLY) {
    let claimed = await claimInstance();
    // After a restart the previous copy may still be closing: wait for it to release the socket.
    for (let i = 0; claimed === null && process.env.RBXWEB_RESTART && i < 75; i++) {
      await new Promise((r) => setTimeout(r, 200));
      claimed = await claimInstance();
    }
    delete process.env.RBXWEB_RESTART;
    if (claimed === null) {
      const ok = await handOffToRunningInstance();
      console.log(ok ? '[roblox-web] Already running; handed the request to the open window.' : '[roblox-web] Another copy is starting up; try again in a moment.');
      process.exit(ok ? 0 : 1);
    }
  }
  logToFileIfNoTerminal();
  console.log('\n  ROBLOX WEB  ·  standalone Web Play\n');
  const chromiumDir = path.join(ROOT, 'chromium');
  const { installed, update } = await checkChromium(chromiumDir);
  chromiumInfo = installed;
  if (update && (!installed || PREPARE_ONLY)) {
    // Nothing to start yet (or ./install.sh): download now. With no window to show progress in,
    // a desktop notification says what's happening.
    if (!installed && !PREPARE_ONLY) notify('Downloading Chromium (about 250 MB). Roblox Web opens when it is done.');
    try {
      chromiumInfo = await installChromium(chromiumDir, update);
    } catch (e) {
      if (!installed) throw e;
      log(`Update failed (${e.message}); using installed r${installed.revision}.`);
    }
  } else if (update) {
    // Start straight away on the installed build; the launcher shows the update's progress.
    chromiumUpdate = { status: 'downloading', version: update.version, got: 0, total: 0, deferred: false };
  }
  applyChromiumPatches();
  if (PREPARE_ONLY) process.exit(0);

  queueLaunch(LAUNCH_ARG);

  await cleanupStaleProfiles();
  profileDir = path.join(DATA, `profile-${crypto.randomBytes(6).toString('hex')}`);
  await fsp.mkdir(profileDir, { recursive: true, mode: 0o700 });
  // Chromium's scratch files (shared-memory fallbacks, the process-singleton socket, crash dumps)
  // go under a private TMPDIR that we wipe on exit. It must be a SHORT path, because the singleton
  // socket under it has the ~108-char unix-socket limit — so it lives in the system temp root, not
  // in the (possibly deep) profile dir. Tracked in `scratchDir` and removed in shutdown().
  const sysTmp = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  scratchDir = path.join(sysTmp, `rbxw-${crypto.randomBytes(6).toString('hex')}`);
  await fsp.mkdir(scratchDir, { recursive: true, mode: 0o700 });
  // Pre-set Chromium settings in the fresh profile so the only traffic is the update check and
  // Roblox: spellcheck off (otherwise it downloads a dictionary from Google) and "Preload pages"
  // off (no predictive DNS lookups/connections, e.g. to the default search engine).
  await fsp.mkdir(path.join(profileDir, 'Default'), { recursive: true, mode: 0o700 });
  await fsp.writeFile(path.join(profileDir, 'Default', 'Preferences'), JSON.stringify({
    net: { network_prediction_options: 2 },
    browser: { enable_spellchecking: false },
    spellcheck: { dictionaries: [], dictionary: '', use_spelling_service: false },
    translate: { enabled: false },
  }), { mode: 0o600 });

  // Which display backend Chromium uses: X11 (XWayland on Wayland desktops) unless configured
  // otherwise or no X server is available.
  const extra = (config.extraChromiumFlags ?? []).join(' ');
  const hasX = !!process.env.DISPLAY;
  useX11 = /--ozone-platform=x11/.test(extra) || !process.env.WAYLAND_DISPLAY || (config.linuxDisplay !== 'wayland' && hasX);
  const args = chromiumArgs({ profileDir, appUrl: APP_PREFIX, useX11, config, chromiumInfo });
  dbg('chromium args', args.join(' '));

  chrome = spawn(chromiumInfo.binary, args, {
    detached: true,                     // own process group so we can kill every child on exit
    stdio: ['ignore', DEBUG ? 'inherit' : 'ignore', DEBUG ? 'inherit' : 'ignore', 'pipe', 'pipe'],
    env: { ...process.env, TMPDIR: scratchDir, CHROME_WRAPPER: '', GOOGLE_API_KEY: 'no', GOOGLE_DEFAULT_CLIENT_ID: 'no', GOOGLE_DEFAULT_CLIENT_SECRET: 'no' },
  });
  chrome.on('error', (e) => { console.error('Failed to start Chromium:', e.message); shutdown(1); });
  chrome.on('exit', (code, signal) => {
    dbg('chromium exited', code, signal);
    shutdown(0); // closing the window (X) ends the whole program
  });

  // X11: keep the window icon sharp (Chromium only gives X11 a 16 px favicon) and be able to raise it.
  if (useX11) {
    startWindowManager({ wmClass: 'RobloxWeb', pid: chrome.pid, iconPng: path.join(ROOT, 'assets', 'icon.png'), title: windowTitle, log: dbg })
      .then((w) => { windowManager = w; w.setTitle(windowTitle); })
      .catch((e) => log(`Window icon helper unavailable (${e.message}); using Chromium's icon.`));
  }

  cdp = new CDP(chrome.stdio[3], chrome.stdio[4]);
  cdp.on('close', () => { if (!shuttingDown) shutdown(0); });
  cdp.on('Target.attachedToTarget', (p) => { setupTarget(p); });
  cdp.on('Fetch.requestPaused', (p, sessionId) => { onRequestPaused(p, sessionId); });
  cdp.on('Page.frameNavigated', onFrameNavigated);
  // A Roblox link opened while a game is running switches games in this window: never let a
  // "Leave site?" prompt block that.
  cdp.on('Page.javascriptDialogOpening', ({ type }, sessionId) => {
    if (type === 'beforeunload') cdp.send('Page.handleJavaScriptDialog', { accept: true }, sessionId).catch(() => {});
  });
  cdp.on('Target.detachedFromTarget', ({ sessionId }) => {
    lastUrl.delete(sessionId);
    if (sessionId === mainSession) mainSession = null;
  });

  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  // Browser-wide downloads go nowhere persistent.
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {});

  if (cookie) {
    // Inject straight away; the launcher checks it with Roblox as soon as it opens.
    await injectCookie().catch(() => {});
  } else if (vault.exists()) {
    log('Saved session could not be decrypted (moved to another machine?); please enter your cookie again.');
  }
  setInterval(syncRotatedCookie, 60_000).unref();
  setInterval(saveRobloxStorage, 25_000).unref();

  log(`Chromium ${chromiumInfo.version} started with a fresh profile. Close the window to quit.`);
  if (chromiumUpdate) runChromiumUpdate(chromiumDir, update);
}

// Downloads the new Chromium while the app runs on the old one, then restarts into it (unless the
// user chose to continue without updating; then it's used from the next launch).
async function runChromiumUpdate(dir, target) {
  try {
    await installChromium(dir, target, (p) => {
      if (p.stage === 'extract') chromiumUpdate.status = 'extracting';
      else Object.assign(chromiumUpdate, { status: 'downloading', got: p.got, total: p.total });
    });
  } catch (e) {
    Object.assign(chromiumUpdate, { status: 'failed', error: e.message });
    log(`Chromium update failed (${e.message}); keeping r${chromiumInfo.revision}.`);
    return;
  }
  if (shuttingDown) return;
  if (chromiumUpdate.deferred) {
    chromiumUpdate.status = 'ready';
    log('New Chromium downloaded; it will be used from the next launch.');
    return;
  }
  chromiumUpdate.status = 'ready';
  log('Restarting into the new Chromium.');
  setTimeout(() => restartApp(pendingLink), 1500);
}

function notify(text) {
  try {
    spawn('notify-send', ['-a', 'Roblox Web', '-i', path.join(ROOT, 'assets', 'icon.png'), 'Roblox Web', text], { stdio: 'ignore', detached: true })
      .on('error', () => {}).unref();
  } catch {}
}

main().catch((e) => {
  console.error('[roblox-web] Fatal:', e.message ?? e);
  shutdown(1);
});
