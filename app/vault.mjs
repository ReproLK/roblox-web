// Encrypts the .ROBLOSECURITY cookie at rest (AES-256-GCM).
// The key is derived (scrypt) from this machine's id, the OS user and the app folder,
// so the file is useless if copied to another machine/user/folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

function machineSecret(root) {
  let id = '';
  for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try { id = fs.readFileSync(p, 'utf8').trim(); if (id) break; } catch {}
  }
  if (!id) id = os.hostname();
  return `roblox-web|${id}|${os.userInfo().username}|${root}`;
}

export class Vault {
  constructor(file, root) {
    this.file = file;
    this.secret = machineSecret(root);
  }

  #key(salt) {
    return crypto.scryptSync(this.secret, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  }

  exists() { return fs.existsSync(this.file); }

  save(cookie) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.#key(salt), iv);
    const data = Buffer.concat([cipher.update(cookie, 'utf8'), cipher.final()]);
    const payload = {
      v: 1,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  load() {
    if (!this.exists()) return null;
    try {
      const p = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.#key(Buffer.from(p.salt, 'base64')), Buffer.from(p.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(p.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(p.data, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      return null; // corrupt, or created on another machine/user
    }
  }

  clear() { try { fs.rmSync(this.file, { force: true }); } catch {} }
}
