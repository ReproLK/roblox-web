// Keeps a private, portable Chromium build inside ./chromium (never installed system-wide).
// Source: official Chromium snapshot builds (commondatastorage.googleapis.com/chromium-browser-snapshots),
// pinned to the newest snapshot at or below the current *Stable* Chromium release, so it only
// re-downloads when a new stable Chromium ships instead of on every commit.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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

/** Newest snapshot revision <= the current stable branch position. */
async function resolveTarget() {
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
  } catch (e) {
    log('Could not resolve stable release, falling back to latest snapshot:', e.message);
  }
  const r = await fetch(`${SNAP_BASE}/${SNAP_PLATFORM}/LAST_CHANGE`, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`LAST_CHANGE -> HTTP ${r.status}`);
  return { revision: Number((await r.text()).trim()), version: null, channel: 'snapshot' };
}

function fmtMB(n) { return (n / 1048576).toFixed(1) + ' MB'; }

async function download(url, dest) {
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

function extract(zip, dir) {
  let r = spawnSync('unzip', ['-q', '-o', zip, '-d', dir], { stdio: 'inherit' });
  if (r.error || r.status !== 0) {
    // Fallback: python's zipfile, then restore exec bits.
    r = spawnSync('python3', ['-I', '-m', 'zipfile', '-e', zip, dir], { stdio: 'inherit' });
    if (r.error || r.status !== 0) throw new Error('Could not extract Chromium (need `unzip` or `python3`)');
    for (const f of ['chrome', 'chrome_crashpad_handler', 'chrome_sandbox', 'chrome-wrapper', 'xdg-mime', 'xdg-settings']) {
      try { fs.chmodSync(path.join(dir, SNAP_DIR, f), 0o755); } catch {}
    }
  }
}

function binaryFor(baseDir, revision) {
  return path.join(baseDir, String(revision), SNAP_DIR, 'chrome');
}

/**
 * Ensures the newest Chromium is present locally. Returns { binary, revision, version }.
 * Works offline as long as some build was downloaded before.
 */
export async function ensureChromium(baseDir) {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error(`Only linux x64 is supported (this is ${process.platform}/${process.arch})`);
  }
  await fsp.mkdir(baseDir, { recursive: true });
  const stateFile = path.join(baseDir, 'installed.json');
  let installed = null;
  try { installed = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  const installedOk = installed && fs.existsSync(binaryFor(baseDir, installed.revision));

  log('Checking for the newest Chromium...');
  let target;
  try {
    target = await resolveTarget();
  } catch (e) {
    if (installedOk) {
      log(`Update check failed (${e.message}); using installed r${installed.revision}.`);
      return { binary: binaryFor(baseDir, installed.revision), ...installed };
    }
    throw e;
  }

  if (installedOk && installed.revision >= target.revision) {
    // Remember the Chrome Stable version this build corresponds to (the snapshot binary itself
    // reports x.y.z.0); the app uses it for the browser's reported full version.
    if (target.version && installed.revision === target.revision && installed.stableVersion !== target.version) {
      installed.stableVersion = target.version;
      try { fs.writeFileSync(stateFile, JSON.stringify(installed, null, 2)); } catch {}
    }
    log(`Up to date: Chromium ${installed.stableVersion ?? installed.version ?? ''} (r${installed.revision})`);
    return { binary: binaryFor(baseDir, installed.revision), ...installed };
  }

  log(`${installedOk ? 'Updating' : 'Installing'} Chromium ${target.version ?? ''} (r${target.revision}) into ${baseDir}`);
  const zip = path.join(baseDir, `download-${target.revision}.zip`);
  const tmpDir = path.join(baseDir, `.extract-${target.revision}`);
  const finalDir = path.join(baseDir, String(target.revision));
  try {
    await download(`${SNAP_BASE}/${SNAP_PLATFORM}/${target.revision}/${SNAP_ZIP}`, zip);
    await fsp.rm(tmpDir, { recursive: true, force: true });
    log('Extracting...');
    extract(zip, tmpDir);
    await fsp.rm(finalDir, { recursive: true, force: true });
    await fsp.rename(tmpDir, finalDir);
  } catch (e) {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    if (installedOk) {
      log(`Update failed (${e.message}); using installed r${installed.revision}.`);
      return { binary: binaryFor(baseDir, installed.revision), ...installed };
    }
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
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

  // Remove older builds.
  for (const d of await fsp.readdir(baseDir)) {
    if (/^\d+$/.test(d) && d !== String(target.revision)) {
      await fsp.rm(path.join(baseDir, d), { recursive: true, force: true }).catch(() => {});
    }
  }
  log(`Ready: Chromium ${version} (r${target.revision})`);
  return { binary: binaryFor(baseDir, target.revision), ...state };
}
