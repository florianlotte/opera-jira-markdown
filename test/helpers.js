// Loads the extension scripts into jsdom. They are classic browser scripts (no exports), so they
// are evaluated in a jsdom window and their top-level bindings are exposed through small hooks.
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

export const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
// Each eval is a separate script: top-level const/let do not leak to the next one, so expose them.
const markdownSource = () => read('markdown.js') + '\n;globalThis.MD = MD;';
const urlSource = () => read('jira-url.js') + '\n;globalThis.JiraUrl = JiraUrl;';

export function loadMarkdown() {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  window.eval(markdownSource());
  return window.MD;
}
export function loadJiraUrl() {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  window.eval(urlSource());
  return window.JiraUrl;
}

export const SITE = {
  origin: 'https://jira.example.com',
  base: 'https://jira.example.com/jira',
  cloud: false,
  edition: 'server',
};

/**
 * Loads dashboard.html + dashboard.js with stubbed chrome.* APIs.
 * Returns `run(code)`, which evaluates code inside dashboard.js's scope (to read or replace its
 * functions and state), plus the window.
 */
export async function loadDashboard({ url } = {}) {
  const html = read('dashboard.html').replace(/<script[^>]*><\/script>/g, '');
  const { window } = new JSDOM(html, { runScripts: 'outside-only', ...(url && { url }) });
  // In-memory chrome.storage.local; tests can seed it through window.chromeStore.
  window.chromeStore = {};
  window.sentStatus = [];
  window.notified = [];
  window.chrome = {
    storage: {
      local: {
        get: async (key) => ({ [key]: structuredClone(window.chromeStore[key]) }),
        set: async (values) => Object.assign(window.chromeStore, structuredClone(values)),
        remove: async (key) => delete window.chromeStore[key],
      },
    },
    permissions: { contains: async () => true },
    // Toolbar status messages and notifications, recorded for the tests.
    runtime: { sendMessage: async (message) => window.sentStatus.push(message) },
    notifications: { create: async (options) => window.notified.push(options) },
    tabs: { query: async () => [] },
    scripting: {},
  };
  // A fresh in-memory IndexedDB per dashboard (store.js: resume queue, export history).
  window.indexedDB = new IDBFactory();
  window.IDBKeyRange = IDBKeyRange;
  window.confirm = () => true;
  // Tests call functions directly; periodic timers would keep Node running.
  window.setInterval = () => 0;
  window.eval(read('store.js') + '\n;globalThis.Store = Store;');
  window.eval(urlSource());
  window.eval(markdownSource());
  // Strict-mode eval would scope the declarations to the eval itself.
  // Exposes the startup promise, so tests start once init() is done (it reads IndexedDB).
  const source = read('dashboard.js')
    .replace("'use strict';", '')
    .replace(/^init\(\)/m, 'globalThis.__init = init()');
  window.eval(source + '\n;globalThis.__run = (code) => eval(code);');
  await window.__init;
  const run = window.__run;
  run(`$('site').value = '${SITE.base}/browse/PROJ-1'`);
  // Fast timings for tests.
  run(`Object.assign(LIMITS, {
    minRequestSpacingMs: 0, maxOfflineMs: 300, diagnosticMaxOfflineMs: 300,
    networkBackoffMs: 20, maxBackoffMs: 50, minBackoffMs: 5,
    transientRetryMs: 5, rateBackoffMs: 5,
  })`);
  return { window, run };
}

/**
 * In-memory stand-in for a FileSystemDirectoryHandle. `files` maps "a/b/c.md" to
 * { data, modified }; writes go through createWritable like in the browser.
 */
export function memoryRoot(name = 'root') {
  const files = new Map();
  const notFound = () => Object.assign(new Error('not found'), { name: 'NotFoundError' });
  function dir(prefix) {
    const path = (n) => (prefix ? prefix + '/' + n : n);
    return {
      name: prefix.split('/').pop() || name,
      async queryPermission() {
        return 'granted';
      },
      async requestPermission() {
        return 'granted';
      },
      async getDirectoryHandle(n, { create = false } = {}) {
        const p = path(n);
        const exists = [...files.keys()].some((k) => k.startsWith(p + '/'));
        if (!exists && !create) throw notFound();
        return dir(p);
      },
      async getFileHandle(n, { create = false } = {}) {
        const p = path(n);
        if (!files.has(p) && !create) throw notFound();
        return {
          async createWritable() {
            const chunks = [];
            return {
              write: async (d) => chunks.push(typeof d === 'string' ? d : await d.text()),
              close: async () => files.set(p, { data: chunks.join(''), modified: Date.now() }),
              abort: async () => {},
            };
          },
          async getFile() {
            const f = files.get(p);
            if (!f) throw notFound();
            return {
              size: new TextEncoder().encode(f.data).length,
              lastModified: f.modified,
              text: async () => f.data,
            };
          },
        };
      },
      async removeEntry(n) {
        files.delete(path(n));
      },
    };
  }
  const root = dir('');
  root.files = files;
  root.read = (p) => files.get(p)?.data;
  return root;
}

/** A sequential fake for a request attempt: returns (or throws) each result in turn. */
export function sequence(results) {
  let i = 0;
  return async () => {
    const r = results[Math.min(i++, results.length - 1)];
    if (r instanceof Error) throw r;
    return r;
  };
}
