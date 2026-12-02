// Roblox Web — standalone Chromium app for Roblox Web Play.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { ensureChromium } from './chromium.mjs';
import { CDP } from './cdp.mjs';
import { Vault } from './vault.mjs';
import { normalizeCookie, validateCookie, placeDetails, joinUrl } from './roblox.mjs';
import { parseLaunchUri, describeLaunch } from './uri.mjs';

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
  // Linux: run the window through X11/XWayland when available. Native-Wayland Chromium never gives
  // its window an icon (desktops then show a generic one), while on X11 the window icon is the page
  // favicon, which this program controls. Set to "wayland" to force native Wayland instead.
  linuxDisplay: 'x11',
  windowWidth: 1440,
  windowHeight: 900,
  // Extra command-line switches for Chromium, e.g. ["--force-device-scale-factor=1"].
  extraChromiumFlags: [],
};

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

let cookie = vault.load();          // decrypted .ROBLOSECURITY (in memory only)
let currentUser = null;             // last validated user
let chromiumInfo = null;
let chrome = null;                  // ChildProcess
let cdp = null;
let profileDir = null;
let shuttingDown = false;
let mainSession = null;             // DevTools session of the app window's page
let mainTargetId = null;
let pendingLaunch = null;           // parsed roblox link waiting to be joined

