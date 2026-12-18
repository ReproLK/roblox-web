// Keeps a private, portable Chromium build inside ./chromium (never installed system-wide).
// Source: official Chromium snapshot builds (commondatastorage.googleapis.com/chromium-browser-snapshots),
// pinned to the newest snapshot at or below the current *Stable* Chromium release, so it only
// re-downloads when a new stable Chromium ships instead of on every commit.
// When a build is already installed, the app starts on it and downloads the update in the
// background (showing progress in the launcher), then restarts into the new build.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';

const SNAP_PLATFORM = 'Linux_x64';
const SNAP_ZIP = 'chrome-linux.zip';
const SNAP_DIR = 'chrome-linux';
const SNAP_BASE = 'https://commondatastorage.googleapis.com/chromium-browser-snapshots';
const SNAP_LIST = 'https://www.googleapis.com/storage/v1/b/chromium-browser-snapshots/o';
const DASH = 'https://chromiumdash.appspot.com/fetch_releases?channel=Stable&platform=Linux&num=1';

const log = (...a) => console.log('[chromium]', ...a);

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.json();
}

async function exists(url) {
  try {
    const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
    return r.ok;
  } catch { return false; }
}

async function listRevisions(prefix) {
  const revs = [];
  let pageToken;
  do {
    const u = new URL(SNAP_LIST);
    u.searchParams.set('prefix', `${SNAP_PLATFORM}/${prefix}`);
    u.searchParams.set('delimiter', '/');
    u.searchParams.set('fields', 'prefixes,nextPageToken');
    if (pageToken) u.searchParams.set('pageToken', pageToken);
    const j = await getJson(u);
    for (const p of j.prefixes ?? []) {
      const n = Number(p.split('/')[1]);
      if (Number.isInteger(n)) revs.push(n);
    }
    pageToken = j.nextPageToken;
  } while (pageToken);
  return revs;
}

/**
 * Newest snapshot revision <= the current stable branch position.
 * Only when there is no Chromium at all (first install) and the stable release can't be found
 * does it fall back to the newest snapshot: an existing build is never replaced by an unreleased one.
 */
async function resolveTarget({ allowSnapshot }) {
  try {
    const [rel] = await getJson(DASH);
    const pos = rel.chromium_main_branch_position;
    const s = String(pos);
    for (const cut of [2, 3, 4]) {
      const revs = (await listRevisions(s.slice(0, -cut)))
        .filter((r) => r <= pos && r > pos - 20000)
        .sort((a, b) => b - a);
      for (const rev of revs.slice(0, 15)) {
        if (await exists(`${SNAP_BASE}/${SNAP_PLATFORM}/${rev}/${SNAP_ZIP}`)) {
          return { revision: rev, version: rel.version, channel: 'stable' };
        }
      }
    }
    throw new Error(`no snapshot build found for stable ${rel.version}`);
  } catch (e) {
    if (!allowSnapshot) throw new Error(`could not find the current stable release: ${e.message}`);
    log('Could not resolve stable release, falling back to latest snapshot:', e.message);
  }
  const r = await fetch(`${SNAP_BASE}/${SNAP_PLATFORM}/LAST_CHANGE`, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`LAST_CHANGE -> HTTP ${r.status}`);
  return { revision: Number((await r.text()).trim()), version: null, channel: 'snapshot' };
}

function fmtMB(n) { return (n / 1048576).toFixed(1) + ' MB'; }

