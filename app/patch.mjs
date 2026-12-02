// Patches the downloaded Chromium so it behaves like a game client, not a browser.
//
// 1. pointerLockNotice: no "<site> – To show your cursor, press Esc" when the page locks the mouse
//    (Roblox does that on every right-click). In pointer_lock_controller.cc:
//
//      void PointerLockController::LockPointer(...) {
//          if (last_unlocked_by_target && <tab was granted silent re-lock>)
//            pointer_lock_state_ = POINTERLOCK_LOCKED_SILENTLY;   // 2: no notice
//          else
//            pointer_lock_state_ = POINTERLOCK_LOCKED;            // 1: shows the notice
//
//    The POINTERLOCK_LOCKED (1) store becomes POINTERLOCK_LOCKED_SILENTLY (2).
//
// 2. fullscreenNotice: no "Press Esc to exit full screen" (or any other exclusive-access notice).
//    ExclusiveAccessManager::GetExclusiveAccessExitBubbleType() decides which notice to show;
//    it now always returns EXCLUSIVE_ACCESS_BUBBLE_TYPE_NONE (0). Its callers (UpdateBubble,
//    EnterFullscreenModeInternal, PointerLockController) treat NONE as "no notice"; entering and
//    leaving fullscreen itself is unaffected.
//
// 4. workerPlatform (only while Windows spoofing is on): navigator.platform inside workers.
//    Pages and iframes take navigator.platform from the user-agent override ("Win32"), but workers
//    use NavigatorBase::platform(), which returns the compile-time constant kLinuxX86_64
//    ("Linux x86_64", 12 chars) on Linux builds and can't be overridden. The patch makes that
//    constant "Win32" and the length passed next to it 5. kLinuxX86_64 has exactly one reader.
//
// 3. escapeKey: Esc goes to the page instead of making Chromium leave fullscreen / release the
//    mouse, so Roblox's own Esc menu works. ExclusiveAccessManager::HandleUserKeyEvent() (called
//    from BrowserWebContentsDelegate::PreHandleKeyboardEvent) now always returns false = "not
//    handled". Fullscreen can still be left from Roblox's settings or with F11; Alt+Tab releases
//    the mouse.
//
// Update-safe: Chromium snapshot builds ship with a symbol table, so every function is found by
// name in each new build. Each patch is applied only if its target looks exactly as expected
// (one unambiguous match / a normal function prologue). Anything unexpected -> that patch is
// skipped with a log line and Chromium keeps its normal behaviour for it.
import fs from 'node:fs';

const SYM_LOCK = '_ZN21PointerLockController11LockPointer';
const SYM_SILENT = '_ZNK21PointerLockController23IsPointerLockedSilentlyEv';
const LOCKED = 1;
const LOCKED_SILENTLY = 2;

// ---------------------------------------------------------------- ELF helpers
function readElf(buf) {
  if (buf.readUInt32BE(0) !== 0x7f454c46 || buf[4] !== 2 || buf[5] !== 1) throw new Error('not a 64-bit little-endian ELF');
  const shoff = Number(buf.readBigUInt64LE(0x28));
  const shentsize = buf.readUInt16LE(0x3a);
  const shnum = buf.readUInt16LE(0x3c);
  const shstrndx = buf.readUInt16LE(0x3e);
  const sections = [];
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shentsize;
    sections.push({
      nameOff: buf.readUInt32LE(o),
      type: buf.readUInt32LE(o + 4),
      addr: Number(buf.readBigUInt64LE(o + 0x10)),
      offset: Number(buf.readBigUInt64LE(o + 0x18)),
      size: Number(buf.readBigUInt64LE(o + 0x20)),
      link: buf.readUInt32LE(o + 0x28),
      entsize: Number(buf.readBigUInt64LE(o + 0x38)),
    });
  }
  const shstr = sections[shstrndx];
  for (const s of sections) {
    const start = shstr.offset + s.nameOff;
    s.name = buf.toString('latin1', start, buf.indexOf(0, start));
  }
  return sections;
}

