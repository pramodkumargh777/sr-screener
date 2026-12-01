// Local persistence (IndexedDB) so screening survives reloads and can be resumed. Data never leaves the browser
// except the study text sent to the LLM endpoint.
const DB = 'sr-screener';
const STORE = 'kv';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    const req = fn(store);
    t.oncomplete = () => { resolve(req?.result); db.close(); };
    t.onerror = () => { reject(t.error); db.close(); };
  });
}

export const kv = {
  get: (k) => tx('readonly', (s) => s.get(k)),
  set: (k, v) => tx('readwrite', (s) => s.put(v, k)),
  del: (k) => tx('readwrite', (s) => s.delete(k)),
};

const PREFS = 'sr-screener:prefs';
export const prefs = {
  load() { try { return JSON.parse(localStorage.getItem(PREFS)) || {}; } catch { return {}; } },
  save(p) { try { localStorage.setItem(PREFS, JSON.stringify(p)); } catch { /* storage unavailable */ } },
};
