// Minimal X11 client (pure Node, no native modules) used for two things Chromium can't do itself:
//
//  0. The window title ("Roblox Web | <game>") without touching the page's document.title.
//     Chromium copies the page title into _NET_WM_NAME / WM_NAME; we write ours and put it back
//     whenever Chromium changes it.
//  1. A sharp window icon. On X11 Chromium writes only the 16 px page favicon into _NET_WM_ICON
//     (X11Window::SetWindowIcons uses GetRepresentation(1.0f)), so title bars and taskbars upscale a
//     16 px image. We write the app logo at 16-128 px instead, and put it back whenever Chromium
//     overwrites it (we watch PropertyNotify on the window).
//  2. Reliably bringing the window to the front (_NET_ACTIVE_WINDOW with "pager" source, which
//     window managers honour even with focus-stealing prevention), for single-instance launches.
//
// Works on X11 sessions and XWayland. Everything is best-effort: any failure just leaves the
// default behaviour.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const ATOM_CARDINAL = 6;
const ATOM_STRING = 31;
const ATOM_WM_CLASS = 67;
const ATOM_WM_NAME = 39;
const PROPERTY_NOTIFY = 28;

// ---------------------------------------------------------------- icon data
function decodePng(file) {
  const png = fs.readFileSync(file);
  let pos = 8, width = 0, height = 0, depth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (pos < png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString('latin1', pos + 4, pos + 8);
    const data = png.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      depth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (depth !== 8 || colorType !== 6 || interlace !== 0) throw new Error('icon must be 8-bit RGBA, non-interlaced PNG');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const out = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? out[y * stride + x - 4] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? out[(y - 1) * stride + x - 4] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[y * stride + x] = v & 0xff;
    }
  }
  return { width, height, rgba: out };
}

/** Area-average downscale (premultiplied, so edges don't get dark fringes). */
function resize(src, size) {
  const { width: sw, height: sh, rgba } = src;
  const out = new Float64Array(size * size * 4);
  const fx = sw / size, fy = sh / size;
  for (let dy = 0; dy < size; dy++) {
    const y0 = dy * fy, y1 = y0 + fy;
    for (let dx = 0; dx < size; dx++) {
      const x0 = dx * fx, x1 = x0 + fx;
      let r = 0, g = 0, b = 0, a = 0, wsum = 0;
      for (let sy = Math.floor(y0); sy < Math.ceil(y1); sy++) {
        const wy = Math.min(y1, sy + 1) - Math.max(y0, sy);
        for (let sx = Math.floor(x0); sx < Math.ceil(x1); sx++) {
          const w = wy * (Math.min(x1, sx + 1) - Math.max(x0, sx));
          const i = (sy * sw + sx) * 4, al = rgba[i + 3] / 255;
          r += rgba[i] * al * w; g += rgba[i + 1] * al * w; b += rgba[i + 2] * al * w; a += al * w; wsum += w;
        }
      }
      const o = (dy * size + dx) * 4;
      out[o + 3] = a / wsum;
      out[o] = a ? r / a : 0; out[o + 1] = a ? g / a : 0; out[o + 2] = a ? b / a : 0;
    }
  }
  return out;
}

/** _NET_WM_ICON payload: for each size: width, height, then ARGB pixels (uint32, little-endian). */
export function buildNetWmIcon(pngFile, sizes = [16, 24, 32, 48, 64, 128]) {
  const src = decodePng(pngFile);
  const longs = [];
  for (const s of sizes) {
    const px = s === src.width ? null : resize(src, s);
    longs.push(s, s);
    for (let i = 0; i < s * s; i++) {
      let r, g, b, a;
      if (px) { r = px[i * 4]; g = px[i * 4 + 1]; b = px[i * 4 + 2]; a = px[i * 4 + 3] * 255; }
      else { r = src.rgba[i * 4]; g = src.rgba[i * 4 + 1]; b = src.rgba[i * 4 + 2]; a = src.rgba[i * 4 + 3]; }
      longs.push(((Math.round(a) & 255) << 24 | (Math.round(r) & 255) << 16 | (Math.round(g) & 255) << 8 | (Math.round(b) & 255)) >>> 0);
    }
  }
  const buf = Buffer.alloc(longs.length * 4);
  longs.forEach((v, i) => buf.writeUInt32LE(v, i * 4));
  return buf;
}

