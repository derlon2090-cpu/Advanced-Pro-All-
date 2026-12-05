const databaseName = 'advanced-pro-device-binding';
const storeName = 'anchors';
const localPrefix = 'ap_bind_anchor:';
const localAnchor = token => {
  try { return String(localStorage.getItem(localPrefix + String(token)) || ''); }
  catch { return ''; }
};
const openDb = () => new Promise((resolve, reject) => {
  if (!('indexedDB' in window)) return resolve(null);
  const request = indexedDB.open(databaseName, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(storeName);
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const withStorageDeadline = work => {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('IndexedDB timeout')), 3000);
  });
  return Promise.race([work(), deadline]).finally(() => clearTimeout(timer));
};
export async function getBindAnchor(token) {
  try {
    const stored = await withStorageDeadline(async () => {
      const db = await openDb();
      if (!db) return '';
      try {
        return await new Promise((resolve, reject) => {
          const request = db.transaction(storeName).objectStore(storeName).get(String(token));
          request.onsuccess = () => resolve(String(request.result || ''));
          request.onerror = () => reject(request.error);
        });
      } finally { db.close(); }
    });
    return stored || localAnchor(token);
  } catch { return localAnchor(token); }
}
export async function saveBindAnchor(token, anchor) {
  if (!token || !anchor) return;
  try { localStorage.setItem(localPrefix + String(token), String(anchor)); } catch {}
  try {
    await withStorageDeadline(async () => {
      const db = await openDb();
      if (!db) return;
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).put(String(anchor), String(token));
          tx.oncomplete = resolve;
          tx.onabort = tx.onerror = () => reject(tx.error);
        });
      } finally { db.close(); }
    });
  } catch {}
}
export async function clearBindAnchor(token) {
  try { localStorage.removeItem(localPrefix + String(token)); } catch {}
  try { const db = await openDb(); if (!db) return; await new Promise((resolve, reject) => { const tx = db.transaction(storeName, 'readwrite'); tx.objectStore(storeName).delete(String(token)); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); }); } catch {}
}
export async function bindingHeaders(token, extra = {}) {
  const anchor = await getBindAnchor(token);
  return anchor ? { ...extra, 'x-device-bind-anchor': anchor } : extra;
}
