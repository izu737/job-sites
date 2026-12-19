// Keeps recordings whose upload failed, so they can be saved to disk.
// One entry per upload; entries older than a week are cleared.
const DB = 'vidpitch';
const STORE = 'failed';
const WEEK = 7 * 24 * 3600 * 1000;

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const result = fn(t.objectStore(STORE));
    t.oncomplete = () => { db.close(); resolve(result?.result ?? result); };
    t.onerror = () => { db.close(); reject(t.error); };
  }));
}

export const saveFailed = (id, blob, title) => tx('readwrite', (s) => {
  s.put({ blob, title, at: Date.now() }, id);
  // Tidy up old ones.
  s.openCursor().onsuccess = (e) => {
    const c = e.target.result;
    if (!c) return;
    if ((c.value?.at || 0) < Date.now() - WEEK) c.delete();
    c.continue();
  };
});
export const loadFailed = (id) => tx('readonly', (s) => s.get(id));
export const clearFailed = (id) => tx('readwrite', (s) => s.delete(id));