// ---------------------------------------------------------------- connection
function readXauth(displayNum) {
  const file = process.env.XAUTHORITY || path.join(os.homedir(), '.Xauthority');
  let buf;
  try { buf = fs.readFileSync(file); } catch { return null; }
  let pos = 0;
  const str = () => { const n = buf.readUInt16BE(pos); pos += 2; const s = buf.subarray(pos, pos + n); pos += n; return s; };
  const hostname = os.hostname();
  let fallback = null;
  while (pos + 2 <= buf.length) {
    const family = buf.readUInt16BE(pos); pos += 2;
    const address = str().toString('latin1');
    const number = str().toString('latin1');
    const name = str().toString('latin1');
    const data = str();
    if (name !== 'MIT-MAGIC-COOKIE-1') continue;
    if (number !== '' && number !== String(displayNum)) continue;
    const local = family === 256 /* FamilyLocal */ || family === 65535 /* FamilyWild */;
    if (local && (address === hostname || family === 65535)) return { name, data };
    fallback ??= { name, data };
  }
  return fallback;
}

class X11 {
  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.seq = 0;
    this.pending = new Map();   // seq -> { resolve, reject }
    this.onEvent = null;
    this.closed = false;
  }

  static async connect() {
    const m = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(process.env.DISPLAY || '');
    if (!m) throw new Error(`unsupported DISPLAY "${process.env.DISPLAY}"`);
    const num = m[1];
    const tryConnect = (p) => new Promise((resolve, reject) => {
      const s = net.connect(p);
      s.once('connect', () => resolve(s));
      s.once('error', reject);
    });
    let sock;
    try { sock = await tryConnect(`\0/tmp/.X11-unix/X${num}`); }
    catch { sock = await tryConnect(`/tmp/.X11-unix/X${num}`); }
    const x = new X11(sock);
    await x.#handshake(readXauth(num));
    return x;
  }

  async #handshake(auth) {
    const name = auth ? Buffer.from(auth.name, 'latin1') : Buffer.alloc(0);
    const data = auth ? auth.data : Buffer.alloc(0);
    const pad = (n) => (4 - (n % 4)) % 4;
    const req = Buffer.alloc(12 + name.length + pad(name.length) + data.length + pad(data.length));
    req[0] = 0x6c; // little-endian
    req.writeUInt16LE(11, 2);
    req.writeUInt16LE(0, 4);
    req.writeUInt16LE(name.length, 6);
    req.writeUInt16LE(data.length, 8);
    name.copy(req, 12);
    data.copy(req, 12 + name.length + pad(name.length));
    const reply = await new Promise((resolve, reject) => {
      let acc = Buffer.alloc(0);
      const onData = (d) => {
        acc = Buffer.concat([acc, d]);
        if (acc.length < 8) return;
        const total = 8 + acc.readUInt16LE(6) * 4;
        if (acc.length < total) return;
        this.sock.off('data', onData);
        this.buf = acc.subarray(total);
        resolve(acc.subarray(0, total));
      };
      this.sock.on('data', onData);
      this.sock.once('error', reject);
      this.sock.write(req);
    });
    if (reply[0] !== 1) throw new Error(`X11 connection refused (${reply.toString('latin1', 8, 8 + reply[1]).trim() || 'authentication'})`);
    const vendorLen = reply.readUInt16LE(24);
    const nFormats = reply[29];
    const screenOff = 40 + vendorLen + ((4 - (vendorLen % 4)) % 4) + nFormats * 8;
    this.root = reply.readUInt32LE(screenOff);
    this.maxRequestBytes = reply.readUInt16LE(26) * 4;
    this.sock.on('data', (d) => this.#onData(d));
    this.sock.on('close', () => { this.closed = true; for (const p of this.pending.values()) p.reject(new Error('X11 connection closed')); this.pending.clear(); });
    this.sock.on('error', () => {});
    if (this.buf.length) this.#onData(Buffer.alloc(0));
  }

  #onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 32) {
      const kind = this.buf[0];
      const len = kind === 1 ? 32 + this.buf.readUInt32LE(4) * 4 : 32;
      if (this.buf.length < len) return;
      const msg = this.buf.subarray(0, len);
      this.buf = this.buf.subarray(len);
      const seq = msg.readUInt16LE(2);
      if (kind === 1) {
        const p = this.pending.get(seq);
        if (p) { this.pending.delete(seq); p.resolve(msg); }
      } else if (kind === 0) {
        const p = this.pending.get(seq);
        const err = new Error(`X11 error ${msg[1]}`);
        err.code = msg[1];
        if (p) { this.pending.delete(seq); p.reject(err); }
      } else if (this.onEvent) {
        this.onEvent(msg);
      }
    }
  }

  #send(buf, expectReply) {
    this.seq = (this.seq + 1) & 0xffff;
    const seq = this.seq;
    this.sock.write(buf);
    if (!expectReply) return null;
    return new Promise((resolve, reject) => this.pending.set(seq, { resolve, reject }));
  }

  async atom(name) {
    const n = Buffer.from(name, 'latin1');
    const req = Buffer.alloc(8 + n.length + ((4 - (n.length % 4)) % 4));
    req[0] = 16; req[1] = 0;
    req.writeUInt16LE(req.length / 4, 2);
    req.writeUInt16LE(n.length, 4);
    n.copy(req, 8);
    return (await this.#send(req, true)).readUInt32LE(8);
  }

  /** -> { type, format, data: Buffer, bytesAfter } */
  async getProperty(window, prop, longLength = 0x10000) {
    const req = Buffer.alloc(24);
    req[0] = 20;
    req.writeUInt16LE(6, 2);
    req.writeUInt32LE(window, 4);
    req.writeUInt32LE(prop, 8);
    req.writeUInt32LE(0, 12);           // AnyPropertyType
    req.writeUInt32LE(0, 16);
    req.writeUInt32LE(longLength, 20);
    const r = await this.#send(req, true);
    const format = r[1];
    const n = r.readUInt32LE(16) * (format / 8 || 0);
    return { type: r.readUInt32LE(8), format, bytesAfter: r.readUInt32LE(12), data: r.subarray(32, 32 + n) };
  }

  changeProperty(window, prop, type, format, data, append = false) {
    const pad = (4 - (data.length % 4)) % 4;
    const req = Buffer.alloc(24 + data.length + pad);
    req[0] = 18; req[1] = append ? 2 : 0;
    req.writeUInt16LE(req.length / 4, 2);
    req.writeUInt32LE(window, 4);
    req.writeUInt32LE(prop, 8);
    req.writeUInt32LE(type, 12);
    req[16] = format;
    req.writeUInt32LE(data.length / (format / 8), 20);
    data.copy(req, 24);
    this.#send(req, false);
  }

  selectEvents(window, mask) {
    const req = Buffer.alloc(16);
    req[0] = 2;
    req.writeUInt16LE(4, 2);
    req.writeUInt32LE(window, 4);
    req.writeUInt32LE(0x800, 8);        // CWEventMask
    req.writeUInt32LE(mask, 12);
    this.#send(req, false);
  }

  clientMessageToRoot(window, type, longs) {
    const req = Buffer.alloc(44);
    req[0] = 25; req[1] = 0;
    req.writeUInt16LE(11, 2);
    req.writeUInt32LE(this.root, 4);
    req.writeUInt32LE(0x180000, 8);     // SubstructureRedirect | SubstructureNotify
    req[12] = 33; req[13] = 32;         // ClientMessage, format 32
    req.writeUInt32LE(window, 16);
    req.writeUInt32LE(type, 20);
    longs.slice(0, 5).forEach((v, i) => req.writeUInt32LE(v >>> 0, 24 + i * 4));
    this.#send(req, false);
  }

  close() { try { this.sock.destroy(); } catch {} }
}

