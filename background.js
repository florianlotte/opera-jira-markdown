'use strict';
// Store: the IndexedDB shared with the dashboard (exported issues); JiraUrl: Jira URL parser.
importScripts('store.js', 'jira-url.js');
// Shows the export state on the toolbar button, ✓ on tabs of exported issues, and opens the
// dashboard. Nothing is recorded about the pages the user visits.

// The dashboard owns the export state (kept in its memory only) and reports it in "status"
// messages; this worker shows it on the toolbar button. Nothing about it is stored.
const ICONS = {
  active: iconSet('active'),
  locked: iconSet('locked'),
};
function iconSet(name) {
  return Object.fromEntries([16, 32, 48, 128].map((s) => [s, `icons/${name}-${s}.png`]));
}
const BADGE_COLORS = {
  running: '#1a73e8',
  auto: '#1a73e8',
  done: '#188038',
  error: '#d93025',
  check: '#188038', // ✓ on tabs of exported issues; also the color when no count is shown
};
const TITLE = 'Jira to Markdown';
// ✓ on exported issues is hidden while a count or an error is shown, so it does not hide them.
let showChecks = true;

async function applyStatus({ state = 'locked', enabled = false, badge = '', title = '' } = {}) {
  await chrome.action.setIcon({ path: enabled ? ICONS.active : ICONS.locked });
  await chrome.action.setBadgeText({ text: badge });
  await chrome.action.setBadgeBackgroundColor({
    color: (badge && BADGE_COLORS[state]) || BADGE_COLORS.check,
  });
  await chrome.action.setTitle({ title: `${TITLE}: ${title || 'downloads locked'}` });
  const checks = !['running', 'auto', 'error'].includes(state);
  if (checks !== showChecks) {
    showChecks = checks;
    await refreshAllTabs();
  }
}
const resetStatus = () => applyStatus({ state: 'locked' });

/** Shows ✓ on a tab displaying a Jira issue already exported (allowed sites only). */
async function refreshTabBadge(tabId, url) {
  let text = null; // null: the tab shows the global badge
  const parsed = showChecks && url ? JiraUrl.parse(url) : null;
  if (
    parsed?.issueKey &&
    (await chrome.permissions.contains({ origins: [parsed.origin + '/*'] }))
  ) {
    try {
      if (await Store.getVersion(`${parsed.base}|${parsed.issueKey}`)) text = '✓';
    } catch {
      /* database unavailable: no ✓ */
    }
  }
  try {
    await chrome.action.setBadgeText({ tabId, text });
  } catch {
    /* the tab was closed in the meantime */
  }
}
async function refreshAllTabs() {
  for (const tab of await chrome.tabs.query({})) await refreshTabBadge(tab.id, tab.url);
}

const dashboardUrl = () => chrome.runtime.getURL('dashboard.html');
async function dashboardTabs() {
  return (await chrome.tabs.query({})).filter((t) => t.url?.startsWith(dashboardUrl()));
}
/** Brings back the open dashboard; returns false when there is none. */
async function focusDashboard() {
  const [open] = await dashboardTabs();
  if (!open) return false;
  await chrome.tabs.update(open.id, { active: true });
  await chrome.windows.update(open.windowId, { focused: true });
  return true;
}

// ---------------------------------------------------------------- listeners

chrome.tabs.onUpdated.addListener((id, changes, tab) => {
  if ((changes.status === 'complete' || changes.url) && tab.url) refreshTabBadge(id, tab.url);
});
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url) refreshTabBadge(tabId, tab.url);
  } catch {
    /* the tab was closed in the meantime */
  }
});
// A closed dashboard takes its unlocked downloads with it: show the button as locked.
chrome.tabs.onRemoved.addListener(async () => {
  if (!(await dashboardTabs()).length) await resetStatus();
});
chrome.runtime.onMessage.addListener((message, sender) => {
  if (!sender.url?.startsWith(dashboardUrl())) return;
  if (message?.type === 'status') applyStatus(message);
  // End of an export: show ✓ at once on the tabs of the issues just written.
  if (message?.type === 'exported' && showChecks) refreshAllTabs();
});
chrome.notifications.onClicked.addListener(async (id) => {
  chrome.notifications.clear(id);
  await focusDashboard();
});
// Opens the dashboard, or brings back the one already open: a second dashboard would start
// locked again, and two dashboards could export to the same folder at the same time.
chrome.action.onClicked.addListener(async (tab) => {
  if (await focusDashboard()) return;
  await chrome.tabs.create({
    url: dashboardUrl() + (tab.url ? '?source=' + encodeURIComponent(tab.url) : ''),
  });
});
chrome.runtime.onInstalled.addListener(() => resetStatus());
chrome.runtime.onStartup.addListener(() => resetStatus());
