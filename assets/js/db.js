/**
 * db.js — IndexedDB persistence. Everything stays on this device.
 *
 * Stores
 *   entries  : { id, type:'meal'|'expense', ts, ... }   index: by_ts
 *   photos   : { id, blob }                             (split out so entry queries stay light)
 *   kv       : { k, v }                                 (profile / settings)
 */

const DB_NAME = 'kcal-db';
const DB_VER = 1;

let _db = null;

function open() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      if (!db.objectStoreNames.contains('entries')) {
        const s = db.createObjectStore('entries', { keyPath: 'id' });
        s.createIndex('by_ts', 'ts');
        s.createIndex('by_type', 'type');
      }
      if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'k' });
      void ev;
    };
    req.onsuccess = () => { _db = req.result; resolve(_db); };
    req.onerror = () => reject(req.error);
  });
}

function tx(stores, mode) {
  return open().then((db) => db.transaction(stores, mode));
}

function done(t) {
  return new Promise((res, rej) => {
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}

function reqp(r) {
  return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}

export const uid = () =>
  Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

/* ------------------------------ entries ------------------------------ */

export async function putEntry(entry, photoBlob) {
  const t = await tx(['entries', 'photos'], 'readwrite');
  t.objectStore('entries').put(entry);
  if (photoBlob) t.objectStore('photos').put({ id: entry.id, blob: photoBlob });
  await done(t);
  return entry.id;
}

export async function deleteEntry(id) {
  const t = await tx(['entries', 'photos'], 'readwrite');
  t.objectStore('entries').delete(id);
  t.objectStore('photos').delete(id);
  await done(t);
}

/** Entries in [fromTs, toTs), newest first. */
export async function listEntries(fromTs = 0, toTs = Number.MAX_SAFE_INTEGER) {
  const t = await tx(['entries'], 'readonly');
  const idx = t.objectStore('entries').index('by_ts');
  const out = await reqp(idx.getAll(IDBKeyRange.bound(fromTs, toTs, false, true)));
  return out.sort((a, b) => b.ts - a.ts);
}

export async function getPhoto(id) {
  const t = await tx(['photos'], 'readonly');
  const rec = await reqp(t.objectStore('photos').get(id));
  return rec ? rec.blob : null;
}

export async function countEntries() {
  const t = await tx(['entries'], 'readonly');
  return reqp(t.objectStore('entries').count());
}

/* -------------------------------- kv -------------------------------- */

export async function getKV(k, fallback = null) {
  const t = await tx(['kv'], 'readonly');
  const rec = await reqp(t.objectStore('kv').get(k));
  return rec === undefined || rec === null ? fallback : rec.v;
}

export async function setKV(k, v) {
  const t = await tx(['kv'], 'readwrite');
  t.objectStore('kv').put({ k, v });
  await done(t);
}

/* ------------------------------ bulk ops ----------------------------- */

export async function exportAll() {
  const t = await tx(['entries', 'kv'], 'readonly');
  const [entries, kv] = await Promise.all([
    reqp(t.objectStore('entries').getAll()),
    reqp(t.objectStore('kv').getAll()),
  ]);
  return { app: 'kcal', version: DB_VER, exportedAt: new Date().toISOString(), entries, kv };
  // photos are intentionally excluded: they dominate size and are not needed for analysis
}

export async function importAll(payload, { merge = true } = {}) {
  if (!payload || payload.app !== 'kcal') throw new Error('不是 Kcal 的匯出檔');
  const t = await tx(['entries', 'kv'], 'readwrite');
  if (!merge) { t.objectStore('entries').clear(); t.objectStore('kv').clear(); }
  for (const e of payload.entries || []) t.objectStore('entries').put(e);
  for (const r of payload.kv || []) t.objectStore('kv').put(r);
  await done(t);
}

export async function wipe() {
  const t = await tx(['entries', 'photos', 'kv'], 'readwrite');
  t.objectStore('entries').clear();
  t.objectStore('photos').clear();
  t.objectStore('kv').clear();
  await done(t);
}

export async function usage() {
  if (!navigator.storage?.estimate) return null;
  const { usage: u, quota } = await navigator.storage.estimate();
  return { usage: u, quota };
}
