// Minimal Chrome DevTools Protocol client over --remote-debugging-pipe (fd 3 / fd 4).
import { EventEmitter } from 'node:events';

export class CDP extends EventEmitter {
  #id = 0;
  #pending = new Map();
  #chunks = [];
  #out;
  closed = false;

  constructor(outStream, inStream) {
    super();
    this.#out = outStream;
    inStream.on('data', (chunk) => this.#onData(chunk));
    inStream.on('close', () => this.#onClose());
    inStream.on('error', () => this.#onClose());
    outStream.on('error', () => this.#onClose());
  }

  #onData(chunk) {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 0) continue;
      this.#chunks.push(chunk.subarray(start, i));
      const raw = Buffer.concat(this.#chunks).toString('utf8');
      this.#chunks = [];
      start = i + 1;
      let msg;
      try { msg = JSON.parse(raw); } catch { continue; }
      this.#dispatch(msg);
    }
    if (start < chunk.length) this.#chunks.push(chunk.subarray(start));
  }

  #dispatch(msg) {
    if (msg.id !== undefined) {
      const p = this.#pending.get(msg.id);
      if (!p) return;
      this.#pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
      else p.resolve(msg.result);
      return;
    }
    this.emit('event', msg);
    this.emit(msg.method, msg.params ?? {}, msg.sessionId);
  }

  #onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.#pending.values()) p.reject(new Error('DevTools pipe closed'));
    this.#pending.clear();
    this.emit('close');
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error('DevTools pipe closed'));
    const id = ++this.#id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, method });
      this.#out.write(JSON.stringify(msg) + '\0');
    });
  }
}