async function download(url, dest, onProgress) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Download failed: HTTP ${r.status}`);
  const total = Number(r.headers.get('content-length')) || 0;
  let got = 0, lastPrint = 0;
  const out = fs.createWriteStream(dest);
  const tty = process.stdout.isTTY;
  await new Promise((resolve, reject) => {
    const body = Readable.fromWeb(r.body);
    body.on('data', (c) => {
      got += c.length;
      const now = Date.now();
      if (now - lastPrint > 250) {
        lastPrint = now;
        onProgress?.({ stage: 'download', got, total });
        const pct = total ? ` ${((got / total) * 100).toFixed(0)}%` : '';
        const line = `[chromium] Downloading ${fmtMB(got)}${total ? ' / ' + fmtMB(total) : ''}${pct}`;
        if (tty) process.stdout.write('\r' + line + '   ');
      }
    });
    body.on('error', reject);
    out.on('error', reject);
    out.on('finish', resolve);
    body.pipe(out);
  });
  if (tty) process.stdout.write('\n');
  log(`Downloaded ${fmtMB(got)}`);
}

// Runs without blocking, so the app (and its update screen) stays responsive while unpacking.
function run(cmd, args) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'inherit'] });
    p.on('error', () => resolve(false));
    p.on('exit', (code) => resolve(code === 0));
  });
}

async function extract(zip, dir) {
  if (!(await run('unzip', ['-q', '-o', zip, '-d', dir]))) {
    // Fallback: python's zipfile, then restore exec bits.
    if (!(await run('python3', ['-I', '-m', 'zipfile', '-e', zip, dir]))) throw new Error('Could not extract Chromium (need `unzip` or `python3`)');
    for (const f of ['chrome', 'chrome_crashpad_handler', 'chrome_sandbox', 'chrome-wrapper', 'xdg-mime', 'xdg-settings']) {
      try { fs.chmodSync(path.join(dir, SNAP_DIR, f), 0o755); } catch {}
    }
  }
}

function binaryFor(baseDir, revision) {
  return path.join(baseDir, String(revision), SNAP_DIR, 'chrome');
}

/**
 * Looks at the local Chromium and checks for the current stable one, without downloading.
 * Returns { installed, update }:
 *   installed  the usable local build ({ binary, revision, version, ... }) or null
 *   update     the build to download ({ revision, version, channel }) or null when up to date
 * Works offline as long as some build was downloaded before.
 */
export async function checkChromium(baseDir) {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error(`Only linux x64 is supported (this is ${process.platform}/${process.arch})`);
  }
  await fsp.mkdir(baseDir, { recursive: true });
  const stateFile = path.join(baseDir, 'installed.json');
  let state = null;
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  const installed = state && fs.existsSync(binaryFor(baseDir, state.revision))
    ? { binary: binaryFor(baseDir, state.revision), ...state } : null;

  // Nothing is running yet: clear out older builds (kept until now in case they were running
  // while an update downloaded) and leftovers of an interrupted download or extract.
  for (const d of await fsp.readdir(baseDir)) {
    if ((/^\d+$/.test(d) && d !== String(state?.revision)) || /^download-\d+\.zip$|^\.extract-\d+$/.test(d)) {
      await fsp.rm(path.join(baseDir, d), { recursive: true, force: true }).catch(() => {});
    }
  }

  log('Checking for the newest Chromium...');
  let target;
  try {
    target = await resolveTarget({ allowSnapshot: !installed });
  } catch (e) {
    if (!installed) throw e;
    log(`Update check failed (${e.message}); using installed r${installed.revision}.`);
    return { installed, update: null };
  }

  // Up to date only when it is exactly the build for the current stable release: a different
  // revision (including a newer, unreleased snapshot from an older version of this app) is replaced.
  if (installed && installed.revision === target.revision) {
    // Remember the Chrome Stable version this build corresponds to (the snapshot binary itself
    // reports x.y.z.0); the app uses it for the browser's reported full version.
    if (target.version && installed.stableVersion !== target.version) {
      installed.stableVersion = target.version;
      try { fs.writeFileSync(stateFile, JSON.stringify({ ...state, stableVersion: target.version }, null, 2)); } catch {}
    }
    log(`Up to date: Chromium ${installed.stableVersion ?? installed.version ?? ''} (r${installed.revision})`);
    return { installed, update: null };
  }
  return { installed, update: target };
}

/**
 * Downloads and unpacks `target` (from checkChromium) and makes it the installed build.
 * The previous build stays on disk (it may be running) and is removed on the next launch.
 * onProgress({ stage: 'download' | 'extract', got, total }) reports progress.
 */
export async function installChromium(baseDir, target, onProgress) {
  log(`Downloading Chromium ${target.version ?? ''} (r${target.revision}) into ${baseDir}`);
  const zip = path.join(baseDir, `download-${target.revision}.zip`);
  const tmpDir = path.join(baseDir, `.extract-${target.revision}`);
  const finalDir = path.join(baseDir, String(target.revision));
  try {
    await download(`${SNAP_BASE}/${SNAP_PLATFORM}/${target.revision}/${SNAP_ZIP}`, zip, onProgress);
    await fsp.rm(tmpDir, { recursive: true, force: true });
    log('Extracting...');
    onProgress?.({ stage: 'extract' });
    await extract(zip, tmpDir);
    await fsp.rm(finalDir, { recursive: true, force: true });
    await fsp.rename(tmpDir, finalDir);
  } catch (e) {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw e;
  } finally {
    await fsp.rm(zip, { force: true }).catch(() => {});
  }

  // Detect the real version string from the binary.
  let version = target.version;
  const v = spawnSync(binaryFor(baseDir, target.revision), ['--version'], { encoding: 'utf8' });
  const m = /([\d.]+)/.exec(v.stdout ?? '');
  if (m) version = m[1];

  const state = { revision: target.revision, version, stableVersion: target.version ?? null, channel: target.channel, installedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(baseDir, 'installed.json'), JSON.stringify(state, null, 2));
  log(`Ready: Chromium ${version} (r${target.revision})`);
  return { binary: binaryFor(baseDir, target.revision), ...state };
}

/** Check, and download straight away if needed (first install, and ./install.sh). */
export async function ensureChromium(baseDir) {
  const { installed, update } = await checkChromium(baseDir);
  if (!update) return installed;
  try {
    return await installChromium(baseDir, update);
  } catch (e) {
    if (!installed) throw e;
    log(`Update failed (${e.message}); using installed r${installed.revision}.`);
    return installed;
  }
}
