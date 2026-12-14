/**
 * db.js — persistence, either on this device or in Firestore.
 *
 * Local stores (always present)
 *   entries  : { id, type:'meal'|'expense', ts, ... }   index: by_ts
 *   photos   : { id, blob }     photos NEVER leave the device, see below
 *   kv       : { k, v }         profile / settings
 *
 * Firestore layout (used when firebase-config.js is filled in)
 *   users/{key}                 { name, createdAt, lastSeen }
 *   users/{key}/entries/{id}    the same entry shape, plus updatedAt
 *   users/{key}/kv/{key}        { v, updatedAt }
 *
 * Photos sync too, as base64 in users/{key}/photos/{id}. A Firestore document is
 * capped at 1 MiB, so the caller must compress below PHOTO_MAX_BYTES first --
 * see fitPhoto() in app.js. Keeping them in a document rather than Firebase
 * Storage means one service and one set of rules; the cost is that a photo has
 * to fit inside a document, which is exactly what the compression buys.
 *
 * They are written to this device AS WELL, which is both the offline copy and
 * the fast path: reads check IndexedDB first and only fall back to Firestore,
 * caching what comes back so the second view of another device's photo is local
 * too.
 *
 * Conflict handling is last-write-wins via updatedAt. Two devices editing the
 * same record concurrently means the later write survives and the earlier one is
 * lost. That is a real limitation, not an absence of one; it is the right
 * trade-off for a meal log and the wrong one for anything that must reconcile.
 */

import { FIREBASE_CONFIG, FIREBASE_SDK, firebaseConfigured } from './firebase-config.js';

const DB_NAME = 'kcal-db';
const DB_VER = 1;

/**
 * Settings that belong to the device, not the person.
 *
 * Syncing these would be actively wrong: `theme` is a per-screen preference,
 * `cloud` is an override for this browser's recognition endpoint, `pendingScan`
 * holds a Blob that cannot go in a document at all, and `user` is the answer to
 * "who is signed in HERE", which is per-device by definition.
 */
const DEVICE_KEYS = new Set(['theme', 'cloud', 'pendingScan', 'user']);

/**
 * Largest photo that may be uploaded, as raw bytes before base64.
 *
 * A Firestore document caps at 1 MiB (1,048,576 bytes) including field names and
 * encoding overhead, and base64 inflates by 4/3. 640 KB raw becomes about 853 KB
 * encoded, leaving room for the rest of the document. Anything larger is refused
 * here rather than failing inside the SDK with an opaque error.
 */
export const PHOTO_MAX_BYTES = 640 * 1024;

/**
 * Why the last photo upload failed, if it did.
 *
 * Surfaced so the UI can say "saved, but the photo stayed on this device"
 * instead of either lying or saying nothing. Most often this is the photos rule
 * not being published yet.
 */
let _photoSyncError = null;
export const photoSyncError = () => _photoSyncError;
export const clearPhotoSyncError = () => { _photoSyncError = null; };

let _db = null;

function open() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('entries')) {
        const s = db.createObjectStore('entries', { keyPath: 'id' });
        s.createIndex('by_ts', 'ts');
        s.createIndex('by_type', 'type');
      }
      if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'k' });
    };
    req.onsuccess = () => { _db = req.result; resolve(_db); };
    req.onerror = () => reject(req.error);
  });
}

const tx = (stores, mode) => open().then((db) => db.transaction(stores, mode));

const done = (t) => new Promise((res, rej) => {
  t.oncomplete = () => res();
  t.onerror = () => rej(t.error);
  t.onabort = () => rej(t.error);
});

const reqp = (r) => new Promise((res, rej) => {
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});

export const uid = () =>
  Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

/* ------------------------------- accounts ------------------------------ */

/**
 * Turn a typed name into a document id.
 *
 * Case and surrounding spaces are folded away so that "Ian", "ian " and "ian"
 * are one person. Without that, a capitalisation slip silently opens a second,
 * empty account, which presents as "all my records are gone" -- the worst
 * possible reading of a working app.
 *
 * Firestore also rejects some ids outright: anything containing '/', the names
 * '.' and '..', and the reserved __*__ pattern. Those are mapped rather than
 * refused, so an awkward name still works instead of erroring at save time.
 */
export function userKey(name) {
  const trimmed = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  const safe = trimmed
    .toLowerCase()
    .replace(/[/\\]/g, '-')
    .replace(/^__(.*)__$/, 'u_$1')
    .replace(/^\.{1,2}$/, 'dot');
  // 1500 bytes is Firestore's limit; CJK is 3 bytes a character in UTF-8.
  return [...safe].slice(0, 200).join('');
}