/** All defined symbols of `type` (2 = function, 1 = data) whose mangled name starts with `prefix`. */
function findFunctions(buf, sections, prefix, wantType = 2 /* STT_FUNC */) {
  const symtab = sections.find((s) => s.type === 2 /* SHT_SYMTAB */);
  if (!symtab) throw new Error('no symbol table (stripped build)');
  const strtab = sections[symtab.link];
  const needle = Buffer.from('\0' + prefix, 'latin1');
  const strEnd = strtab.offset + strtab.size;
  const nameOffsets = new Map();
  for (let i = buf.indexOf(needle, strtab.offset); i !== -1 && i < strEnd; i = buf.indexOf(needle, i + 1)) {
    const start = i + 1;
    nameOffsets.set(start - strtab.offset, buf.toString('latin1', start, buf.indexOf(0, start)));
  }
  if (!nameOffsets.size) return [];
  const out = [];
  for (let o = symtab.offset; o < symtab.offset + symtab.size; o += 24) {
    const name = nameOffsets.get(buf.readUInt32LE(o));
    if (name === undefined) continue;
    const type = buf[o + 4] & 0xf;
    const size = Number(buf.readBigUInt64LE(o + 16));
    if (type === wantType && size > 0) out.push({ name, va: Number(buf.readBigUInt64LE(o + 8)), size });
  }
  return out;
}

function vaToOffset(sections, va) {
  const s = sections.find((x) => x.type === 1 /* PROGBITS */ && va >= x.addr && va < x.addr + x.size);
  if (!s) throw new Error(`address 0x${va.toString(16)} not in a section`);
  return s.offset + (va - s.addr);
}

// ---------------------------------------------------------------- x86-64 pattern matching
/** Offset of pointer_lock_state_ from IsPointerLockedSilently(): `cmp dword [rdi+off], 2`. */
function stateFieldOffset(code) {
  const offs = new Set();
  for (let i = 0; i + 4 <= code.length; i++) {
    if (code[i] === 0x83 && code[i + 1] === 0x7f && code[i + 3] === LOCKED_SILENTLY) offs.add(code[i + 2]);       // disp8
    if (code[i] === 0x83 && code[i + 1] === 0xbf && i + 7 <= code.length && code[i + 6] === LOCKED_SILENTLY) offs.add(code.readInt32LE(i + 2)); // disp32
  }
  return offs.size === 1 ? [...offs][0] : null;
}

/**
 * Finds the single place in LockPointer that writes POINTERLOCK_LOCKED (1) to pointer_lock_state_.
 * Returns the code offset of the immediate byte (the `01` to turn into `02`), or an error string.
 */
function findLockedStore(code, field) {
  const disp = (i) => code[i];
  // Form A: `mov dword [base+field], 1` (C7 /0, disp8), possibly REX-prefixed.
  const directImm = (value) => {
    const hits = [];
    for (let i = 0; i + 7 <= code.length; i++) {
      if (code[i] !== 0xc7) continue;
      const modrm = code[i + 1];
      if ((modrm & 0xc0) !== 0x40 || (modrm & 0x38) !== 0 || (modrm & 7) === 4) continue; // [reg+disp8], no SIB
      if (disp(i + 2) !== field) continue;
      if (code.readUInt32LE(i + 3) === value) hits.push(i + 3);
    }
    return hits;
  };
  const a1 = directImm(LOCKED), a2 = directImm(LOCKED_SILENTLY);
  if (a1.length === 1 && a2.length >= 1) return a1[0];

  // Form B (what clang emits today): the if/else picks a register value, then one store writes it:
  //     mov r32, 1 ; jmp STORE          (or: mov r32, 1 ; STORE)
  //     ...
  //     mov r32, 2
  //   STORE: mov dword [base+field], r32
  const movImmAt = (i, value) => {               // -> { reg, imm, end } or null
    const rex = code[i] === 0x41 ? 1 : 0;
    const op = code[i + rex];
    if (op < 0xb8 || op > 0xbf || i + rex + 5 > code.length) return null;
    if (code.readUInt32LE(i + rex + 1) !== value) return null;
    return { reg: (op - 0xb8) + (rex ? 8 : 0), imm: i + rex + 1, end: i + rex + 5 };
  };
  const storeRegAt = (i) => {                    // `mov dword [base+field], r32` at i -> reg or -1
    const rex = (code[i] & 0xf0) === 0x40 ? code[i] : 0;
    if (rex & 8) return -1;                       // REX.W would be a 64-bit store
    const j = rex ? i + 1 : i;
    if (code[j] !== 0x89 || j + 3 > code.length) return -1;
    const modrm = code[j + 1];
    if ((modrm & 0xc0) !== 0x40 || (modrm & 7) === 4 || code[j + 2] !== field) return -1;
    return ((modrm >> 3) & 7) + (rex & 4 ? 8 : 0);
  };
  const stores = new Map();                       // store address -> reg (after a `mov r,2`)
  for (let i = 0; i + 6 <= code.length; i++) {
    const m = movImmAt(i, LOCKED_SILENTLY);
    if (m && storeRegAt(m.end) === m.reg) stores.set(m.end, m.reg);
  }
  const hits = [];
  for (let i = 0; i + 6 <= code.length; i++) {
    const m = movImmAt(i, LOCKED);
    if (!m) continue;
    if (storeRegAt(m.end) === m.reg) { hits.push(m.imm); continue; }          // falls into a store
    let target = -1;
    if (code[m.end] === 0xeb) target = m.end + 2 + code.readInt8(m.end + 1);   // jmp rel8
    else if (code[m.end] === 0xe9) target = m.end + 5 + code.readInt32LE(m.end + 1); // jmp rel32
    if (stores.get(target) === m.reg) hits.push(m.imm);
  }
  if (hits.length !== 1) return `expected one "locked" store, found ${hits.length} (form A: ${a1.length}/${a2.length})`;
  return hits[0];
}