// ---------------------------------------------------------------- lifecycle
async function cleanupStaleProfiles() {
  for (const d of await fsp.readdir(DATA).catch(() => [])) {
    if (d.startsWith('profile-')) await fsp.rm(path.join(DATA, d), { recursive: true, force: true }).catch(() => {});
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
  killChrome('SIGTERM');
  const deadline = Date.now() + 4000;
  while (chrome && chrome.exitCode === null && chrome.signalCode === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  killChrome('SIGKILL');
  // Make sure every leftover child of the browser (GPU, renderers, zygote) is gone too.
  try { process.kill(-chrome?.pid, 'SIGKILL'); } catch {}
  if (profileDir) {
    for (let i = 0; i < 10; i++) {
      try { await fsp.rm(profileDir, { recursive: true, force: true }); break; }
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
async function injectCookie() {
  if (!cdp || !cookie) return;
  await cdp.send('Storage.setCookies', {
    cookies: [{
      name: '.ROBLOSECURITY',
      value: cookie,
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

// Roblox can rotate .ROBLOSECURITY while you play; keep the saved copy in sync.
async function syncRotatedCookie() {
  if (!cdp || !cookie || !currentUser) return;
  try {
    const { cookies } = await cdp.send('Storage.getCookies');
    const c = cookies.find((x) => x.name === '.ROBLOSECURITY' && x.domain.endsWith('roblox.com'));
    if (!c || !c.value || c.value === cookie) return;
    const v = await validateCookie(c.value);
    if (v.status === 'valid' && v.user.id === currentUser.id) {
      cookie = c.value;
      vault.save(cookie);
      log('Roblox refreshed your session cookie; saved the new one (encrypted).');
    }
  } catch {}
}

// ---------------------------------------------------------------- launcher API
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

async function sessionResponse() {
  if (!cookie) return { status: 'none' };
  const v = await validateCookie(cookie);
  if (v.status === 'valid') {
    currentUser = v.user;
    await injectCookie();
  } else if (v.status === 'invalid') {
    currentUser = null;
    await clearBrowserCookies();
  }
  return v;
}

const placeNames = new Map(); // placeId -> game name, for window titles

function rememberPlace(p) {
  prefs.recent = [p, ...(prefs.recent ?? []).filter((x) => x.placeId !== p.placeId)].slice(0, 8);
  prefs.lastPlaceId = p.placeId;
  savePrefs();
}

async function handleApi(route, method, body, sessionId) {
  switch (route) {
    case 'info':
      return {
        chromium: chromiumInfo && { version: chromiumInfo.version, revision: chromiumInfo.revision, channel: chromiumInfo.channel },
        spoofWindows: config.spoofWindows,
        hasSavedCookie: !!cookie,
        lastPlaceId: prefs.lastPlaceId ?? '',
        recent: prefs.recent ?? [],
      };

    case 'session':
      return sessionResponse();

    case 'gpu':
      if (body?.ok && /swiftshader/i.test(body.adapter ?? '')) log(`WARNING: WebGPU is running in software (SwiftShader), not on your GPU. Check your GPU drivers / Vulkan (vulkaninfo).`);
      else if (body?.ok) log(`WebGPU is ON — adapter: ${body.adapter || 'available'}`);
      else log(`WARNING: WebGPU is OFF (${body?.error ?? 'unknown'}). Try setting "linuxDisplay" to "wayland" (or "x11") in config.json.`);
      return { ok: true };

    case 'cookie': {
      const c = normalizeCookie(body?.cookie);
      if (!c) return { status: 'invalid', message: 'Paste your .ROBLOSECURITY cookie.' };
      const v = await validateCookie(c);
      if (v.status === 'valid') {
        cookie = c;
        currentUser = v.user;
        vault.save(cookie);
        await injectCookie();
        log(`Signed in as ${v.user.displayName} (@${v.user.name}); cookie saved encrypted.`);
      }
      return v;
    }

    case 'signout':
      cookie = null;
      currentUser = null;
      vault.clear();
      await clearBrowserCookies();
      return { ok: true };

    case 'place': {
      const id = String(body?.placeId ?? '').trim();
      if (!/^\d{1,20}$/.test(id)) return { error: 'Enter a numeric Place ID' };
      const p = await placeDetails(id, cookie);
      return p ?? { error: "Couldn't find that place." };
    }

    case 'prime-pointer-lock':
      return primePointerLock(sessionId);

    case 'place-name': {
      const id = String(body?.placeId ?? '').trim();
      if (!/^\d{1,20}$/.test(id)) return { name: null };
      if (!placeNames.has(id)) {
        const p = await placeDetails(id, cookie).catch(() => null);
        if (p?.name) placeNames.set(id, p.name);
      }
      return { name: placeNames.get(id) ?? null };
    }

    case 'play': {
      const id = String(body?.placeId ?? '').trim();
      if (!/^\d{1,20}$/.test(id)) return { error: 'Enter a numeric Place ID' };
      return startJoin({ placeId: id });
    }

    case 'pending': {
      // A roblox:// / roblox-player: link opened the app: join it once the session is valid.
      if (!pendingLaunch) return {};
      const launch = pendingLaunch;
      pendingLaunch = null;
      if (launch.open) return {};
      return startJoin(launch);
    }
  }
  return { error: `Unknown route ${route}` };
}

async function startJoin(launch) {
  const v = await sessionResponse();
  if (v.status !== 'valid') {
    if (!launch.open) pendingLaunch = launch; // join right after the user logs in
    return { error: v.message ?? 'Your cookie is no longer valid.', session: v };
  }
  let label = describeLaunch(launch);
  if (launch.placeId) {
    const id = launch.placeId;
    const p = (await placeDetails(id, cookie).catch(() => null)) ?? { placeId: id, name: `Place ${id}` };
    placeNames.set(id, p.name);
    rememberPlace({ placeId: id, name: p.name, icon: p.icon ?? null, creator: p.creator ?? null });
    label = `${p.name} (${describeLaunch(launch)})`;
  }
  log(`Joining ${label}`);
  return { url: joinUrl(launch, v.user.id), label };
}

// ---------------------------------------------------------------- single instance
// Only one copy runs. A second launch (e.g. clicking a roblox:// link while playing) hands its link
// to the running copy over an abstract unix socket (no file on disk) and exits.
const SOCKET = '\0roblox-web-' + crypto.createHash('sha256').update(ROOT).digest('hex').slice(0, 16);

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

function listenForOtherLaunches() {
  const server = net.createServer((sock) => {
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
  });
  server.on('error', (e) => dbg('instance socket error', e.message));
  server.listen(SOCKET);
  server.unref();
}

function queueLaunch(link) {
  const launch = parseLaunchUri(link);
  if (link && !launch) log(`Ignoring unrecognised link: ${link}`);
  if (launch && !launch.open) {
    pendingLaunch = launch;
    log(`Opened by link: ${describeLaunch(launch)}`);
  }
  return launch;
}

async function onLaunchRequest(link) {
  const launch = queueLaunch(link);
  if (!mainSession) return;
  // Bring the window forward; if there's something to join, go through the launcher (it checks the
  // login, then joins). A bare "open" just focuses the window.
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

async function onRequestPaused(params, sessionId) {
  const { requestId, request } = params;
  const url = new URL(request.url);
  if (!request.url.startsWith(APP_PREFIX)) {
    // A Roblox favicon: always answer with our logo.
    return fulfill(sessionId, requestId, 200, MIME['.png'], Buffer.from(ICON_DATA_URL.split(',')[1], 'base64'));
  }
  const sub = url.pathname.replace(/^\/__rbxweb\/?/, '');
  dbg('serve', request.method, sub || '(index)');
  try {
    if (sub.startsWith('api/')) {
      let body = null;
      if (request.postData) { try { body = JSON.parse(request.postData); } catch {} }
      const result = await handleApi(sub.slice(4), request.method, body, sessionId);
      return fulfill(sessionId, requestId, 200, MIME['.json'], JSON.stringify(result));
    }
    const rel = sub === '' ? 'index.html' : sub;
    const assetRoot = rel.startsWith('assets/') ? ROOT : UI;
    const file = path.normalize(path.join(assetRoot, rel));
    if (!file.startsWith(assetRoot + path.sep)) return fulfill(sessionId, requestId, 403, 'text/plain', 'Forbidden');
    const data = await fsp.readFile(file);
    return fulfill(sessionId, requestId, 200, MIME[path.extname(file)] ?? 'application/octet-stream', data);
  } catch (e) {
    dbg('serve error', e);
    return fulfill(sessionId, requestId, e.code === 'ENOENT' ? 404 : 500, 'text/plain', String(e.message ?? e));
  }
}

// ---------------------------------------------------------------- window title + icon
// In --app mode Chromium names the window after the page title and gives it the page's favicon as
// its icon; there is no switch or DevTools call to set them directly. So the program owns them by
// owning what every page reports: this script is injected (before any site code runs) into every
// top-level page and pins the title to "Roblox Web | <game>" and the favicon to our logo.
// The logo is embedded as a data: URL, so it never touches the network — no site, cache or service
// worker can make it fail (a failed favicon leaves the window with no icon at all).
const ICON_DATA_URL = 'data:image/png;base64,' + fs.readFileSync(path.join(ROOT, 'assets', 'icon.png')).toString('base64');

const PAGE_SCRIPT = `(() => {
  if (window.top !== window) return;
  const ICON = ${JSON.stringify(ICON_DATA_URL)};
  const launcher = location.pathname.startsWith('/__rbxweb/');
  let name = launcher ? 'Launcher' : 'Roblox';
  const want = () => 'Roblox Web | ' + name;
  let busy = false;
  const fix = () => {
    if (busy) return;
    busy = true;
    try {
      if (document.title !== want()) document.title = want();
      const head = document.head || document.documentElement;
      let found = false;
      for (const l of document.querySelectorAll('link[rel~="icon"], link[rel="apple-touch-icon"]')) {
        found = true;
        if (l.getAttribute('href') !== ICON) { l.type = 'image/png'; l.setAttribute('href', ICON); }
      }
      if (!found && head) {
        const l = document.createElement('link');
        l.rel = 'icon'; l.type = 'image/png'; l.setAttribute('href', ICON);
        head.appendChild(l);
      }
    } finally { busy = false; }
  };
  new MutationObserver(fix).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['href', 'rel'] });
  fix();
  // Pointer-lock notice (see primePointerLock in main.mjs for the full story).
  if (!launcher && location.origin === 'https://play.roblox.com' && location.pathname.startsWith('/games/start')) {
    const HOLD_MS = 4200;            // a bit longer than Chromium's 3.8 s notice
    let primed = false;              // Chromium currently allows silent re-locks in this tab
    let priming = false;
    let lockedAt = 0;
    let exitByPage = false;
    let deferredExit = null;
    const realExit = Document.prototype.exitPointerLock;
    // When not primed yet, keep a lock until the notice has timed out before releasing it, so
    // Chromium grants silent re-locks from then on (it only does that after a full timeout).
    Document.prototype.exitPointerLock = function () {
      if (!primed && document.pointerLockElement && lockedAt) {
        const wait = HOLD_MS - (performance.now() - lockedAt);
        if (wait > 0) {
          clearTimeout(deferredExit);
          deferredExit = setTimeout(() => { exitByPage = true; realExit.call(document); }, wait);
          return;
        }
      }
      exitByPage = true;
      return realExit.call(this);
    };
    document.addEventListener('pointerlockchange', () => {
      if (document.pointerLockElement) {
        lockedAt = performance.now();
        clearTimeout(deferredExit);
        return;
      }
      const held = lockedAt ? performance.now() - lockedAt : 0;
      if (exitByPage && held >= HOLD_MS - 300) primed = true;  // notice timed out -> silent from now on
      if (!exitByPage) primed = false;                           // Esc / focus loss: Chromium resets
      exitByPage = false;
      lockedAt = 0;
    }, true);
    // As soon as the game page has focus, take one lock during the loading screen and hold it
    // until the notice times out, so it doesn't appear later when you first right-click.
    const prime = () => {
      if (primed || priming || !document.hasFocus() || document.pointerLockElement) return;
      priming = true;
      fetch('/__rbxweb/api/prime-pointer-lock', { method: 'POST', body: '{}' })
        .then((r) => r.json()).catch(() => ({}))
        .then((j) => { priming = false; if (j && j.ok) primed = true; });
    };
    window.__rbxwebPointerHold = HOLD_MS;
    window.addEventListener('load', prime);
    window.addEventListener('focus', prime);
    setTimeout(prime, 1000);
  }
  const placeId = new URLSearchParams(location.search).get('placeId');
  if (!launcher && location.origin === 'https://play.roblox.com' && placeId && /^\\d+$/.test(placeId)) {
    fetch('/__rbxweb/api/place-name', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ placeId }) })
      .then((r) => r.json()).then((j) => { if (j && j.name) { name = j.name; fix(); } }).catch(() => {});
  }
})();`;

// ---------------------------------------------------------------- pointer-lock notice
// Chromium shows "<site> – To show your cursor, press Esc" for 3.8 s whenever a page takes a pointer
// lock (Roblox locks the mouse on right-click to turn the camera). There is no switch to disable it.
// From Chromium's PointerLockController: a lock is *silent* (no notice) when
//   1. the previous lock in this tab was released by the page itself, and
//   2. the last notice in this tab stayed up for its full 3.8 s (hide reason "timeout").
// A right-click drag is usually shorter than 3.8 s, so on its own Roblox never earns (2) and the
// notice appears on every right-click. So for each game page the app takes one lock itself during
// the loading screen (trusted gesture via DevTools), holds it until the notice has timed out, then
// releases it from the page. Every lock Roblox takes after that is silent. If you press Esc, the
// page script keeps Roblox's next lock until the notice times out, which restores silent re-locks.
async function primePointerLock(sessionId) {
  if (!sessionId) return { ok: false };
  try {
    const { result } = await cdp.send('Runtime.evaluate', {
      expression: `(async () => {
        if (document.pointerLockElement) return 'locked';
        const hold = window.__rbxwebPointerHold || 4200;
        await document.documentElement.requestPointerLock();
        const t0 = performance.now();
        while (performance.now() - t0 < hold) {
          await new Promise((r) => setTimeout(r, 100));
          if (!document.pointerLockElement) return 'interrupted';
        }
        document.exitPointerLock();
        return 'ok';
      })()`,
      userGesture: true,
      awaitPromise: true,
      returnByValue: true,
    }, sessionId);
    dbg('prime pointer lock:', result?.value);
    return { ok: result?.value === 'ok' };
  } catch (e) {
    dbg('prime pointer lock failed:', e.message);
    return { ok: false };
  }
}

// ---------------------------------------------------------------- per-target setup
function uaOverride() {
  const major = String(chromiumInfo?.version ?? '158').split('.')[0];
  const full = chromiumInfo?.version ?? `${major}.0.0.0`;
  return {
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    platform: 'Win32',
    userAgentMetadata: {
      brands: [{ brand: 'Chromium', version: major }, { brand: 'Google Chrome', version: major }, { brand: 'Not_A Brand', version: '24' }],
      fullVersionList: [{ brand: 'Chromium', version: full }, { brand: 'Google Chrome', version: full }, { brand: 'Not_A Brand', version: '24.0.0.0' }],
      platform: 'Windows',
      platformVersion: '19.0.0',
      architecture: 'x86',
      bitness: '64',
      model: '',
      mobile: false,
      wow64: false,
    },
  };
}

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
  try {
    if (type === 'page') {
      if (!mainSession) { mainSession = sessionId; mainTargetId = targetInfo.targetId; }
      await cdp.send('Fetch.enable', {
        patterns: [
          { urlPattern: `${APP_PREFIX}*`, requestStage: 'Request' },
          { urlPattern: '*://*.roblox.com/*favicon*', requestStage: 'Request' },
        ],
      }, sessionId);
      await cdp.send('Page.enable', {}, sessionId).catch(() => {});
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_SCRIPT }, sessionId).catch(() => {});
      lastUrl.set(sessionId, targetInfo.url);
      if (config.spoofWindows) await cdp.send('Emulation.setUserAgentOverride', uaOverride(), sessionId);
      // Catch workers spawned by the page (the Roblox engine runs in workers).
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId).catch(() => {});
    } else if (['worker', 'shared_worker', 'service_worker'].includes(type)) {
      // Requests a worker makes for our files/favicons are answered by us too.
      await cdp.send('Fetch.enable', {
        patterns: [
          { urlPattern: `${APP_PREFIX}*`, requestStage: 'Request' },
          { urlPattern: '*://*.roblox.com/*favicon*', requestStage: 'Request' },
        ],
      }, sessionId).catch(() => {});
      if (config.spoofWindows) await cdp.send('Network.setUserAgentOverride', uaOverride(), sessionId).catch(() => {});
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId).catch(() => {});
    }
  } catch (e) {
    dbg('setup failed', type, e.message);
  } finally {
    if (waitingForDebugger) await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
  }
  // The first window may have started loading before interception was ready; (re)load the launcher.
  if (type === 'page' && targetInfo.url.startsWith(APP_PREFIX) && !waitingForDebugger) {
    await cdp.send('Page.navigate', { url: APP_PREFIX }, sessionId).catch(() => {});
  }
}

// ---------------------------------------------------------------- main
async function main() {
  if (!PREPARE_ONLY && (await handOffToRunningInstance())) {
    console.log(QUIT ? '[roblox-web] Asked the running copy to close.' : '[roblox-web] Already running; handed the request to the open window.');
    process.exit(0);
  }
  if (QUIT) { console.log('[roblox-web] Not running.'); process.exit(0); }
  logToFileIfNoTerminal();
  console.log('\n  ROBLOX WEB  ·  standalone Web Play\n');
  chromiumInfo = await ensureChromium(path.join(ROOT, 'chromium'));
  if (PREPARE_ONLY) process.exit(0);

  listenForOtherLaunches();
  queueLaunch(LAUNCH_ARG);

  await cleanupStaleProfiles();
  profileDir = path.join(DATA, `profile-${crypto.randomBytes(6).toString('hex')}`);
  await fsp.mkdir(profileDir, { recursive: true, mode: 0o700 });

  // Which display backend Chromium uses: X11 (XWayland on Wayland desktops) unless configured
  // otherwise or no X server is available.
  const extra = (config.extraChromiumFlags ?? []).join(' ');
  const hasX = !!process.env.DISPLAY;
  const useX11 = /--ozone-platform=x11/.test(extra) || !process.env.WAYLAND_DISPLAY || (config.linuxDisplay !== 'wayland' && hasX);
  const wayland = !useX11;
  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-pipe',
    `--app=${APP_PREFIX}`,
    `--window-size=${config.windowWidth},${config.windowHeight}`,
    '--class=RobloxWeb',
    // Fresh, quiet, self-contained browser
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-extensions',
    '--disable-component-update',
    '--disable-background-networking',
    '--disable-breakpad',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
    '--disable-search-engine-choice-screen',
    '--password-store=basic',
    '--use-mock-keychain',
    '--no-service-autorun',
    '--autoplay-policy=no-user-gesture-required',
    '--test-type', // hides the "unsupported command-line flag" infobar so it looks like a native app
    // WebGPU on (Linux needs Vulkan + the unsafe-webgpu switch)
    '--enable-unsafe-webgpu',
    '--ignore-gpu-blocklist',
    '--enable-gpu-rasterization',
    '--enable-zero-copy',
    // WebGPU itself always runs on Dawn's Vulkan backend. Vulkan *compositing* only works on X11,
    // so it's enabled there and left off under native Wayland (where Chromium rejects it).
    `--enable-features=${[...(wayland ? [] : ['Vulkan', 'VulkanFromANGLE', 'DefaultANGLEVulkan']), 'SharedArrayBuffer'].join(',')}`,
    '--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,PrivacySandboxSettings4,ChromeWhatsNewUI,DesktopPWAsLinkCapturing',
    ...(wayland ? ['--ozone-platform=wayland', '--enable-wayland-ime'] : ['--ozone-platform=x11']),
    ...(config.extraChromiumFlags ?? []),
  ];
  dbg('chromium args', args.join(' '));

  chrome = spawn(chromiumInfo.binary, args, {
    detached: true,                     // own process group so we can kill every child on exit
    stdio: ['ignore', DEBUG ? 'inherit' : 'ignore', DEBUG ? 'inherit' : 'ignore', 'pipe', 'pipe'],
    env: { ...process.env, CHROME_WRAPPER: '', GOOGLE_API_KEY: 'no', GOOGLE_DEFAULT_CLIENT_ID: 'no', GOOGLE_DEFAULT_CLIENT_SECRET: 'no' },
  });
  chrome.on('error', (e) => { console.error('Failed to start Chromium:', e.message); shutdown(1); });
  chrome.on('exit', (code, signal) => {
    dbg('chromium exited', code, signal);
    shutdown(0); // closing the window (X) ends the whole program
  });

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
    // Inject straight away; the launcher re-validates it as soon as it opens.
    await injectCookie().catch(() => {});
  } else if (vault.exists()) {
    log('Saved session could not be decrypted (moved to another machine?); please enter your cookie again.');
  }
  setInterval(syncRotatedCookie, 60_000).unref();

  log(`Chromium ${chromiumInfo.version} started with a fresh profile. Close the window to quit.`);
}

main().catch((e) => {
  console.error('[roblox-web] Fatal:', e.message ?? e);
  shutdown(1);
});