let _user = null;          // { key, name } or null for local-only mode

export const currentUser = () => (_user ? { ..._user } : null);
export const isCloud = () => !!(firebaseConfigured() && _user);

/* ------------------------------- firestore ------------------------------ */

let _fs = null;            // the firestore module namespace
let _store = null;         // the Firestore instance

/**
 * Load the SDK on demand.
 *
 * Deliberately dynamic: with the placeholder config left in place the app makes
 * no network request for Firebase at all and behaves exactly as the offline
 * version did.
 */
async function firestore() {
  if (_store) return { fs: _fs, store: _store };
  const base = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK}`;
  const [{ initializeApp, getApps }, fs] = await Promise.all([
    import(`${base}/firebase-app.js`),
    import(`${base}/firebase-firestore.js`),
  ]);
  const app = getApps().length ? getApps()[0] : initializeApp(FIREBASE_CONFIG);
  // Offline cache, shared across tabs. Without the multi-tab manager a second
  // tab silently falls back to memory-only and the two disagree about state.
  _store = fs.initializeFirestore(app, {
    localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() }),
  });
  _fs = fs;
  return { fs: _fs, store: _store };
}

const userDoc = (fs, store) => fs.doc(store, 'users', _user.key);
const entriesCol = (fs, store) => fs.collection(store, 'users', _user.key, 'entries');
const kvCol = (fs, store) => fs.collection(store, 'users', _user.key, 'kv');
const photoCol = (fs, store) => fs.collection(store, 'users', _user.key, 'photos');

const blobToB64 = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1]);
  r.onerror = () => rej(new Error('無法讀取照片'));
  r.readAsDataURL(blob);
});

const b64ToBlob = (b64, mime = 'image/jpeg') => {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
};

/** Sign in, which here means nothing more than choosing whose records to show. */
export async function setUser(name) {
  const key = userKey(name);
  if (!key) throw new Error('請輸入名稱');
  _user = { key, name: String(name).trim().replace(/\s+/g, ' ') };
  await setKV('user', _user);
  if (firebaseConfigured()) {
    const { fs, store } = await firestore();
    // merge, so re-signing in does not wipe createdAt.
    await fs.setDoc(userDoc(fs, store), {
      name: _user.name,
      createdAt: fs.serverTimestamp(),
      lastSeen: fs.serverTimestamp(),
    }, { merge: true });
  }
  return _user;
}

export async function signOut() {
  _user = null;
  await setKV('user', null);
}

/** Restore whoever was signed in on this device. */
export async function restoreUser() {
  const saved = await getKV('user', null);
  if (saved?.key) _user = { key: saved.key, name: saved.name || saved.key };
  return currentUser();
}

/** Every name that has records, so the sign-in screen can offer them. */
export async function listUsers() {
  if (!firebaseConfigured()) return [];
  const { fs, store } = await firestore();
  const snap = await fs.getDocs(fs.collection(store, 'users'));
  return snap.docs
    .map((d) => ({ key: d.id, name: d.data()?.name || d.id }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-TW'));
}

/* ------------------------------- entries ------------------------------- */

export async function putEntry(entry, photoBlob) {
  // Local first and unconditionally: it is the copy that works offline and the
  // one every later read hits before touching the network.
  if (photoBlob) {
    if (photoBlob.size > PHOTO_MAX_BYTES) {
      throw new Error(`照片 ${Math.round(photoBlob.size / 1024)} KB 超過上限 ${Math.round(PHOTO_MAX_BYTES / 1024)} KB，請先壓縮`);
    }
    const t = await tx(['photos'], 'readwrite');
    t.objectStore('photos').put({ id: entry.id, blob: photoBlob });
    await done(t);
  }
  if (isCloud()) {
    const { fs, store } = await firestore();
    await fs.setDoc(fs.doc(entriesCol(fs, store), entry.id), { ...entry, updatedAt: Date.now() });
    if (photoBlob) {
      // After the record on purpose: a photo with no record is invisible, while
      // a record with no photo still shows everything else.
      //
      // And NOT fatal. The photos rule has to be published separately, so this
      // write can be denied on a project whose rules are a version behind --
      // letting that reject would lose the meal itself over a thumbnail. The
      // local copy is already saved, so the only thing missed is cross-device
      // sync of the image.
      try {
        await fs.setDoc(fs.doc(photoCol(fs, store), entry.id), {
          b64: await blobToB64(photoBlob),
          mime: photoBlob.type || 'image/jpeg',
          bytes: photoBlob.size,
          updatedAt: Date.now(),
        });
      } catch (e) {
        _photoSyncError = e?.message || String(e);
        console.warn('[kcal] 照片沒有同步到雲端，但已存在這台裝置：', _photoSyncError);
      }
    }
  } else {
    const t = await tx(['entries'], 'readwrite');
    t.objectStore('entries').put(entry);
    await done(t);
  }
  return entry.id;
}

export async function deleteEntry(id) {
  const t = await tx(['photos'], 'readwrite');
  t.objectStore('photos').delete(id);
  await done(t);
  if (isCloud()) {
    const { fs, store } = await firestore();
    await fs.deleteDoc(fs.doc(entriesCol(fs, store), id));
    await fs.deleteDoc(fs.doc(photoCol(fs, store), id)).catch(() => {});
  } else {
    const t2 = await tx(['entries'], 'readwrite');
    t2.objectStore('entries').delete(id);
    await done(t2);
  }
}

/** Entries in [fromTs, toTs), newest first. */
export async function listEntries(fromTs = 0, toTs = Number.MAX_SAFE_INTEGER) {
  if (isCloud()) {
    const { fs, store } = await firestore();
    const snap = await fs.getDocs(fs.query(
      entriesCol(fs, store),
      fs.where('ts', '>=', fromTs),
      fs.where('ts', '<', toTs),
      fs.orderBy('ts', 'desc'),
    ));
    return snap.docs.map((d) => d.data());
  }
  const t = await tx(['entries'], 'readonly');
  const idx = t.objectStore('entries').index('by_ts');
  const out = await reqp(idx.getAll(IDBKeyRange.bound(fromTs, toTs, false, true)));
  return out.sort((a, b) => b.ts - a.ts);
}

/**
 * The photo for one record: this device if it has it, otherwise Firestore.
 *
 * What comes back from Firestore is written to IndexedDB on the way through, so
 * viewing a photo taken on another phone costs one network read and none after.
 */
export async function getPhoto(id) {
  const t = await tx(['photos'], 'readonly');
  const rec = await reqp(t.objectStore('photos').get(id));
  if (rec) return rec.blob;
  if (!isCloud()) return null;
  try {
    const { fs, store } = await firestore();
    const snap = await fs.getDoc(fs.doc(photoCol(fs, store), id));
    if (!snap.exists()) return null;
    const { b64, mime } = snap.data() || {};
    if (!b64) return null;
    const blob = b64ToBlob(b64, mime);
    const t2 = await tx(['photos'], 'readwrite');
    t2.objectStore('photos').put({ id, blob });
    await done(t2);
    return blob;
  } catch { return null; }
}

/**
 * Which records have a photo on THIS device.
 *
 * One getAllKeys instead of a getPhoto per row: the log renders every entry for
 * the current filter, and asking the store separately for each would be a
 * transaction per row to answer a question about which ones are even worth
 * loading. Blobs are then fetched only for the rows that have one.
 */
export async function photoIds() {
  const t = await tx(['photos'], 'readonly');
  const ids = new Set(await reqp(t.objectStore('photos').getAllKeys()));
  if (!isCloud()) return ids;
  try {
    // Ids only, never the images: this answers "which rows have a thumbnail",
    // and pulling every base64 blob to answer that would be absurd.
    const { fs, store } = await firestore();
    const snap = await fs.getDocs(photoCol(fs, store));
    snap.docs.forEach((d) => ids.add(d.id));
  } catch { /* the local-only answer is still useful */ }
  return ids;
}

export async function countEntries() {
  if (isCloud()) {
    const { fs, store } = await firestore();
    // getCountFromServer would be one read instead of all of them, but it has no
    // offline path and this number is only a line of text in settings.
    const snap = await fs.getDocs(entriesCol(fs, store));
    return snap.size;
  }
  const t = await tx(['entries'], 'readonly');
  return reqp(t.objectStore('entries').count());
}

/* --------------------------------- kv ---------------------------------- */

export async function getKV(k, fallback = null) {
  if (isCloud() && !DEVICE_KEYS.has(k)) {
    const { fs, store } = await firestore();
    const snap = await fs.getDoc(fs.doc(kvCol(fs, store), k));
    const v = snap.exists() ? snap.data()?.v : undefined;
    return v === undefined || v === null ? fallback : v;
  }
  const t = await tx(['kv'], 'readonly');
  const rec = await reqp(t.objectStore('kv').get(k));
  return rec === undefined || rec === null ? fallback : rec.v;
}

export async function setKV(k, v) {
  if (isCloud() && !DEVICE_KEYS.has(k)) {
    const { fs, store } = await firestore();
    await fs.setDoc(fs.doc(kvCol(fs, store), k), { v, updatedAt: Date.now() });
    return;
  }
  const t = await tx(['kv'], 'readwrite');
  t.objectStore('kv').put({ k, v });
  await done(t);
}

/* ------------------------------ bulk ops ------------------------------- */

export async function exportAll() {
  if (isCloud()) {
    const { fs, store } = await firestore();
    const [eSnap, kSnap] = await Promise.all([
      fs.getDocs(entriesCol(fs, store)),
      fs.getDocs(kvCol(fs, store)),
    ]);
    return {
      app: 'kcal',
      version: DB_VER,
      user: _user.name,
      exportedAt: new Date().toISOString(),
      entries: eSnap.docs.map((d) => d.data()),
      kv: kSnap.docs.map((d) => ({ k: d.id, v: d.data()?.v })),
    };
  }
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
  if (isCloud()) {
    const { fs, store } = await firestore();
    if (!merge) await clearCloud(fs, store);
    // 500 writes is the hard cap on one batch, so a large import is chunked
    // rather than silently failing at the 501st record.
    const ops = [
      ...(payload.entries || []).map((e) => [fs.doc(entriesCol(fs, store), e.id), { ...e, updatedAt: Date.now() }]),
      ...(payload.kv || []).filter((r) => !DEVICE_KEYS.has(r.k)).map((r) => [fs.doc(kvCol(fs, store), r.k), { v: r.v, updatedAt: Date.now() }]),
    ];
    for (let i = 0; i < ops.length; i += 400) {
      const batch = fs.writeBatch(store);
      for (const [ref, data] of ops.slice(i, i + 400)) batch.set(ref, data);
      await batch.commit();
    }
    return;
  }
  const t = await tx(['entries', 'kv'], 'readwrite');
  if (!merge) { t.objectStore('entries').clear(); t.objectStore('kv').clear(); }
  for (const e of payload.entries || []) t.objectStore('entries').put(e);
  for (const r of payload.kv || []) t.objectStore('kv').put(r);
  await done(t);
}

async function clearCloud(fs, store) {
  // Per collection, because one of them may be unreachable. The photos rule is
  // published separately, so on a project whose rules are a version behind even
  // READING that collection is denied -- and letting that reject would make
  // "clear all data" fail outright while the entries it was asked to remove are
  // still sitting there.
  for (const col of [entriesCol(fs, store), kvCol(fs, store), photoCol(fs, store)]) {
    try {
      const snap = await fs.getDocs(col);
      for (let i = 0; i < snap.docs.length; i += 400) {
        const batch = fs.writeBatch(store);
        for (const d of snap.docs.slice(i, i + 400)) batch.delete(d.ref);
        await batch.commit();
      }
    } catch (e) {
      console.warn('[kcal] 無法清除某個集合：', e?.message || e);
    }
  }
}

/** Wipes the signed-in account, plus this device's photos. */
export async function wipe() {
  const t = await tx(['photos'], 'readwrite');
  t.objectStore('photos').clear();
  await done(t);
  if (isCloud()) {
    const { fs, store } = await firestore();
    await clearCloud(fs, store);
    return;
  }
  const t2 = await tx(['entries', 'kv'], 'readwrite');
  t2.objectStore('entries').clear();
  t2.objectStore('kv').clear();
  await done(t2);
}

/**
 * Move whatever this device already recorded into the signed-in account.
 *
 * Runs once, the first time a name is used on a device that has local records,
 * because the alternative is that switching the app to Firestore looks exactly
 * like losing every meal ever logged.
 */
export async function migrateLocalToCloud() {
  if (!isCloud()) return { moved: 0 };
  const t = await tx(['entries', 'kv'], 'readonly');
  const [entries, kv] = await Promise.all([
    reqp(t.objectStore('entries').getAll()),
    reqp(t.objectStore('kv').getAll()),
  ]);
  if (!entries.length && !kv.length) return { moved: 0 };
  await importAll({ app: 'kcal', entries, kv }, { merge: true });
  // The local copies are left in place on purpose: if the upload half-failed,
  // deleting the only other copy would turn a partial sync into data loss.
  return { moved: entries.length };
}

export async function usage() {
  if (!navigator.storage?.estimate) return null;
  const { usage: u, quota } = await navigator.storage.estimate();
  return { usage: u, quota };
}