// ---------------------------------------------------------------- app-level helper
/**
 * Keeps the app window's icon sharp and can raise the window.
 *   const w = await startWindowManager({ wmClass: 'RobloxWeb', pid, iconPng, log })
 *   w.activate();  w.stop();
 */
export async function startWindowManager({ wmClass, pid, iconPng, title = null, log = () => {} }) {
  const x = await X11.connect();
  const [NET_WM_ICON, NET_CLIENT_LIST, NET_WM_PID, NET_ACTIVE_WINDOW, NET_WM_NAME, UTF8_STRING] = await Promise.all(
    ['_NET_WM_ICON', '_NET_CLIENT_LIST', '_NET_WM_PID', '_NET_ACTIVE_WINDOW', '_NET_WM_NAME', 'UTF8_STRING'].map((a) => x.atom(a)));
  let desiredTitle = title;
  const titleUtf8 = () => Buffer.from(desiredTitle ?? '', 'utf8');
  const titleLatin1 = () => Buffer.from((desiredTitle ?? '').replace(/[^\x20-\xff]/g, '?'), 'latin1');
  const icon = buildNetWmIcon(iconPng);
  if (icon.length + 24 > x.maxRequestBytes) throw new Error('icon too large for one X11 request');

  let window = 0;
  let stopped = false;

  const findWindow = async () => {
    const list = await x.getProperty(x.root, NET_CLIENT_LIST);
    const ids = [];
    for (let i = 0; i + 4 <= list.data.length; i += 4) ids.push(list.data.readUInt32LE(i));
    for (const id of ids) {
      try {
        const cls = await x.getProperty(id, ATOM_WM_CLASS);
        if (cls.type !== ATOM_STRING) continue;
        const parts = cls.data.toString('latin1').split('\0');
        if (parts[1] !== wmClass) continue;
        const p = await x.getProperty(id, NET_WM_PID, 1);
        if (pid && p.data.length === 4 && p.data.readUInt32LE(0) !== pid) continue;
        return id;
      } catch {}
    }
    return 0;
  };

  const isOurIcon = async () => {
    try {
      const r = await x.getProperty(window, NET_WM_ICON, 2);
      return r.format === 32 && r.data.length === 8 && r.data.readUInt32LE(0) === 16 && 8 + r.bytesAfter === icon.length;
    } catch { return true; }
  };

  const setIcon = () => { if (window) x.changeProperty(window, NET_WM_ICON, ATOM_CARDINAL, 32, icon); };
  const writeTitle = () => {
    if (!window || desiredTitle == null) return;
    x.changeProperty(window, NET_WM_NAME, UTF8_STRING, 8, titleUtf8());
    x.changeProperty(window, ATOM_WM_NAME, ATOM_STRING, 8, titleLatin1());
  };
  const titleIsOurs = async (prop) => {
    try {
      const r = await x.getProperty(window, prop, 1024);
      return r.data.equals(prop === NET_WM_NAME ? titleUtf8() : titleLatin1());
    } catch { return true; }
  };

  x.onEvent = async (ev) => {
    if ((ev[0] & 0x7f) !== PROPERTY_NOTIFY || stopped) return;
    if (ev.readUInt32LE(4) !== window) return;
    const atom = ev.readUInt32LE(8);
    if (atom === NET_WM_ICON && !(await isOurIcon())) setIcon();          // Chromium put its 16 px favicon back
    if ((atom === NET_WM_NAME || atom === ATOM_WM_NAME) && desiredTitle != null && !(await titleIsOurs(atom))) writeTitle(); // page title changed
  };

  // The window shows up a moment after Chromium starts; keep looking, then watch it.
  const poll = setInterval(async () => {
    if (stopped || x.closed) return clearInterval(poll);
    if (window) {
      // Window gone (e.g. recreated)? Look again.
      try { await x.getProperty(window, NET_WM_PID, 1); return; } catch { window = 0; }
    }
    const id = await findWindow().catch(() => 0);
    if (!id) return;
    window = id;
    x.selectEvents(window, 0x400000);   // PropertyChangeMask
    setIcon();
    writeTitle();
    log('Window icon (16-128 px) and title set.');
  }, 500);
  poll.unref();

  return {
    get window() { return window; },
    setTitle(t) { desiredTitle = t; writeTitle(); },
    activate() {
      if (!window) return false;
      // source 2 = pager/taskbar: window managers honour it even with focus-stealing prevention.
      x.clientMessageToRoot(window, NET_ACTIVE_WINDOW, [2, 0, 0, 0, 0]);
      return true;
    },
    stop() { stopped = true; clearInterval(poll); x.close(); },
  };
}
