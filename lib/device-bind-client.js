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
export async function getBindAnchor(token) {
  try {
    const db = await Promise.race([openDb(), new Promise((_, reject) => setTimeout(() => reject(new Error('IndexedDB timeout')), 3000))]); if (!db) return localAnchor(token);
    const stored = await new Promise((resolve, reject) => { const request = db.transaction(storeName).objectStore(storeName).get(String(token)); request.onsuccess = () => resolve(String(request.result || '')); request.onerror = () => reject(request.error); });
    return stored || localAnchor(token);
  } catch { return localAnchor(token); }
}
export async function saveBindAnchor(token, anchor) {
  if (!token || !anchor) return;
  try { localStorage.setItem(localPrefix + String(token), String(anchor)); } catch {}
  try {
    const db = await Promise.race([openDb(), new Promise((_, reject) => setTimeout(() => reject(new Error('IndexedDB timeout')), 3000))]); if (!db) return;
    await new Promise((resolve, reject) => { const tx = db.transaction(storeName, 'readwrite'); tx.objectStore(storeName).put(String(anchor), String(token)); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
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
