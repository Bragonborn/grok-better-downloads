// File System Access helpers for the archive folder (spec §3.1). Handle persisted in IndexedDB.

const DB_NAME = 'grok-archiver';
const STORE = 'handles';
const ROOT_KEY = 'archive-root';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idb(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function saveRootHandle(handle) {
  await idb('readwrite', (store) => store.put(handle, ROOT_KEY));
}

export async function loadRootHandle() {
  return (await idb('readonly', (store) => store.get(ROOT_KEY))) || null;
}

export async function permissionState(handle, request = false) {
  const opts = { mode: 'readwrite' };
  let state = await handle.queryPermission(opts);
  if (state !== 'granted' && request) state = await handle.requestPermission(opts);
  return state;
}

export async function findSessionFolder(root, suffix) {
  for await (const [name, handle] of root.entries()) {
    if (handle.kind === 'directory' && name.endsWith('_' + suffix)) return handle;
  }
  return null;
}

export async function getOrCreateSessionFolder(root, folderName, suffix) {
  return (await findSessionFolder(root, suffix)) || root.getDirectoryHandle(folderName, { create: true });
}

export async function fileSize(dir, name) {
  try {
    const fh = await dir.getFileHandle(name);
    return (await fh.getFile()).size;
  } catch (e) {
    if (e.name === 'NotFoundError' || e.name === 'TypeMismatchError') return null;
    throw e;
  }
}

export async function readText(dir, name) {
  try {
    const fh = await dir.getFileHandle(name);
    return await (await fh.getFile()).text();
  } catch (e) {
    if (e.name === 'NotFoundError') return null;
    throw e;
  }
}

export async function writeText(dir, name, text) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  try {
    await w.write(text);
    await w.close();
  } catch (e) {
    await w.abort().catch(() => {});
    throw e;
  }
}

export async function writeStream(dir, name, stream) {
  const fh = await dir.getFileHandle(name, { create: true });
  try {
    const w = await fh.createWritable();
    await stream.pipeTo(w); // commits on close; aborts (discarding the data) on error
  } catch (e) {
    await dir.removeEntry(name).catch(() => {});
    throw e;
  }
  return fileSize(dir, name);
}
