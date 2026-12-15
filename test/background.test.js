// Service worker: toolbar state, ✓ on tabs of exported issues, opening the dashboard.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { read } from './helpers.js';

const ALLOWED = 'https://jira.example.com';

/** Runs background.js with a fake chrome API. `granted` lists allowed origin patterns. */
function loadBackground(granted = [ALLOWED + '/*']) {
  const listeners = {};
  const openTabs = [];
  const calls = [];
  const button = { tabs: {} };
  const on = (name) => ({ addListener: (fn) => (listeners[name] = fn) });
  const chrome = {
    permissions: {
      contains: async ({ origins }) => origins.every((o) => granted.includes(o)),
    },
    tabs: {
      onUpdated: on('tabUpdated'),
      onActivated: on('tabActivated'),
      onRemoved: on('tabRemoved'),
      get: async (id) => openTabs.find((t) => t.id === id) || {},
      query: async () => [...openTabs],
      create: async (props) => calls.push(['create', props.url]),
      update: async (id) => calls.push(['focusTab', id]),
    },
    windows: { update: async (id) => calls.push(['focusWindow', id]) },
    action: {
      onClicked: on('actionClicked'),
      setIcon: async ({ path }) => (button.icon = path[16]),
      setBadgeText: async ({ tabId, text }) =>
        tabId === undefined ? (button.badge = text) : (button.tabs[tabId] = text),
      setBadgeBackgroundColor: async ({ color }) => (button.color = color),
      setTitle: async ({ title }) => (button.title = title),
    },
    notifications: {
      onClicked: on('notificationClicked'),
      clear: (id) => calls.push(['clearNotification', id]),
    },
    runtime: {
      onInstalled: on('installed'),
      onStartup: on('startup'),
      onMessage: on('message'),
      getURL: (p) => 'chrome-extension://x/' + p,
    },
  };
  const context = vm.createContext({
    chrome,
    URL,
    Promise,
    console,
    indexedDB: new IDBFactory(),
    IDBKeyRange,
  });
  context.importScripts = (...files) => {
    for (const f of files) vm.runInContext(read(f), context);
  };
  vm.runInContext(read('background.js') + '\n;globalThis.Store = Store;', context);
  return { listeners, openTabs, calls, button, Store: context.Store };
}
const flush = () => new Promise((r) => setTimeout(r, 20));

test('✓ on a tab showing an exported issue of an allowed site', async () => {
  const bg = loadBackground();
  await bg.Store.saveVersions({ [`${ALLOWED}/jira|PROJ-1`]: { key: 'PROJ-1' } });
  bg.listeners.tabUpdated(1, { status: 'complete' }, { url: `${ALLOWED}/jira/browse/PROJ-1` });
  bg.listeners.tabUpdated(2, { status: 'complete' }, { url: `${ALLOWED}/jira/browse/PROJ-2` });
  await flush();
  assert.equal(bg.button.tabs[1], '✓');
  assert.equal(bg.button.tabs[2], null);
});

test('no ✓ on sites that were not allowed', async () => {
  const bg = loadBackground([]);
  await bg.Store.saveVersions({ [`${ALLOWED}/jira|PROJ-1`]: { key: 'PROJ-1' } });
  bg.listeners.tabUpdated(1, { status: 'complete' }, { url: `${ALLOWED}/jira/browse/PROJ-1` });
  await flush();
  assert.equal(bg.button.tabs[1], null);
});

test('the dashboard reports its state on the toolbar button', async () => {
  const bg = loadBackground();
  bg.listeners.message(
    { type: 'status', state: 'running', enabled: true, badge: '3', title: 'exporting' },
    { url: 'chrome-extension://x/dashboard.html' },
  );
  await flush();
  assert.equal(bg.button.icon, 'icons/active-16.png');
  assert.equal(bg.button.badge, '3');
  assert.equal(bg.button.title, 'Jira to Markdown: exporting');
  // Messages from elsewhere are ignored.
  bg.listeners.message({ type: 'status', badge: 'x' }, { url: 'https://evil.example.org/' });
  await flush();
  assert.equal(bg.button.badge, '3');
});

test('the button opens the dashboard with the current tab, or focuses the open one', async () => {
  const bg = loadBackground();
  await bg.listeners.actionClicked({ url: `${ALLOWED}/browse/WEB-2` });
  assert.deepEqual(bg.calls, [
    [
      'create',
      'chrome-extension://x/dashboard.html?source=' + encodeURIComponent(`${ALLOWED}/browse/WEB-2`),
    ],
  ]);
  bg.openTabs.push({ id: 9, windowId: 4, url: 'chrome-extension://x/dashboard.html' });
  bg.calls.length = 0;
  await bg.listeners.actionClicked({ url: `${ALLOWED}/browse/WEB-2` });
  assert.deepEqual(bg.calls, [
    ['focusTab', 9],
    ['focusWindow', 4],
  ]);
});