// ---------------------------------------------------------------- public API
/**
 * Patches `binary` in place. `known` is the result of an earlier patch of this same build
 * ({ fileOffset }), used to recognise an already-patched binary.
 * Returns { status: 'patched'|'already'|'skipped', detail, fileOffset? }.
 * Never throws: a build it doesn't recognise just stays unmodified.
 */
export function patchPointerLockNotice(binary, known = null) {
  let buf;
  try { buf = fs.readFileSync(binary); } catch (e) { return { status: 'skipped', detail: `can't read Chromium: ${e.message}` }; }
  if (known && Number.isInteger(known.fileOffset) && buf[known.fileOffset] === LOCKED_SILENTLY) {
    return { status: 'already', detail: 'already patched', fileOffset: known.fileOffset };
  }
  try {
    const sections = readElf(buf);
    const silent = findFunctions(buf, sections, SYM_SILENT);
    const lock = findFunctions(buf, sections, SYM_LOCK).filter((f) => !/\.cold/.test(f.name));
    if (silent.length !== 1) return { status: 'skipped', detail: `IsPointerLockedSilently found ${silent.length}x` };
    if (lock.length !== 1) return { status: 'skipped', detail: `LockPointer found ${lock.length}x` };

    const sOff = vaToOffset(sections, silent[0].va);
    const field = stateFieldOffset(buf.subarray(sOff, sOff + silent[0].size));
    if (field === null || field < 0 || field > 0x7f) return { status: 'skipped', detail: 'state field offset not recognised' };

    const lOff = vaToOffset(sections, lock[0].va);
    const at = findLockedStore(buf.subarray(lOff, lOff + lock[0].size), field);
    if (typeof at === 'string') return { status: 'skipped', detail: `LockPointer: ${at}` };
    const fileOffset = lOff + at;
    if (buf[fileOffset] !== LOCKED) return { status: 'skipped', detail: 'unexpected byte at patch site' };

    const fd = fs.openSync(binary, 'r+');
    try {
      fs.writeSync(fd, Buffer.from([LOCKED_SILENTLY]), 0, 1, fileOffset);
      fs.fsyncSync(fd);
      const check = Buffer.alloc(1);
      fs.readSync(fd, check, 0, 1, fileOffset);
      if (check[0] !== LOCKED_SILENTLY) return { status: 'skipped', detail: 'write did not stick' };
    } finally {
      fs.closeSync(fd);
    }
    return { status: 'patched', fileOffset, detail: `LockPointer+0x${at.toString(16)} (file offset 0x${fileOffset.toString(16)}, state field +0x${field.toString(16)})` };
  } catch (e) {
    return { status: 'skipped', detail: e.message };
  }
}

