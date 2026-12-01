// Minimal in-memory File System Access API: only what archive-fs.js uses.

function domError(name) {
  const e = new Error(name);
  e.name = name;
  return e;
}

const toBytes = (chunk) => (typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk));

function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

class FakeWritable extends WritableStream {
  constructor(onCommit) {
    const chunks = [];
    super({
      write(chunk) { chunks.push(toBytes(chunk)); },
      close() { onCommit(concat(chunks)); },
    });
  }

  // FileSystemWritableFileStream adds write(); WritableStream already has close() and abort().
  async write(data) {
    const w = this.getWriter();
    try { await w.write(data); } finally { w.releaseLock(); }
  }
}

class FakeFileHandle {
  constructor(dir, name) {
    this.kind = 'file';
    this.dir = dir;
    this.name = name;
  }

  async getFile() {
    const bytes = this.dir.files.get(this.name);
    if (!bytes) throw domError('NotFoundError');
    return { size: bytes.length, text: async () => new TextDecoder().decode(bytes) };
  }

  async createWritable() {
    const err = this.dir.failWrites.get(this.name);
    if (err) throw err;
    return new FakeWritable((bytes) => this.dir.files.set(this.name, bytes));
  }
}

export class FakeDirectoryHandle {
  constructor(name = 'archive') {
    this.kind = 'directory';
    this.name = name;
    this.files = new Map();
    this.dirs = new Map();
    this.failWrites = new Map();
    this.permission = 'granted';
    this.grantOnRequest = false;
  }

  async getDirectoryHandle(name, { create = false } = {}) {
    if (!this.dirs.has(name)) {
      if (!create) throw domError('NotFoundError');
      this.dirs.set(name, new FakeDirectoryHandle(name));
    }
    return this.dirs.get(name);
  }

  async getFileHandle(name, { create = false } = {}) {
    if (!this.files.has(name)) {
      if (!create) throw domError('NotFoundError');
      this.files.set(name, new Uint8Array(0)); // like Chrome: create makes an empty file immediately
    }
    return new FakeFileHandle(this, name);
  }

  async removeEntry(name) {
    if (!this.files.delete(name) && !this.dirs.delete(name)) throw domError('NotFoundError');
  }

  async *entries() {
    for (const [n, d] of this.dirs) yield [n, d];
    for (const n of this.files.keys()) yield [n, new FakeFileHandle(this, n)];
  }

  async queryPermission() {
    return this.permission;
  }

  async requestPermission() {
    if (this.grantOnRequest) this.permission = 'granted';
    return this.permission;
  }

  text(name) {
    return new TextDecoder().decode(this.files.get(name));
  }
}
