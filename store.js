'use strict';
/**
 * Local IndexedDB shared by the dashboard and the service worker (loaded in both).
 *
 * - `state`: dashboard state (root folder handle, resume queue).
 * - `versions`: one record per exported issue, keyed "<site base>|<issue key>": what was
 *   written and when (see versionEntry in dashboard.js). One record per issue keeps each write
 *   small, whatever the number of issues already exported.
 */
const Store = (() => {
  const NAME = 'jira-markdown-files';
  const VERSION = 1;

  function open() {
    return new Promise((ok, no) => {
      const req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('state')) d.createObjectStore('state');
        if (!d.objectStoreNames.contains('versions')) d.createObjectStore('versions');
      };
      req.onsuccess = () => ok(req.result);
      req.onerror = () => no(req.error);
    });
  }
  /** Runs `body(store)` in one transaction and resolves with its result once committed. */
  async function transact(storeName, mode, body) {
    const d = await open();
    return new Promise((ok, no) => {
      const t = d.transaction(storeName, mode);
      let result;
      // A failed request also fails the transaction: its error is reported by onerror.
      Promise.resolve(body(t.objectStore(storeName))).then(
        (r) => (result = r),
        () => {},
      );
      t.oncomplete = () => {
        d.close();
        ok(result);
      };
      t.onerror = t.onabort = () => {
        d.close();
        no(t.error);
      };
    });
  }
  const request = (req) =>
    new Promise((ok, no) => {
      req.onsuccess = () => ok(req.result);
      req.onerror = () => no(req.error);
    });

  function getState(key) {
    return transact('state', 'readonly', (s) => request(s.get(key)));
  }
  function setState(key, value) {
    return transact('state', 'readwrite', (s) => {
      s.put(value, key);
    });
  }
  /** Version entry of one issue, or undefined. */
  function getVersion(key) {
    return transact('versions', 'readonly', (s) => request(s.get(key)));
  }
  /** Version entries of one site, as an object keyed like the store. */
  function loadVersions(base) {
    const prefix = base + '|';
    const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
    return transact('versions', 'readonly', async (s) => {
      const [keys, values] = await Promise.all([
        request(s.getAllKeys(range)),
        request(s.getAll(range)),
      ]);
      return Object.fromEntries(keys.map((k, i) => [k, values[i]]));
    });
  }
  /** Writes the given entries ({ key: entry }) in one transaction. */
  function saveVersions(entries) {
    return transact('versions', 'readwrite', (s) => {
      for (const [key, value] of Object.entries(entries)) s.put(value, key);
    });
  }
  /** Removes the entries of the given keys (an issue moved to another key). */
  function deleteVersions(keys) {
    return transact('versions', 'readwrite', (s) => {
      for (const key of keys) s.delete(key);
    });
  }
  return { open, getState, setState, getVersion, loadVersions, saveVersions, deleteVersions };
})();
