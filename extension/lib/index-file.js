// index.csv written in one pass from every session.json in the archive.
import { readText, writeText } from './archive-fs.js';
import { indexRowsFor, rebuildIndexText } from './csv.js';

export async function rebuildIndex(root) {
  const names = [];
  for await (const [name, handle] of root.entries()) {
    if (handle.kind === 'directory' && !name.startsWith('_')) names.push(name);
  }
  const rows = [];
  for (const name of names.sort()) {
    let session = null;
    try {
      session = JSON.parse((await readText(await root.getDirectoryHandle(name), 'session.json')) || 'null');
    } catch {
      session = null;
    }
    if (session && Array.isArray(session.items)) rows.push(...indexRowsFor({ ...session, folderName: name }));
  }
  await writeText(root, 'index.csv', rebuildIndexText(await readText(root, 'index.csv'), rows));
  return rows.length;
}