/** Undo a patch made by patchPointerLockNotice (`known` = its { fileOffset }). */
export function unpatchPointerLockNotice(binary, known) {
  if (!known || !Number.isInteger(known.fileOffset)) return false;
  try {
    const fd = fs.openSync(binary, 'r+');
    try {
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, known.fileOffset);
      if (b[0] !== LOCKED_SILENTLY) return false;
      fs.writeSync(fd, Buffer.from([LOCKED]), 0, 1, known.fileOffset);
      return true;
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

// ---------------------------------------------------------------- "return 0" patches
// Replace a function's body with `xor eax, eax ; ret` (returns 0 / false / enum value 0).
const RETURN_ZERO = Buffer.from([0x31, 0xc0, 0xc3]);
const ENDBR64 = Buffer.from([0xf3, 0x0f, 0x1e, 0xfa]);

function entryPatchSite(buf, sections, symbol) {
  const fns = findFunctions(buf, sections, symbol).filter((f) => !/\.cold/.test(f.name));
  if (fns.length !== 1) return { error: `${symbol} found ${fns.length}x` };
  if (fns[0].size < 8) return { error: `${symbol} is unexpectedly small` };
  let off = vaToOffset(sections, fns[0].va);
  if (buf.subarray(off, off + 4).equals(ENDBR64)) off += 4;       // keep the CET landing pad
  return { off, name: fns[0].name };
}

/**
 * Makes the function named `symbol` return 0. `known` = { fileOffset, original } from an earlier
 * run on this build. Returns { status, detail, fileOffset?, original? }. Never throws.
 */
export function patchReturnZero(binary, symbol, known = null) {
  let buf;
  try { buf = fs.readFileSync(binary); } catch (e) { return { status: 'skipped', detail: `can't read Chromium: ${e.message}` }; }
  if (known && Number.isInteger(known.fileOffset) && buf.subarray(known.fileOffset, known.fileOffset + 3).equals(RETURN_ZERO)) {
    return { status: 'already', detail: 'already patched', fileOffset: known.fileOffset, original: known.original };
  }
  try {
    const sections = readElf(buf);
    const site = entryPatchSite(buf, sections, symbol);
    if (site.error) return { status: 'skipped', detail: site.error };
    const head = buf.subarray(site.off, site.off + 3);
    if (head.equals(RETURN_ZERO)) return { status: 'skipped', detail: 'already patched, but the original bytes are unknown' };
    // Expect a normal prologue (`push rbp` or `push r15..r12`/`sub rsp`) so we know it's the real entry.
    if (!(head[0] === 0x55 || (head[0] === 0x41 && head[1] >= 0x54 && head[1] <= 0x57) || (head[0] === 0x48 && head[1] === 0x83))) {
      return { status: 'skipped', detail: `unexpected function start (${head.toString('hex')})` };
    }
    const original = [...head];
    const fd = fs.openSync(binary, 'r+');
    try {
      fs.writeSync(fd, RETURN_ZERO, 0, 3, site.off);
      fs.fsyncSync(fd);
      const check = Buffer.alloc(3);
      fs.readSync(fd, check, 0, 3, site.off);
      if (!check.equals(RETURN_ZERO)) return { status: 'skipped', detail: 'write did not stick' };
    } finally { fs.closeSync(fd); }
    return { status: 'patched', fileOffset: site.off, original, detail: `${symbol} -> return 0 (file offset 0x${site.off.toString(16)})` };
  } catch (e) {
    return { status: 'skipped', detail: e.message };
  }
}

export function unpatchReturnZero(binary, known) {
  if (!known || !Number.isInteger(known.fileOffset) || !Array.isArray(known.original) || known.original.length !== 3) return false;
  try {
    const fd = fs.openSync(binary, 'r+');
    try {
      const b = Buffer.alloc(3);
      fs.readSync(fd, b, 0, 3, known.fileOffset);
      if (!b.equals(RETURN_ZERO)) return false;
      fs.writeSync(fd, Buffer.from(known.original), 0, 3, known.fileOffset);
      return true;
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

// ---------------------------------------------------------------- navigator.platform in workers
const SYM_NAVBASE_PLATFORM = '_ZNK5blink13NavigatorBase8platformEv';
const SYM_LINUX_X86_64 = '_ZN5blink12_GLOBAL__N_112kLinuxX86_64E';
const LINUX = Buffer.from('Linux x86_64\0', 'latin1');
const WIN32 = Buffer.from('Win32\0\0\0\0\0\0\0\0', 'latin1'); // same 13 bytes

export function patchNavigatorPlatform(binary, known = null) {
  let buf;
  try { buf = fs.readFileSync(binary); } catch (e) { return { status: 'skipped', detail: `can't read Chromium: ${e.message}` }; }
  if (known && Number.isInteger(known.dataOffset) && Number.isInteger(known.immOffset) &&
      buf.subarray(known.dataOffset, known.dataOffset + 13).equals(WIN32) && buf[known.immOffset] === 5) {
    return { status: 'already', detail: 'already patched', dataOffset: known.dataOffset, immOffset: known.immOffset };
  }
  try {
    const sections = readElf(buf);
    const fn = findFunctions(buf, sections, SYM_NAVBASE_PLATFORM);
    const data = findFunctions(buf, sections, SYM_LINUX_X86_64, 1 /* STT_OBJECT */);
    if (fn.length !== 1) return { status: 'skipped', detail: `NavigatorBase::platform found ${fn.length}x` };
    if (data.length !== 1) return { status: 'skipped', detail: `kLinuxX86_64 found ${data.length}x` };
    const dataOffset = vaToOffset(sections, data[0].va);
    if (!buf.subarray(dataOffset, dataOffset + 13).equals(LINUX)) return { status: 'skipped', detail: 'kLinuxX86_64 has unexpected contents' };

    const fOff = vaToOffset(sections, fn[0].va);
    const code = buf.subarray(fOff, fOff + fn[0].size);
    // `lea r64, [rip + kLinuxX86_64]` and `mov edx, 12` (the string length) must each occur once.
    let leas = 0;
    for (let i = 0; i + 7 <= code.length; i++) {
      if ((code[i] & 0xf8) !== 0x48 || code[i + 1] !== 0x8d || (code[i + 2] & 0xc7) !== 0x05) continue;
      if (fn[0].va + i + 7 + code.readInt32LE(i + 3) === data[0].va) leas++;
    }
    const movs = [];
    for (let i = 0; i + 5 <= code.length; i++) if (code[i] === 0xba && code.readUInt32LE(i + 1) === 12) movs.push(i + 1);
    if (leas !== 1 || movs.length !== 1) return { status: 'skipped', detail: `unexpected code shape (lea ${leas}, length ${movs.length})` };
    const immOffset = fOff + movs[0];

    const fd = fs.openSync(binary, 'r+');
    try {
      fs.writeSync(fd, WIN32, 0, 13, dataOffset);
      fs.writeSync(fd, Buffer.from([5]), 0, 1, immOffset);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return { status: 'patched', dataOffset, immOffset, detail: `kLinuxX86_64 -> "Win32" (file 0x${dataOffset.toString(16)}), length at 0x${immOffset.toString(16)}` };
  } catch (e) {
    return { status: 'skipped', detail: e.message };
  }
}

export function unpatchNavigatorPlatform(binary, known) {
  if (!known || !Number.isInteger(known.dataOffset) || !Number.isInteger(known.immOffset)) return false;
  try {
    const fd = fs.openSync(binary, 'r+');
    try {
      const d = Buffer.alloc(13);
      fs.readSync(fd, d, 0, 13, known.dataOffset);
      if (!d.equals(WIN32)) return false;
      fs.writeSync(fd, LINUX, 0, 13, known.dataOffset);
      fs.writeSync(fd, Buffer.from([12]), 0, 1, known.immOffset);
      return true;
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

// ---------------------------------------------------------------- all patches
export const PATCHES = [
  {
    id: 'pointerLockNotice',
    config: 'patchPointerLockNotice',
    what: 'no "To show your cursor, press Esc" notice',
    apply: (bin, known) => patchPointerLockNotice(bin, known),
    undo: (bin, known) => unpatchPointerLockNotice(bin, known),
  },
  {
    id: 'fullscreenNotice',
    config: 'patchFullscreenNotice',
    what: 'no "Press Esc to exit full screen" notice',
    apply: (bin, known) => patchReturnZero(bin, '_ZNK22ExclusiveAccessManager32GetExclusiveAccessExitBubbleTypeEv', known),
    undo: (bin, known) => unpatchReturnZero(bin, known),
  },
  {
    id: 'escapeKey',
    config: 'patchEscapeKey',
    what: "Esc goes to the game (Roblox's Esc menu works in fullscreen)",
    apply: (bin, known) => patchReturnZero(bin, '_ZN22ExclusiveAccessManager18HandleUserKeyEvent', known),
    undo: (bin, known) => unpatchReturnZero(bin, known),
  },
  {
    id: 'workerPlatform',
    config: 'spoofWindows',
    what: 'navigator.platform is "Win32" in workers too (Windows spoofing)',
    apply: (bin, known) => patchNavigatorPlatform(bin, known),
    undo: (bin, known) => unpatchNavigatorPlatform(bin, known),
  },
];

// CLI: node app/patch.mjs <path to chrome>   (applies every patch)
if (import.meta.url === `file://${process.argv[1]}`) {
  for (const p of PATCHES) {
    const r = p.apply(process.argv[2]);
    console.log(p.id.padEnd(18), r.status, '-', r.detail);
  }
}
