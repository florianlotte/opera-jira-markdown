'use strict';
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Timing and size limits. A single object so tests can shorten the waits.
const LIMITS = {
  minRequestSpacingMs: 250,
  maxOfflineMs: 5 * 60 * 1000, // Stop an export after 5 minutes without network.
  diagnosticMaxOfflineMs: 15 * 1000,
  networkBackoffMs: 2000, // Doubles on each try, capped at maxBackoffMs.
  maxBackoffMs: 30 * 1000,
  minBackoffMs: 500,
  transientRetryMs: 1000,
  rateBackoffMs: 1000,
  maxRetryAfterMs: 5 * 60 * 1000,
  maxConsecutiveFailures: 10,
  diagnosticFileMaxBytes: 5 * 1024 * 1024, // Largest file the diagnostic downloads as a test.
  chunkBytes: 4 * 1024 * 1024, // Binary transfer size per executeScript round trip.
  // Longest wait for an answer from the Jira tab; above the timeouts of the requests made inside
  // the tab (30 s for JSON, 10 minutes for a file).
  scriptTimeoutMs: 60 * 1000,
  downloadScriptTimeoutMs: 11 * 60 * 1000,
  maxLogLines: 5000,
  searchPageSize: 100,
  commentPageSize: 100,
  maxIssues: 5000, // Largest selection exported at once.
  // The resume queue drops processed issues in batches: a crash redoes at most these issues,
  // which are then skipped as unchanged.
  jobFlushPages: 25,
  jobFlushMs: 10 * 1000,
  pageTimesWindow: 50, // issues averaged for the time per issue shown in the status bar
  fileNameMax: 80, // attachment names, extension included
  syncCheckMs: 5000, // how often the automatic sync checks whether it is due
  syncRetryMs: 30 * 1000, // next try when a sync could not start (another export running)
};
// Bumped when the Markdown layout changes, so issues are written again once.
const FORMAT_VERSION = 2;

let root = null,
  active = false,
  cancel = false;
const counters = { success: 0, skipped: 0, failed: 0, pending: 0 };
// Kept in memory only on purpose: download enablement is never persisted.
let sessionTab = null,
  lastRequest = 0,
  resumeAvailable = false,
  resumeCount = 0; // Issues left in the resume queue.
let downloadsEnabled = false,
  diagnosticPassed = false,
  diagnosticBusy = false,
  diagnosticSignature = null;
// Automatic sync: runs the selection again every N minutes while downloads are enabled.
let nextSyncAt = 0,
  syncing = false,
  lastSync = null; // { at, success, skipped, failed, error }
const settings = [
  'site',
  'edition',
  'scope',
  'project',
  'sprint',
  'types',
  'mineOnly',
  'resolved',
  'jql',
  'attachments',
  'maxFileMb',
  'comments',
  'customFields',
  'frontmatter',
  'skip',
  'delayMode',
  'delayMin',
  'delayMax',
  'syncMinutes',
  'debug',
];
// Changing any of these invalidates the diagnostic and locks downloads.
const lockingSettings = {
  site: 'Jira configuration changed.',
  edition: 'Jira configuration changed.',
  attachments: 'Attachment option changed: run the diagnostic again.',
  maxFileMb: 'File size limit changed: run the diagnostic again.',
};

/**
 * Error with a kind that drives how the export loop reacts:
 * - access: issue restricted, deleted or moved out of reach → skipped, removed from the queue
 * - session / rate / network / tab: stop the whole export, keep the resume queue
 * - cancel: stop requested
 * - http / content / tooLarge: this item failed, continue with the next one
 */
class ExportError extends Error {
  constructor(kind, message, code = 0) {
    super(message);
    this.kind = kind;
    this.code = code;
  }
}
const FATAL_KINDS = new Set(['session', 'rate', 'network', 'tab']);
const isFatal = (e) => FATAL_KINDS.has(e?.kind) || e?.kind === 'cancel';
const stopRequested = () => cancel || !downloadsEnabled;

// ---------------------------------------------------------------- settings and UI helpers

// Delays are in seconds, bounded and validated before each export.
function delayConfig() {
  const mode = $('delayMode').value;
  const min = Number($('delayMin').value),
    max = Number($('delayMax').value);
  if (!['fixed', 'random'].includes(mode)) throw Error('Invalid delay mode.');
  if (
    !Number.isFinite(min) ||
    !Number.isFinite(max) ||
    min < 0 ||
    max < 0 ||
    min > 3600 ||
    max > 3600 ||
    !$('delayMin').value.trim() ||
    !$('delayMax').value.trim()
  )
    throw Error('Min/max delay must be between 0 and 3600 seconds.');
  if (max < min) throw Error('Maximum delay must be greater than or equal to the minimum.');
  return { mode, min, max };
}
function maxFileBytes() {
  const mb = Number($('maxFileMb').value);
  if (!Number.isFinite(mb) || mb < 1 || mb > 2048)
    throw Error('Maximum file size must be between 1 and 2048 MB.');
  return Math.round(mb * 1024 * 1024);
}
function syncMinutes() {
  const n = Number($('syncMinutes').value);
  if (!Number.isFinite(n) || n < 1 || n > 1440)
    throw Error('The sync interval must be between 1 and 1440 minutes.');
  return n;
}
const formatBytes = (bytes) =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / 1024 / 1024).toLocaleString('en-US', { maximumFractionDigits: 1 })} MB`;
const formatMb = (bytes) =>
  (bytes / 1024 / 1024).toLocaleString('en-US', { maximumFractionDigits: 1 });
const clock = (ms) =>
  new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
function refreshDelaySummary() {
  try {
    const d = delayConfig();
    $('delaySummary').textContent =
      d.mode === 'fixed' || d.min === d.max
        ? `Fixed delay: ${d.min} second(s) between issues.`
        : `Random delay: ${d.min} to ${d.max} second(s) between issues.`;
  } catch (e) {
    $('delaySummary').textContent = '⚠ ' + e.message;
  }
}
function delayMilliseconds(d) {
  return Math.round(1000 * (d.mode === 'random' ? d.min + Math.random() * (d.max - d.min) : d.min));
}
async function waitBetweenIssues(d) {
  const ms = delayMilliseconds(d);
  if (ms === 0 || stopRequested()) return;
  const duration = (ms / 1000).toLocaleString('en-US', { maximumFractionDigits: 2 });
  setStatus(`Waiting ${duration} s before the next issue...`);
  trace(`⏳ Pause of ${duration} s`);
  const end = performance.now() + ms;
  while (!stopRequested() && performance.now() < end)
    await sleep(Math.min(100, end - performance.now()));
}
/**
 * Appends a line to the log. Scrolling to the end is done once per frame, and only while the log
 * is already at its end, so the user can scroll up to read without being sent back down.
 */
let logFollow = true,
  logScrollQueued = false,
  logLines = 0; // lines in the log, one text node each
function log(line) {
  const el = $('log');
  el.append(`[${new Date().toLocaleTimeString()}] ${line}\n`);
  for (logLines++; logLines > LIMITS.maxLogLines && el.firstChild; logLines--)
    el.firstChild.remove();
  if (!logFollow || logScrollQueued) return;
  logScrollQueued = true;
  (globalThis.requestAnimationFrame || ((f) => setTimeout(f, 16)))(() => {
    logScrollQueued = false;
    if (logFollow) el.scrollTop = el.scrollHeight;
  });
}
function watchLogScroll() {
  const el = $('log');
  el.addEventListener('scroll', () => {
    logFollow = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
  });
}
/** Detailed trace of requests and export steps, written to the log when "Debug trace" is ticked. */
function trace(line) {
  if ($('debug').checked) log('· ' + line);
}
/** Saves the log as a text file through the browser's usual download prompt. */
function saveLog() {
  const pad = (n) => String(n).padStart(2, '0');
  const d = new Date();
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const blob = new Blob([$('log').textContent], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `opera-jira-markdown-log-${stamp}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60 * 1000);
}
function setStatus(s) {
  $('status').textContent = s;
}

// ---------------------------------------------------------------- toolbar button, tab title, notifications

const BASE_TITLE = document.title;
let lastOutcome = null, // { state: 'done' | 'error', count, text } of the last manual export
  autoExported = 0, // issues written by the automatic sync since it was switched on
  autoRunning = false, // the export in progress was started by the automatic sync
  lastSentStatus = '';
const badgeCount = (n) => (n < 1000 ? String(n) : Math.floor(n / 1000) + 'k');
/** State shown on the toolbar button by the service worker (it stores none of it). */
function toolbarStatus() {
  const enabled = downloadsEnabled;
  if (active && !autoRunning) {
    const total = counters.success + counters.skipped + counters.failed + counters.pending;
    return {
      state: 'running',
      enabled,
      badge: badgeCount(counters.success),
      title:
        `exporting, ${counters.success + counters.skipped} of ${total} issue(s) done` +
        (counters.failed ? `, ${counters.failed} failed` : ''),
    };
  }
  if (lastOutcome?.state === 'error')
    return { state: 'error', enabled, badge: '!', title: 'export stopped: ' + lastOutcome.text };
  if (enabled && $('autoSync').checked)
    return {
      state: 'auto',
      enabled,
      badge: autoExported ? badgeCount(autoExported) : '',
      title: `automatic sync on, ${autoExported} issue(s) written`,
    };
  if (enabled && lastOutcome?.state === 'done')
    return {
      state: 'done',
      enabled,
      badge: badgeCount(lastOutcome.count),
      title: 'last export: ' + lastOutcome.text,
    };
  return enabled
    ? { state: 'ready', enabled, badge: '', title: 'ready to export' }
    : { state: 'locked', enabled, badge: '', title: 'downloads locked' };
}
/** Updates the toolbar button and the title of this tab. */
function reportStatus() {
  const status = toolbarStatus();
  const done = counters.success + counters.skipped + counters.failed;
  const prefix = {
    running: `(${done}/${done + counters.pending}) Exporting — `,
    auto: `⟳ Sync (${autoExported}) — `,
    done: `✓ Done (${lastOutcome?.count}) — `,
    error: '⚠ Stopped — ',
  }[status.state];
  document.title = (prefix || '') + BASE_TITLE;
  const message = JSON.stringify(status);
  if (message === lastSentStatus) return;
  lastSentStatus = message;
  // The worker may be waking up: a lost message is replaced by the next one.
  try {
    chrome.runtime.sendMessage({ type: 'status', ...status })?.catch?.(() => {});
  } catch {
    /* no receiver */
  }
}
/** System notification at the end of a long export; clicking it brings back the dashboard. */
function notify(title, message) {
  try {
    chrome.notifications
      .create({ type: 'basic', iconUrl: 'icons/active-128.png', title, message })
      ?.catch?.(() => {});
  } catch {
    /* notifications unavailable */
  }
}
// Time per downloaded issue (fetch, files and writing; the pause between issues excluded).
const pageTimes = [];
function recordPageTime(ms) {
  pageTimes.push(ms);
  if (pageTimes.length > LIMITS.pageTimesWindow) pageTimes.shift();
}
function averagePageSeconds() {
  return pageTimes.length ? pageTimes.reduce((a, b) => a + b, 0) / pageTimes.length / 1000 : 0;
}
function stats() {
  const avg = averagePageSeconds();
  $('pace').textContent = active && avg ? `${avg.toFixed(1)} s/issue` : '';
  $('count').textContent = `${counters.success} issue(s) written`;
  $('skipped').textContent = `${counters.skipped} unchanged or skipped`;
  $('errors').textContent = `${counters.failed} error(s)`;
  $('queue').textContent = `${counters.pending} pending`;
  reportStatus();
}

// ---------------------------------------------------------------- names and paths

function isWindows() {
  return /win/i.test(navigator.userAgentData?.platform || navigator.platform || '');
}
/** Makes a string safe as a file or folder name on Windows, macOS and Linux. */
function safe(s, max = 105) {
  const strip = (v) => v.replace(/[. ]+$/g, '').trim(); // Windows rejects a trailing dot or space
  let value = strip(
    String(s || 'Untitled')
      .normalize('NFC')
      // Chromium refuses names with invisible "format" characters (byte order mark, zero-width
      // space…) or noncharacters: drop them. Control characters become a dash.
      .replace(/[\p{Cf}\p{Noncharacter_Code_Point}]/gu, '')
      .replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f]/g, '-'),
  );
  if (['.', '..'].includes(value) || !value) value = 'Untitled';
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i.test(value)) value = '_' + value;
  return strip(value.slice(0, max)) || 'Untitled';
}
/** Like safe(), but shortens the name before its extension, which is kept. */
function safeFileName(name, max = LIMITS.fileNameMax) {
  let clean = safe(name, 1000);
  // Chromium refuses to create shell-integrated files (.url, .lnk, .scf, .local, a CLSID
  // extension): they are saved as text files instead.
  if (/\.(url|lnk|scf|local|\{[^.]*\})$/i.test(clean)) clean += '.txt';
  const ext = clean.match(/\.[^.\s]{1,10}$/)?.[0] || '';
  return safe(clean.slice(0, clean.length - ext.length), Math.max(1, max - ext.length)) + ext;
}
// Makes a file name unique within one folder (case-insensitive file systems included).
function uniqueName(name, used) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let candidate = name;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem} (${n})${ext}`;
  used.add(candidate.toLowerCase());
  return candidate;
}
const projectOf = (key) => String(key).replace(/-\d+$/, '');
/** Folder of an issue below the root: PROJ/PROJ-123. Stable whatever the summary. */
const issueDir = (key) => [safe(projectOf(key)), safe(key)];
const issueFile = (key) => [...issueDir(key), 'index.md'];
/** Link from the folder of one issue to the file of another (same depth for every issue). */
function relativeIssueLink(fromKey, toKey) {
  if (fromKey === toKey) return 'index.md';
  return projectOf(fromKey) === projectOf(toKey)
    ? `../${encodeURIComponent(safe(toKey))}/index.md`
    : `../../${encodeURIComponent(safe(projectOf(toKey)))}/${encodeURIComponent(safe(toKey))}/index.md`;
}
const versionKey = (site, key) => `${site.base}|${key}`;
const browseUrl = (site, key) => `${site.base}/browse/${encodeURIComponent(key)}`;

// ---------------------------------------------------------------- selection (JQL)

const SCOPE_LABELS = {
  mine: 'Issues assigned to me',
  sprint: 'Sprint',
  project: 'Project',
  jql: 'Custom JQL',
};
const quoteJql = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
/** JQL for the selection settings. Throws when a required value is missing. */
function jqlFromSettings({
  scope = 'mine',
  project = '',
  sprint = '',
  types = '',
  mineOnly = false,
  resolved = false,
  jql = '',
}) {
  if (scope === 'jql') {
    const query = jql.trim();
    if (!query) throw Error('Enter a JQL query.');
    return query;
  }
  const clauses = [];
  const key = project.trim().toUpperCase();
  if (scope === 'project' && !key) throw Error('Enter a project key.');
  if (key) clauses.push(`project = ${quoteJql(key)}`);
  if (scope === 'sprint') {
    const s = sprint.trim();
    clauses.push(
      !s || /^open$/i.test(s)
        ? 'sprint in openSprints()'
        : /^\d+$/.test(s)
          ? `sprint = ${s}`
          : `sprint = ${quoteJql(s)}`,
    );
  }
  if (scope === 'mine' || mineOnly) clauses.push('assignee = currentUser()');
  const typeList = types
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  if (typeList.length) clauses.push(`issuetype in (${typeList.map(quoteJql).join(', ')})`);
  if (!resolved) clauses.push('resolution = Unresolved');
  return clauses.join(' AND ') + ' ORDER BY key ASC';
}
function selectionSettings() {
  return {
    scope: $('scope').value,
    project: $('project').value,
    sprint: $('sprint').value,
    types: $('types').value,
    mineOnly: $('mineOnly').checked,
    resolved: $('resolved').checked,
    jql: $('jql').value,
  };
}
const buildJql = () => jqlFromSettings(selectionSettings());
/**
 * File below the root listing the last result of a selection, for agents to start from. The
 * main settings give a readable name (_my-issues.md, _sprint-PROJ.md, _project-PROJ.md); other
 * filters, and any custom JQL, add a short hash of the query so selections do not overwrite
 * each other's list.
 */
function selectionFileName(values, jql = jqlFromSettings(values)) {
  const {
    scope,
    project = '',
    sprint = '',
    types = '',
    mineOnly = false,
    resolved = false,
  } = values;
  const tag = '-' + shortHash(jql).slice(0, 6);
  if (scope === 'jql') return `_jql${tag}.md`;
  let name = { mine: '_my-issues', sprint: '_sprint', project: '_project' }[scope];
  if (project.trim()) name += '-' + safe(project.trim().toUpperCase(), 30);
  const s = sprint.trim();
  if (scope === 'sprint' && s && !/^open$/i.test(s)) name += '-' + safe(s, 30).replace(/\s+/g, '-');
  const filtered = types.trim() || resolved || (scope !== 'mine' && mineOnly);
  return name + (filtered ? tag : '') + '.md';
}
/** Shows the fields of the chosen selection and the JQL that will be sent. */
function refreshSelection() {
  const scope = $('scope').value;
  for (const el of document.querySelectorAll('[data-scopes]'))
    el.hidden = !el.dataset.scopes.split(' ').includes(scope);
  $('projectNeed').textContent = scope === 'project' ? '(required)' : '(optional)';
  try {
    $('jqlPreview').textContent = buildJql();
    $('jqlPreview').classList.remove('invalid');
  } catch (e) {
    $('jqlPreview').textContent = e.message;
    $('jqlPreview').classList.add('invalid');
  }
}

// ---------------------------------------------------------------- IndexedDB and local files

const idbGet = (key) => Store.getState(key);
const idbSet = (key, value) => Store.setState(key, value);
async function hasFolderPermission(interactive = false) {
  if (!root) return false;
  const o = { mode: 'readwrite' };
  if ((await root.queryPermission(o)) === 'granted') return true;
  if (interactive && (await root.requestPermission(o)) === 'granted') return true;
  return false;
}
async function chooseFolder() {
  if (typeof showDirectoryPicker !== 'function')
    throw Error('The folder picker is not available in this version of Opera.');
  lockDownloads('Destination folder changed.');
  root = await showDirectoryPicker({ mode: 'readwrite', id: 'jira-md-root' });
  await idbSet('root', root);
  $('folderName').textContent = '📁 ' + root.name;
  log('Local folder selected: ' + root.name);
}
async function fileExists(parts) {
  return !!(await localFileInfo(parts));
}
/** Size and modification time (ms) of a local file, or null when it does not exist. */
async function localFileInfo(parts) {
  try {
    let dir = root;
    for (const segment of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(segment);
    const file = await (await dir.getFileHandle(parts.at(-1))).getFile();
    return { size: file.size, modified: file.lastModified };
  } catch {
    return null;
  }
}
// Writes a string or Blob, creating folders as needed. Existing files are overwritten.
async function writeFile(parts, data) {
  trace('Writing ' + parts.join('/'));
  try {
    let dir = root;
    for (const segment of parts.slice(0, -1))
      dir = await dir.getDirectoryHandle(segment, { create: true });
    const file = await dir.getFileHandle(parts.at(-1), { create: true });
    const writer = await file.createWritable();
    try {
      await writer.write(data);
      await writer.close();
    } catch (e) {
      await writer.abort().catch(() => {});
      throw e;
    }
  } catch (e) {
    const length = parts.join('/').length;
    let message = `${e?.message || e?.name || e} (${length} characters below the root folder)`;
    if (isWindows() && length > 200)
      message +=
        ': the path is probably too long for Windows. Choose a root folder closer to the drive root, e.g. C:\\Jira.';
    throw new Error(message, { cause: e });
  }
}

// ---------------------------------------------------------------- download lock and diagnostic

function fingerprint(site) {
  return JSON.stringify([site.origin, site.base, site.edition, root?.name || '']);
}
function refreshDownloadControls() {
  const busy = active || diagnosticBusy;
  $('enable').disabled = busy || downloadsEnabled || !diagnosticPassed;
  $('disable').disabled = !downloadsEnabled;
  $('diagnose').disabled = busy;
  for (const id of ['query', 'current']) $(id).disabled = busy || !downloadsEnabled;
  $('simulate').disabled = busy || !diagnosticPassed;
  $('resume').disabled = busy || !downloadsEnabled || !resumeAvailable;
  $('downloadState').textContent = downloadsEnabled
    ? '🔓 Downloads enabled for this tab only'
    : '🔒 Downloads disabled';
  $('downloadState').classList.toggle('enabled', downloadsEnabled);
  $('autoSync').disabled = !downloadsEnabled;
  if (!downloadsEnabled) $('autoSync').checked = false;
  $('resume').textContent = resumeCount ? `Resume (${resumeCount})` : 'Resume';
  $('barLock').textContent = downloadsEnabled ? '🔓 Enabled' : '🔒 Locked';
  $('barLock').classList.toggle('enabled', downloadsEnabled);
  refreshSyncState();
  refreshGuidance();
  reportStatus();
}
/**
 * Tells what is missing before exports are possible, in the order of the steps, so disabled
 * export buttons are never left unexplained.
 */
async function refreshGuidance() {
  let hint = '';
  if (!active && !diagnosticBusy && !downloadsEnabled) {
    let site = null;
    try {
      site = await getConfig();
    } catch {
      /* no valid URL yet */
    }
    const allowed = site && (await chrome.permissions.contains({ origins: [site.origin + '/*'] }));
    hint = !site
      ? 'Next step: enter the URL of a Jira page (step 1).'
      : !allowed
        ? 'Next step: click “Allow this site” (step 1).'
        : !root
          ? 'Next step: choose a local root folder (step 3).'
          : !diagnosticPassed
            ? 'Next step: run the diagnostic (step 4).'
            : 'Next step: click “Enable downloads” (step 4).';
  }
  $('exportHint').textContent = hint;
}
/** Shows whether the site in step 1 is already allowed. */
async function refreshPermission() {
  let site;
  try {
    site = await getConfig();
  } catch {
    $('permission').textContent = '';
    return;
  }
  const allowed = await chrome.permissions.contains({ origins: [site.origin + '/*'] });
  $('permission').textContent = allowed ? '✓ Allowed: ' + site.origin : 'Not allowed yet';
  $('allow').classList.toggle('outline', allowed);
}
function lockDownloads(reason) {
  const wasEnabled = downloadsEnabled;
  downloadsEnabled = false;
  diagnosticPassed = false;
  diagnosticSignature = null;
  cancel = cancel || active;
  if (!active) lastOutcome = null;
  if (reason) {
    log(reason);
    $('diagnosticResults').textContent = 'Run the diagnostic again: ' + reason;
  }
  if (wasEnabled) setStatus('Downloads disabled.');
  refreshDownloadControls();
}
function diagLine(label, state, detail = '') {
  const line = document.createElement('div');
  line.className = state;
  line.textContent =
    (state === 'pass' ? '✓ ' : state === 'fail' ? '✗ ' : '! ') +
    label +
    (detail ? ' — ' + detail : '');
  $('diagnosticResults').appendChild(line);
  log('Diagnostic: ' + line.textContent);
}
async function probeLocalWrite() {
  // Writes and deletes a control file only, never an issue.
  const name = '.jira-md-test-' + crypto.randomUUID() + '.tmp';
  let created = false;
  try {
    const file = await root.getFileHandle(name, { create: true });
    created = true;
    const writer = await file.createWritable();
    await writer.write('Jira Markdown - temporary test\n');
    await writer.close();
    const content = await (await file.getFile()).text();
    if (content !== 'Jira Markdown - temporary test\n')
      throw Error('control read differs from the expected content');
  } finally {
    if (created) await root.removeEntry(name);
  }
}
/**
 * Diagnostic: downloads the smallest attachment of the test issue through the Jira tab, in
 * memory only. Returns { state: 'pass' | 'warn' | 'fail', detail }.
 */
async function probeAttachmentDownload(site, issue) {
  const limit = Math.min(maxFileBytes(), LIMITS.diagnosticFileMaxBytes);
  const candidates = (issue?.fields?.attachment || [])
    .filter((a) => a.content && a.size > 0 && a.size <= limit)
    .sort((a, b) => a.size - b.size)
    .slice(0, 2);
  if (!candidates.length)
    return {
      state: 'warn',
      detail: `No small attachment on ${issue?.key || 'the test issue'}: file download not tested`,
    };
  let notTested = '';
  for (const a of candidates) {
    try {
      const file = await downloadBinary(site, a.content, limit);
      if (file.blob.size !== a.size)
        return {
          state: 'fail',
          detail: `${a.filename}: received ${file.blob.size} bytes instead of ${a.size}`,
        };
      return {
        state: 'pass',
        detail: `${a.filename} (${formatBytes(a.size)}) received through the Jira tab; nothing written`,
      };
    } catch (e) {
      if (e.kind === 'cancel') throw e;
      if (e.kind !== 'access' && e.kind !== 'tooLarge')
        return { state: 'fail', detail: `${a.filename}: ${e.message}` };
      notTested = `${a.filename}: ${e.message}`;
    }
  }
  return { state: 'warn', detail: 'Could not test with this issue’s files (' + notTested + ')' };
}
async function diagnose() {
  if (active || diagnosticBusy) return;
  downloadsEnabled = false;
  diagnosticPassed = false;
  diagnosticSignature = null;
  diagnosticBusy = true;
  cancel = false;
  refreshDownloadControls();
  $('diagnosticResults').textContent = '';
  setStatus('Diagnostic running: no issue is exported...');
  let blocking = 0;
  function check(label, ok, details) {
    diagLine(label, ok ? 'pass' : 'fail', details);
    if (!ok) blocking++;
  }
  try {
    let site;
    try {
      site = await getConfig();
      delayConfig();
      maxFileBytes();
      check('URL and Jira configuration', true, site.base + ' (' + site.edition + ')');
    } catch (e) {
      check('URL and Jira configuration', false, e.message);
      return;
    }
    check(
      'Network connection',
      navigator.onLine,
      navigator.onLine ? 'Online' : 'The browser reports no connection',
    );
    if (!navigator.onLine) return;
    if (typeof showDirectoryPicker !== 'function')
      check('Local writing', false, 'File System Access API unavailable in this Opera');
    else if (!root) check('Local folder', false, 'Choose a root folder');
    else {
      let writable = false;
      try {
        writable = await hasFolderPermission(true);
      } catch (e) {
        check('Folder permission', false, e.message);
      }
      if (!writable)
        check('Write permission', false, 'Access not granted (authorize the folder again)');
      else
        try {
          await probeLocalWrite();
          check('Create, read and delete a test file', true, 'Folder: ' + root.name);
        } catch (e) {
          check('Create, read and delete a test file', false, e.message);
        }
    }
    const allowed = await chrome.permissions.contains({ origins: [site.origin + '/*'] });
    check('Site permission', allowed, allowed ? 'Granted' : 'Click “Allow this site”');
    if (!allowed) return;
    try {
      sessionTab = await findSessionTab(site);
      check('Jira tab', true, 'Browser session, no API token');
    } catch (e) {
      check('Jira tab', false, e.message);
      return;
    }
    try {
      const me = await api(site, '/rest/api/2/myself');
      check('Signed in to Jira', true, me?.displayName || me?.name || 'current user');
    } catch (e) {
      check('Signed in to Jira', false, e.message);
      return;
    }
    let testKey = '';
    try {
      testKey = (await currentIssueKey(site)) || '';
    } catch {
      /* no issue displayed: use the selection */
    }
    try {
      const found = await searchIssues(site, buildJql(), { max: 1 });
      const count = Number.isFinite(found.total) ? `${found.total} issue(s)` : 'query accepted';
      diagLine('Selection', 'pass', count);
      testKey = testKey || found[0]?.key || '';
    } catch (e) {
      if (isFatal(e)) {
        check('Selection', false, e.message);
        return;
      }
      // The selection can be fixed without a new diagnostic: it is checked again at export.
      diagLine('Selection', 'warn', e.message);
    }
    let testIssue = null;
    if (testKey)
      try {
        testIssue = await fetchIssue(site, testKey, { comments: false });
        check('Issue read', true, `${testIssue.key}: ${testIssue.fields.summary || ''}`);
      } catch (e) {
        check('Issue read', false, e.message);
      }
    else diagLine('Issue read', 'warn', 'No issue to test: open an issue or adjust the selection');
    if ($('attachments').checked && testIssue) {
      let result;
      try {
        result = await probeAttachmentDownload(site, testIssue);
      } catch (e) {
        result = { state: 'fail', detail: e.message };
      }
      if (result.state === 'fail')
        check(
          'Attachment download',
          false,
          result.detail + ' — untick “Download attachments” to export issues without files',
        );
      else diagLine('Attachment download', result.state, result.detail);
    }
    if (!blocking) {
      diagnosticPassed = true;
      diagnosticSignature = fingerprint(await getConfig());
      diagLine('Result', 'pass', 'Diagnostic passed. Downloads can be enabled manually.');
      setStatus('Diagnostic passed: enable downloads explicitly.');
    }
  } catch (e) {
    diagLine('Diagnostic interrupted', 'fail', e.message);
  } finally {
    if (!diagnosticPassed) setStatus(`Diagnostic failed: ${blocking || 1} blocking check(s).`);
    diagnosticBusy = false;
    refreshDownloadControls();
  }
}
async function enableDownloads() {
  if (active || diagnosticBusy || !diagnosticPassed) return;
  try {
    const site = await getConfig();
    if (fingerprint(site) !== diagnosticSignature)
      throw Error('Configuration changed: run the diagnostic again.');
    await assertHost(site);
    if (!(await hasFolderPermission()))
      throw Error('Folder permission expired: run the diagnostic again.');
    downloadsEnabled = true;
    cancel = false;
    lastOutcome = null;
    setStatus('Downloads enabled manually for this tab.');
    log('Downloads enabled for this tab session.');
  } catch (e) {
    lockDownloads(e.message);
  }
  refreshDownloadControls();
}
async function saveSettings() {
  const values = {};
  for (const key of settings)
    values[key] = $(key).type === 'checkbox' ? $(key).checked : $(key).value;
  await chrome.storage.local.set({ settings: values });
}
async function getConfig() {
  const raw = $('site').value.trim();
  if (!raw) throw Error('Enter a Jira URL.');
  const site = JiraUrl.parse(raw);
  if (!site) throw Error('An HTTP(S) address is required.');
  site.edition =
    $('edition').value === 'auto' ? (site.cloud ? 'cloud' : 'server') : $('edition').value;
  return site;
}
async function authorize() {
  const site = await getConfig();
  const granted = await chrome.permissions.request({ origins: [site.origin + '/*'] });
  if (!granted) throw Error('Site permission denied.');
  log('Site access allowed: ' + site.origin);
}
async function assertHost(site) {
  const allowed = await chrome.permissions.contains({ origins: [site.origin + '/*'] });
  if (!allowed) throw Error('Click “Allow this site” before exporting.');
}

// ---------------------------------------------------------------- requests through the Jira tab

/** Jira tabs of the site, most recently used first. */
async function jiraTabs(site) {
  const prefix = new URL(site.base).pathname.replace(/\/$/, '') + '/';
  return (await chrome.tabs.query({}))
    .filter((t) => {
      try {
        const u = new URL(t.url);
        return u.origin === site.origin && (u.pathname + '/').startsWith(prefix);
      } catch {
        return false;
      }
    })
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
}
async function findSessionTab(site) {
  const valid = await jiraTabs(site);
  const chosen =
    valid.find((t) => t.id === sessionTab) ||
    valid.find((t) => t.active) ||
    valid.find((t) => !t.discarded) ||
    valid[0];
  if (!chosen) throw new ExportError('tab', 'No Jira tab open: open a Jira page in Opera.');
  if (chosen.id !== sessionTab || chosen.discarded || chosen.frozen)
    trace(
      `Jira tab ${chosen.id}: ${chosen.active ? 'active' : 'in the background'}, status ${chosen.status}` +
        `${chosen.discarded ? ', discarded' : ''}${chosen.frozen ? ', frozen' : ''} (${valid.length} candidate(s))`,
    );
  sessionTab = chosen.id;
  return chosen.id;
}
/**
 * Runs a function in the Jira tab. A sleeping or frozen tab never answers, so the wait is
 * bounded: the error is not retried, the unanswered request may still be running.
 */
async function runInTab(tabId, func, args = [], timeoutMs = LIMITS.scriptTimeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ExportError(
            'tab',
            `The Jira tab did not answer within ${Math.round(timeoutMs / 1000)} s (tab asleep or frozen?). Bring it to the front or reload it, then try again.`,
          ),
        ),
      timeoutMs,
    );
  });
  const started = Date.now();
  trace(`→ tab ${tabId}: ${func.name}`);
  try {
    const [first] = await Promise.race([
      chrome.scripting.executeScript({ target: { tabId }, func, args }),
      timeout,
    ]);
    trace(`← tab ${tabId}: ${func.name} answered in ${Date.now() - started} ms`);
    return first?.result;
  } catch (e) {
    trace(`✗ tab ${tabId}: ${func.name} failed after ${Date.now() - started} ms: ${e.message}`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
/** Key of the issue shown in the most recently used Jira tab, or '' when none shows one. */
async function currentIssueKey(site) {
  for (const tab of await jiraTabs(site)) return JiraUrl.parse(tab.url)?.issueKey || '';
  return '';
}
/** Shows which issue “Export current issue” will export. */
async function refreshCurrentIssue() {
  let text = '';
  try {
    const site = await getConfig();
    const [tab] = await jiraTabs(site);
    const key = tab ? JiraUrl.parse(tab.url)?.issueKey : '';
    text = !tab
      ? 'Current issue: no Jira tab open'
      : key
        ? 'Current issue: ' + (tab.title || key).replace(/ - (Jira|JIRA).*$/, '')
        : 'Current issue: the most recent Jira tab shows no issue';
  } catch {
    /* no valid URL yet */
  }
  $('currentIssue').textContent = text;
}

// Runs in the Jira tab: same-origin JSON GET with the browser session.
async function fetchJsonInPage(address) {
  const u = new URL(address);
  if (u.origin !== location.origin) return { ok: false, status: 0, kind: 'scope' };
  let res;
  try {
    res = await fetch(u.href, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    return { ok: false, status: 0, kind: 'network', detail: String(e?.message || e) };
  }
  // A redirect on a REST call almost always means the sign-in page.
  if (res.type === 'opaqueredirect') return { ok: false, status: 0, kind: 'redirect' };
  const json = (res.headers.get('content-type') || '').includes('json');
  if (!res.ok) {
    // Jira explains refused queries (bad JQL, unknown project…) in errorMessages / errors.
    let detail = '';
    if (json)
      try {
        const body = await res.json();
        detail = [...(body.errorMessages || []), ...Object.values(body.errors || {})].join(' ');
      } catch {
        /* no readable explanation */
      }
    return { ok: false, status: res.status, retry: res.headers.get('retry-after'), detail };
  }
  if (!json) return { ok: false, status: res.status, kind: 'nonjson' };
  try {
    return { ok: true, status: res.status, json: await res.json() };
  } catch (e) {
    return {
      ok: false,
      status: res.status,
      kind: e?.name === 'SyntaxError' ? 'nonjson' : 'network',
    };
  }
}
// Runs in the Jira tab: downloads a file and keeps it in the content-script world, so the
// dashboard can pull it in chunks (executeScript results are JSON, unsuited to large payloads).
async function fetchBinaryInPage(address, maxBytes) {
  const u = new URL(address);
  if (u.origin !== location.origin) return { ok: false, status: 0, kind: 'scope' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10 * 60 * 1000);
  try {
    const res = await fetch(u.href, {
      credentials: 'same-origin',
      redirect: 'follow',
      cache: 'no-store',
      signal: controller.signal,
    });
    const final = new URL(res.url || u.href);
    // Jira Cloud serves attachments from Atlassian's media service after a redirect.
    const cloudMedia =
      /\.atlassian\.net$/i.test(location.hostname) && /(^|\.)atlassian\.com$/i.test(final.hostname);
    if (final.origin !== location.origin && !cloudMedia)
      return { ok: false, status: 0, kind: 'scope' };
    if (/\/login\.jsp$|\/login$/i.test(final.pathname))
      return { ok: false, status: 0, kind: 'redirect' };
    if (!res.ok) return { ok: false, status: res.status, retry: res.headers.get('retry-after') };
    const type = (res.headers.get('content-type') || 'application/octet-stream')
      .split(';')[0]
      .trim()
      .toLowerCase();
    const declared = Number(res.headers.get('content-length'));
    if (declared > maxBytes) {
      controller.abort();
      return { ok: false, status: res.status, kind: 'tooLarge', size: declared };
    }
    const blob = await res.blob();
    if (blob.size > maxBytes)
      return { ok: false, status: res.status, kind: 'tooLarge', size: blob.size };
    const store = (globalThis.__jiraMdBlobs ??= new Map());
    const key = crypto.randomUUID();
    store.set(key, blob);
    return { ok: true, key, size: blob.size, type };
  } catch (e) {
    // Offline is waited out; online, a refused fetch (e.g. a cross-origin redirect) fails the file.
    return {
      ok: false,
      status: 0,
      kind: navigator.onLine ? 'fetchFailed' : 'network',
      detail: String(e?.message || e),
    };
  } finally {
    clearTimeout(timer);
  }
}
// Runs in the Jira tab: returns one base64 chunk of a stored download.
async function readChunkInPage(key, offset, length) {
  const blob = globalThis.__jiraMdBlobs?.get(key);
  if (!blob) return null;
  const bytes = new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
// Runs in the Jira tab: frees a stored download.
function releaseInPage(key) {
  globalThis.__jiraMdBlobs?.delete(key);
}
function base64ToBytes(b64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function errorFromResult(r) {
  const code = r?.status || 0;
  const detail = r?.detail ? ': ' + r.detail : '';
  switch (r?.kind) {
    case 'redirect':
      return new ExportError(
        'session',
        'Redirected to the sign-in page: the Jira session has expired. Sign in again in the Jira tab.',
      );
    case 'nonjson':
      return new ExportError(
        'session',
        'Unexpected non-JSON response (sign-in page?): check the Jira session.',
        code,
      );
    case 'scope':
      return new ExportError('http', 'Redirected outside the Jira site: not downloaded.');
    case 'tooLarge':
      return new ExportError('tooLarge', `larger than the limit (${formatMb(r.size)} MB)`);
    case 'fetchFailed':
      return new ExportError('http', 'download refused by the browser' + detail);
  }
  if (code === 401)
    return new ExportError('session', 'HTTP 401: not signed in or session expired.', code);
  if (code === 403) return new ExportError('access', 'HTTP 403: no permission' + detail, code);
  if (code === 404 || code === 410)
    return new ExportError('access', `HTTP ${code}: not found or restricted${detail}`, code);
  return new ExportError('http', `HTTP ${code}${detail}`, code);
}
function scriptErrorResult(e) {
  const message = String(e?.message || e);
  // The tab shows Chrome's offline error page, or is reloading.
  if (/error page|frame .* removed|navigat/i.test(message))
    return { ok: false, status: 0, kind: 'network', detail: message };
  if (/no tab with id|tab was closed|cannot access/i.test(message))
    return { ok: false, status: 0, kind: 'tab', detail: message };
  return { ok: false, status: 0, kind: 'transient', detail: message };
}
async function interruptibleWait(ms, wakeWhenOnline = false) {
  const wasOffline = !navigator.onLine;
  const end = Date.now() + ms;
  while (Date.now() < end && !cancel) {
    if (wakeWhenOnline && wasOffline && navigator.onLine) return;
    await sleep(Math.min(200, end - Date.now()));
  }
}
/**
 * Runs a request attempt with throttling, waiting out network loss, honoring 429/503
 * Retry-After, and turning failures into ExportError.
 */
async function withRetries(label, attempt) {
  const offlineLimit = diagnosticBusy ? LIMITS.diagnosticMaxOfflineMs : LIMITS.maxOfflineMs;
  let offlineSince = 0,
    networkTries = 0,
    rateTries = 0,
    transientTries = 0;
  // Session and rate-limit failures lock downloads, so a new diagnostic is required.
  const fail = (error) => {
    if (downloadsEnabled && ['session', 'rate'].includes(error.kind)) lockDownloads(error.message);
    throw error;
  };
  for (;;) {
    if (cancel) throw new ExportError('cancel', 'Stop requested');
    await sleep(Math.max(0, LIMITS.minRequestSpacingMs - (Date.now() - lastRequest)));
    if (cancel) throw new ExportError('cancel', 'Stop requested');
    lastRequest = Date.now();
    let r;
    try {
      r = await attempt();
    } catch (e) {
      if (e instanceof ExportError) throw e;
      r = scriptErrorResult(e);
    }
    if (r?.ok) {
      if (offlineSince) log('Connection restored, continuing.');
      return r;
    }
    if (!r) r = { ok: false, status: 0, kind: 'transient' };
    trace(
      `${label} attempt failed: kind ${r.kind || 'http'}, HTTP ${r.status || 0}` +
        (r.detail ? `, ${r.detail}` : ''),
    );
    if (r.kind === 'network') {
      if (!offlineSince) {
        offlineSince = Date.now();
        log(`Network unavailable (${label}): waiting for the connection...`);
      }
      if (Date.now() - offlineSince > offlineLimit)
        throw new ExportError(
          'network',
          `No network connection for more than ${Math.round(offlineLimit / 1000)} s: stopped. Use Resume once the connection is back.`,
        );
      const remaining = offlineLimit - (Date.now() - offlineSince);
      const pause = Math.max(
        LIMITS.minBackoffMs,
        Math.min(
          LIMITS.maxBackoffMs,
          LIMITS.networkBackoffMs * 2 ** networkTries++,
          remaining + 100,
        ),
      );
      setStatus(`Connection lost: retrying in ${Math.ceil(pause / 1000)} s...`);
      await interruptibleWait(pause, true);
      continue;
    }
    if (r.kind === 'tab') throw new ExportError('tab', 'The Jira tab was closed.');
    if (r.kind === 'transient') {
      if (transientTries++ < 3) {
        await interruptibleWait(LIMITS.transientRetryMs);
        continue;
      }
      throw new ExportError('tab', 'The Jira tab does not respond: ' + (r.detail || ''));
    }
    if ([429, 503].includes(r.status)) {
      if (rateTries < 3) {
        const raw = r.retry;
        const ms =
          raw && /^\d+$/.test(raw)
            ? Number(raw) * 1000
            : raw
              ? Math.max(0, Date.parse(raw) - Date.now())
              : 0;
        const pause = Math.max(LIMITS.rateBackoffMs * 2 ** rateTries, Number.isFinite(ms) ? ms : 0);
        if (pause > LIMITS.maxRetryAfterMs)
          fail(
            new ExportError('rate', 'Retry-After longer than 5 minutes: resume later', r.status),
          );
        rateTries++;
        log(`HTTP ${r.status}: pausing ${pause / 1000} s`);
        await interruptibleWait(pause);
        continue;
      }
      fail(new ExportError('rate', `HTTP ${r.status}: server busy or rate limited`, r.status));
    }
    fail(errorFromResult(r));
  }
}
/** GET on the Jira REST API, `path` relative to the site base, through the Jira tab. */
async function api(site, path, params = {}) {
  const url = new URL(site.base + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const started = Date.now();
  trace(`GET ${url.pathname}${url.search}`);
  const tabId = await findSessionTab(site);
  const r = await withRetries('API', () => runInTab(tabId, fetchJsonInPage, [url.href]));
  trace(`HTTP ${r.status} in ${Date.now() - started} ms`);
  return r.json;
}
/** Downloads a file of the Jira site through the Jira tab, in chunks. */
async function downloadBinary(site, url, maxBytes) {
  if (new URL(url).origin !== site.origin)
    throw new ExportError('http', 'external file, not downloaded');
  const tabId = await findSessionTab(site);
  const head = await withRetries('download', () =>
    runInTab(tabId, fetchBinaryInPage, [url, maxBytes], LIMITS.downloadScriptTimeoutMs),
  );
  try {
    const parts = [];
    for (let offset = 0; offset < head.size; offset += LIMITS.chunkBytes) {
      if (cancel) throw new ExportError('cancel', 'Stop requested');
      const chunk = await runInTab(tabId, readChunkInPage, [head.key, offset, LIMITS.chunkBytes]);
      if (typeof chunk !== 'string')
        throw new ExportError('http', 'transfer interrupted (Jira tab reloaded?)');
      parts.push(base64ToBytes(chunk));
    }
    return { blob: new Blob(parts, { type: head.type }), type: head.type };
  } finally {
    await runInTab(tabId, releaseInPage, [head.key]).catch(() => {});
  }
}

// ---------------------------------------------------------------- Jira API

// The related issues are listed too: their status and summary are part of an issue's file.
const LIST_FIELDS = 'summary,updated,status,issuetype,parent,subtasks,issuelinks';
function listItem(issue) {
  const f = issue.fields || {};
  return {
    key: issue.key,
    summary: f.summary || '',
    updated: f.updated || '',
    status: f.status?.name || '',
    type: f.issuetype?.name || '',
    epic: isEpicType(f.issuetype),
    stamp: stampOf(f),
  };
}
const isEpicType = (type) => type?.name === 'Epic' || type?.hierarchyLevel === 1;
/** Short, stable hash of a string (FNV-1a), for stamps and file names. */
function shortHash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}
/** Key, status and summary of the issues an issue's file shows: parent, sub-tasks, links. */
function relatedOf(f) {
  const out = [];
  const add = (i) =>
    i?.key && out.push(`${i.key}:${i.fields?.status?.name || ''}:${i.fields?.summary || ''}`);
  add(f.parent);
  (f.subtasks || []).forEach(add);
  (f.issuelinks || []).forEach((l) => add(l.outwardIssue || l.inwardIssue));
  return out;
}
/**
 * What an issue's file depends on, known from a search result: its `updated` date and the
 * related issues it shows. `extra` adds what only the export reads (an epic's issues).
 */
const stampOf = (f, extra = []) =>
  (f.updated || '') + '#' + shortHash([...relatedOf(f), ...extra].join('\n'));
/**
 * Issues matching a JQL query, as list items (see listItem). Cloud pages with tokens
 * (/search/jql), Data Center with startAt (/search); each falls back on the other when the
 * server lacks it (Cloud on its own domain, older Cloud sites). The returned array has a
 * `total` when the server gives one.
 */
async function searchIssues(site, jql, { max = LIMITS.maxIssues } = {}) {
  const pageSize = Math.min(max, LIMITS.searchPageSize);
  const modes =
    site.edition === 'cloud' ? [tokenSearch, offsetSearch] : [offsetSearch, tokenSearch];
  for (const [i, search] of modes.entries()) {
    try {
      return await search(site, jql, max, pageSize);
    } catch (e) {
      if (i === modes.length - 1 || (e.code !== 404 && e.code !== 410)) throw e;
      trace(`${search.name} unavailable (HTTP ${e.code}): trying the other search API`);
    }
  }
}
async function tokenSearch(site, jql, max, pageSize) {
  const out = [];
  let token = '';
  do {
    const r = await api(site, '/rest/api/2/search/jql', {
      jql,
      fields: LIST_FIELDS,
      maxResults: pageSize,
      ...(token && { nextPageToken: token }),
    });
    out.push(...(r.issues || []).map(listItem));
    token = r.isLast ? '' : r.nextPageToken || '';
    setStatus(`Reading the issue list: ${out.length} issue(s)...`);
  } while (token && out.length < max);
  if (token) log(`⚠ More than ${max} issues match: only the first ${max} are exported.`);
  const result = out.slice(0, max);
  result.truncated = !!token;
  return result;
}
async function offsetSearch(site, jql, max, pageSize) {
  const out = [];
  let startAt = 0,
    total;
  for (;;) {
    const r = await api(site, '/rest/api/2/search', {
      jql,
      fields: LIST_FIELDS,
      startAt,
      maxResults: pageSize,
    });
    const issues = r.issues || [];
    out.push(...issues.map(listItem));
    total = Number(r.total) || 0;
    startAt += issues.length;
    setStatus(`Reading the issue list: ${out.length} issue(s)...`);
    if (!issues.length || startAt >= total || out.length >= max) break;
  }
  if (total > max) log(`⚠ ${total} issues match: only the first ${max} are exported.`);
  const result = out.slice(0, max);
  result.total = total;
  result.truncated = total > max;
  return result;
}
/** Issues of an epic: "Epic Link" on Data Center, parent on Cloud; null when unavailable. */
async function epicChildren(site, key) {
  const clauses = [`"Epic Link" = ${quoteJql(key)}`, `parent = ${quoteJql(key)}`];
  if (site.edition === 'cloud') clauses.reverse();
  for (const clause of clauses) {
    try {
      return await searchIssues(site, `${clause} ORDER BY key ASC`, { max: 1000 });
    } catch (e) {
      if (isFatal(e)) throw e;
      trace(`Epic ${key}: ${clause} refused (${e.message})`);
    }
  }
  return null;
}
/** One issue with its rendered fields and field names, plus all its comments when asked. */
async function fetchIssue(site, key, { comments = $('comments').checked } = {}) {
  const issue = await api(site, `/rest/api/2/issue/${encodeURIComponent(key)}`, {
    expand: 'renderedFields,names',
  });
  if (!issue?.fields) throw new ExportError('content', 'unexpected answer: no issue fields');
  issue.comments = comments ? await commentsOf(site, issue) : [];
  return issue;
}
/**
 * Comments of an issue as { author, created, updated, html, body }. The issue carries them with
 * their rendered HTML; when it carries only part of them, they are read page by page.
 */
async function commentsOf(site, issue) {
  const field = issue.fields.comment;
  const rendered = new Map(
    (issue.renderedFields?.comment?.comments || []).map((c) => [String(c.id), c.body]),
  );
  let list = (field?.comments || []).map((c) => ({ ...c, html: rendered.get(String(c.id)) }));
  if (field && field.total > list.length) {
    list = [];
    for (let startAt = 0; ;) {
      const r = await api(site, `/rest/api/2/issue/${encodeURIComponent(issue.key)}/comment`, {
        startAt,
        maxResults: LIMITS.commentPageSize,
        expand: 'renderedBody',
      });
      const page = r.comments || [];
      list.push(...page.map((c) => ({ ...c, html: c.renderedBody })));
      startAt += page.length;
      if (!page.length || startAt >= (Number(r.total) || 0)) break;
    }
  }
  return list.sort((a, b) => String(a.created).localeCompare(String(b.created)));
}

// ---------------------------------------------------------------- issue to Markdown

const yaml = (s) => JSON.stringify(String(s ?? ''));
const yamlList = (list) => '[' + list.map(yaml).join(', ') + ']';
const person = (u) => u?.displayName || u?.name || u?.emailAddress || '';
/** "2024-05-02T14:03:00.000+0200" → "2024-05-02 14:03", in the time zone Jira gave. */
const shortDate = (s) => (s ? String(s).replace('T', ' ').slice(0, 16) : '');
const names = (list) => (list || []).map((x) => x?.name || x?.value || '').filter(Boolean);
const mdText = (s) => String(s || '').replace(/([\\*_`[\]|<>])/g, '\\$1');

// Keys that follow "name=" in Data Center's serialized sprints: the name ends before one of them,
// so a name containing a comma is kept whole.
const SPRINT_KEYS =
  'startDate|endDate|completeDate|activatedDate|sequence|goal|autoStartStop|synced|incompleteIssuesDestinationId|rapidViewId|state|id';
/**
 * Sprints of the Sprint field as { name, state }: objects (Cloud, recent Data Center) or
 * "…[id=1,rapidViewId=2,state=ACTIVE,name=X,startDate=…]" strings (older Data Center).
 */
function sprintsOf(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list
    .map((s) => {
      if (typeof s !== 'string') return { name: s?.name || '', state: s?.state || '' };
      const name =
        s.match(new RegExp(`[[,]name=(.*?),(?:${SPRINT_KEYS})=`))?.[1] ??
        s.match(/[[,]name=([^\]]*)\]/)?.[1] ??
        '';
      return { name, state: s.match(/[[,]state=([A-Za-z]+)/)?.[1] || '' };
    })
    .filter((sp) => sp.name)
    .map((sp) => ({ name: sp.name, state: sp.state.toLowerCase() }));
}
const sprintNames = (value) => sprintsOf(value).map((sp) => sp.name);
/** Readable text of a field value, or '' when it has none worth showing. */
function fieldText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') {
    const t = v.trim();
    // Internal serializations (development panel, greenhopper objects…) mean nothing to a reader.
    return /^com\.atlassian\.|^\{.*=.*\}$/s.test(t) ? '' : t;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(fieldText).filter(Boolean).join(', ');
  if (typeof v === 'object') {
    const main = v.value ?? v.name ?? v.displayName ?? v.key ?? '';
    return [fieldText(main), v.child ? fieldText(v.child) : ''].filter(Boolean).join(' / ');
  }
  return '';
}
// Custom fields left out: shown elsewhere (Sprint, Epic Link) or meaningless outside Jira.
const HIDDEN_FIELDS =
  /^(Sprint|Epic Link|Epic Name|Epic Status|Epic Colou?r|Epic Theme|Rank.*|Development|Issue colou?r|Last Viewed|Parent Link|Time in Status|\[CHART\].*)$/i;
const RICH_HTML = /<(p|ul|ol|table|h[1-6]|pre|div|blockquote|br)\b/i;

/**
 * Markdown of one issue.
 * @param {object} site
 * @param {object} issue Issue from fetchIssue (fields, renderedFields, names, comments).
 * @param {object} ctx
 * @param {Map<string, string>} ctx.attachments Attachment ID → file name in _attachments/.
 * @param {(key: string) => string|null} ctx.linkTo Local link to another issue, or null.
 * @param {{frontmatter: boolean, comments: boolean, customFields: boolean}} ctx.options
 * @param {string} ctx.exportedAt ISO date of the export.
 */
function issueMarkdown(site, issue, ctx) {
  const { attachments = new Map(), linkTo = () => null, options = {}, exportedAt = '' } = ctx;
  const f = issue.fields,
    rendered = issue.renderedFields || {},
    fieldNames = issue.names || {};
  const key = issue.key;
  const fieldId = (name) => Object.keys(fieldNames).find((id) => fieldNames[id] === name);
  const sprintList = sprintsOf(f[fieldId('Sprint')]);
  const sprints = sprintList.map((sp) => sp.name);
  const activeSprint = sprintList.find((sp) => sp.state === 'active')?.name || '';
  const epicKey = fieldText(f[fieldId('Epic Link')]);
  const url = browseUrl(site, key);

  // Attachments and issues of this site point to the local copies when there are some.
  function rewrite(address) {
    let u;
    try {
      u = new URL(address);
    } catch {
      return null;
    }
    if (u.origin !== site.origin) return null;
    const id = u.pathname.match(
      /\/(?:secure\/(?:attachment|thumbnail)|attachment\/(?:content|thumbnail))\/(\d+)(?:[/?]|$)/,
    )?.[1];
    if (id && attachments.has(id)) return '_attachments/' + encodeURIComponent(attachments.get(id));
    const other = JiraUrl.parse(address);
    if (other?.issueKey && other.base === site.base && /\/browse\//i.test(u.pathname)) {
      const local = other.issueKey === key ? 'index.md' : linkTo(other.issueKey);
      if (local) return local + u.hash;
    }
    return null;
  }
  const convert = (html) => MD.convert(html, { baseUrl: url, rewrite }).markdown.trim();
  const rich = (id) => {
    const html = rendered[id];
    if (typeof html === 'string' && html.trim()) return convert(html);
    return typeof f[id] === 'string' ? f[id].trim() : '';
  };
  const ref = (k, summary = '', status = '') =>
    `[${k}](${linkTo(k) || browseUrl(site, k)})` +
    (summary ? ' ' + mdText(summary) : '') +
    (status ? ` — *${mdText(status)}*` : '');

  const out = [];
  if (options.frontmatter) {
    const fm = [
      ['key', yaml(key)],
      ['summary', yaml(f.summary)],
      ['type', yaml(f.issuetype?.name)],
      ['status', yaml(f.status?.name)],
      ['priority', f.priority?.name && yaml(f.priority.name)],
      ['resolution', f.resolution?.name && yaml(f.resolution.name)],
      ['assignee', f.assignee && yaml(person(f.assignee))],
      ['reporter', f.reporter && yaml(person(f.reporter))],
      ['project', yaml(f.project?.key || projectOf(key))],
      ['sprints', sprints.length && yamlList(sprints)],
      ['activeSprint', activeSprint && yaml(activeSprint)],
      ['epic', epicKey && yaml(epicKey)],
      ['parent', f.parent?.key && yaml(f.parent.key)],
      ['labels', f.labels?.length && yamlList(f.labels)],
      ['components', f.components?.length && yamlList(names(f.components))],
      ['fixVersions', f.fixVersions?.length && yamlList(names(f.fixVersions))],
      ['created', yaml(f.created)],
      ['updated', yaml(f.updated)],
      ['due', f.duedate && yaml(f.duedate)],
      ['url', yaml(url)],
      ['exported', exportedAt && yaml(exportedAt)],
    ].filter(([, v]) => v);
    out.push('---', ...fm.map(([k, v]) => `${k}: ${v}`), '---', '');
  }
  out.push(`# ${key}: ${mdText(f.summary)}`, '');

  const details = [
    ['Type', mdText(f.issuetype?.name)],
    ['Status', mdText(f.status?.name)],
    ['Priority', mdText(f.priority?.name)],
    ['Resolution', mdText(f.resolution?.name)],
    ['Assignee', mdText(person(f.assignee)) || '*Unassigned*'],
    ['Reporter', mdText(person(f.reporter))],
    [
      'Sprint',
      mdText(sprintList.map((sp) => sp.name + (sp.state ? ` (${sp.state})` : '')).join(', ')),
    ],
    ['Epic', epicKey && ref(epicKey)],
    [
      'Parent',
      f.parent?.key && ref(f.parent.key, f.parent.fields?.summary, f.parent.fields?.status?.name),
    ],
    ['Labels', mdText((f.labels || []).join(', '))],
    ['Components', mdText(names(f.components).join(', '))],
    ['Fix versions', mdText(names(f.fixVersions).join(', '))],
    ['Affects versions', mdText(names(f.versions).join(', '))],
    ['Due', shortDate(f.duedate)],
    ['Created', shortDate(f.created)],
    ['Updated', shortDate(f.updated)],
    ['Resolved', shortDate(f.resolutiondate)],
    ['Jira', `<${url}>`],
  ].filter(([, v]) => v);
  out.push(...details.map(([k, v]) => `- **${k}:** ${v}`), '');

  out.push('## Description', '', rich('description') || '*No description.*', '');
  const environment = rich('environment');
  if (environment) out.push('## Environment', '', environment, '');

  if (options.customFields) {
    const simple = [];
    const custom = Object.keys(f)
      .filter((id) => id.startsWith('customfield_') && fieldNames[id])
      .filter((id) => !HIDDEN_FIELDS.test(fieldNames[id]))
      .sort((a, b) => fieldNames[a].localeCompare(fieldNames[b]));
    for (const id of custom) {
      const html = rendered[id];
      if (typeof f[id] === 'string' && typeof html === 'string' && RICH_HTML.test(html)) {
        const text = convert(html);
        if (text) out.push(`## ${mdText(fieldNames[id])}`, '', text, '');
      } else {
        const text = fieldText(f[id]);
        if (text) simple.push(`- **${mdText(fieldNames[id])}:** ${mdText(text)}`);
      }
    }
    if (simple.length) out.push('## Other fields', '', ...simple, '');
  }

  const subtasks = f.subtasks || [];
  if (subtasks.length)
    out.push(
      '## Sub-tasks',
      '',
      ...subtasks.map((s) => '- ' + ref(s.key, s.fields?.summary, s.fields?.status?.name)),
      '',
    );
  const links = (f.issuelinks || [])
    .map((l) => {
      const other = l.outwardIssue || l.inwardIssue;
      if (!other?.key) return '';
      const verb = (l.outwardIssue ? l.type?.outward : l.type?.inward) || 'relates to';
      return `- ${mdText(verb)} ${ref(other.key, other.fields?.summary, other.fields?.status?.name)}`;
    })
    .filter(Boolean);
  if (links.length) out.push('## Linked issues', '', ...links, '');
  if (issue.epicChildren?.length)
    out.push(
      `## Issues in this epic (${issue.epicChildren.length})`,
      '',
      ...issue.epicChildren.map(
        (c) => `- ${ref(c.key, c.summary, c.status)}${c.type ? ` (${mdText(c.type)})` : ''}`,
      ),
      '',
    );

  const files = f.attachment || [];
  if (files.length)
    out.push(
      '## Attachments',
      '',
      ...files.map((a) => {
        const local = attachments.get(String(a.id));
        const target = local ? '_attachments/' + encodeURIComponent(local) : a.content;
        return `- [${mdText(a.filename)}](${target}) (${formatBytes(a.size || 0)})`;
      }),
      '',
    );

  if (options.comments && issue.comments?.length) {
    out.push(`## Comments (${issue.comments.length})`, '');
    for (const c of issue.comments) {
      const body = c.html ? convert(c.html) : String(c.body || '').trim();
      const edited =
        c.updated && shortDate(c.updated) !== shortDate(c.created)
          ? ` (edited ${shortDate(c.updated)})`
          : '';
      // Comments restricted to a role or group say so: an agent should not quote them anywhere.
      const visibility = c.visibility?.value ? ` · 🔒 ${mdText(c.visibility.value)}` : '';
      out.push(
        `### ${mdText(person(c.author)) || 'Unknown'} — ${shortDate(c.created)}${edited}${visibility}`,
        '',
      );
      out.push(body || '*Empty comment.*', '');
    }
  }
  return (
    out
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd() + '\n'
  );
}

// ---------------------------------------------------------------- issue export

const contentOptions = () => ({
  frontmatter: $('frontmatter').checked,
  comments: $('comments').checked,
  customFields: $('customFields').checked,
});
/** Options that change the files written: changing one writes every issue again once. */
function exportOptionsTag() {
  const attachments = $('attachments').checked;
  // A higher size limit downloads the attachments that were too large before.
  return JSON.stringify([FORMAT_VERSION, contentOptions(), attachments && $('maxFileMb').value]);
}
/**
 * What was written for an issue. `stamp` is compared with search results to skip unchanged
 * issues without a request; `unlinked` lists the issues it shows that had no local copy yet,
 * `incomplete` that an attachment failed: both make the next export write it again.
 */
function versionEntry(issue, { optionsTag, stamp, unlinked = [], incomplete = false }) {
  const f = issue.fields;
  const fieldId = (name) => Object.keys(issue.names || {}).find((id) => issue.names[id] === name);
  return {
    key: issue.key,
    project: projectOf(issue.key),
    summary: f.summary || '',
    type: f.issuetype?.name || '',
    epic: isEpicType(f.issuetype),
    status: f.status?.name || '',
    assignee: person(f.assignee),
    sprints: sprintNames(f[fieldId('Sprint')]),
    updated: f.updated || '',
    stamp,
    unlinked,
    incomplete,
    exportedAt: Date.now(),
    options: optionsTag,
  };
}
/**
 * True when the issue's file is up to date: same stamp and options, nothing left to retry or to
 * link, and the file still on disk. No request made.
 */
async function unchangedOnDisk(site, key, stamp, state) {
  if (!$('skip').checked || !stamp) return false;
  const prev = state.versions[versionKey(site, key)];
  const nowLinkable = (k) => state.planned.has(k) || !!state.versions[versionKey(site, k)];
  return (
    !!prev &&
    prev.stamp === stamp &&
    prev.options === state.optionsTag &&
    !prev.incomplete &&
    !prev.gone &&
    !(prev.unlinked || []).some(nowLinkable) &&
    (await fileExists(issueFile(key)))
  );
}
/**
 * True when an attachment is already on disk: same size as in Jira, written after it was
 * attached. Unticking "Skip unchanged issues" downloads everything again.
 */
async function attachmentOnDisk(a, parts) {
  if (!$('skip').checked || !a.size) return false;
  const local = await localFileInfo(parts);
  return !!local && local.size === a.size && local.modified >= (Date.parse(a.created) || Infinity);
}
/**
 * Downloads the attachments of an issue. Returns { map: attachment ID → local file name,
 * failed: number of attachments that could not be saved (size limit excluded) }.
 */
async function exportAttachments(site, issue, dir) {
  const map = new Map();
  const list = issue.fields.attachment || [];
  const maxBytes = maxFileBytes();
  const used = new Set();
  let reused = 0,
    failed = 0;
  for (const a of list) {
    if (stopRequested()) break;
    if (!a.content) continue;
    if (a.size > maxBytes) {
      log(`  ⊘ ${a.filename}: larger than ${formatMb(maxBytes)} MB, not downloaded`);
      continue;
    }
    const name = uniqueName(safeFileName(a.filename), used);
    const parts = [...dir, '_attachments', name];
    try {
      if (await attachmentOnDisk(a, parts)) reused++;
      else await writeFile(parts, (await downloadBinary(site, a.content, maxBytes)).blob);
      map.set(String(a.id), name);
    } catch (e) {
      if (isFatal(e)) throw e;
      failed++;
      log(`  ✗ Attachment ${a.filename}: ${e.message} (retried at the next export)`);
    }
  }
  if (list.length)
    log(
      `  📎 ${map.size}/${list.length} attachment(s)` +
        (reused ? `, ${reused} already on disk` : ''),
    );
  return { map, failed };
}
/** Fetches and writes one issue. Returns { outcome: 'exported' | 'unchanged', key }. */
async function exportOne(site, item, state) {
  const issue = await fetchIssue(site, item.key);
  // A moved issue answers under its new key.
  const key = issue.key || item.key;
  if (key !== item.key) log(`  ↪ ${item.key} is now ${key}`);
  let extra = [];
  if (isEpicType(issue.fields.issuetype)) {
    const children = await epicChildren(site, key);
    if (children) {
      issue.epicChildren = children;
      extra = children.map((c) => `${c.key}:${c.status}:${c.summary}`);
    } else log(`  ! Issues of epic ${key} could not be listed`);
  }
  const stamp = stampOf(issue.fields, extra);
  let outcome = 'unchanged';
  if (!(await unchangedOnDisk(site, key, stamp, state))) {
    const dir = issueDir(key);
    const files = $('attachments').checked
      ? await exportAttachments(site, issue, dir)
      : { map: new Map(), failed: 0 };
    if (stopRequested()) throw new ExportError('cancel', 'Stop requested');
    // Issues already exported or part of this export are linked locally, the others to Jira.
    const unlinked = new Set();
    const linkTo = (other) => {
      if (other === key || state.planned.has(other) || state.versions[versionKey(site, other)])
        return relativeIssueLink(key, other);
      unlinked.add(other);
      return null;
    };
    const md = issueMarkdown(site, issue, {
      attachments: files.map,
      linkTo,
      options: contentOptions(),
      exportedAt: new Date().toISOString(),
    });
    await writeFile([...dir, 'index.md'], md);
    const vkey = versionKey(site, key);
    state.versions[vkey] = versionEntry(issue, {
      optionsTag: state.optionsTag,
      stamp,
      unlinked: [...unlinked],
      incomplete: files.failed > 0,
    });
    state.changed.add(vkey);
    state.touched.add(projectOf(key));
    outcome = 'exported';
    log(`✓ ${key} ${issue.fields.summary || ''}`);
  }
  if (key !== item.key) await retireMovedKey(site, state, item.key, key);
  return { outcome, key };
}
/** The old key of a moved issue: its entry goes, its folder points to the new key. */
async function retireMovedKey(site, state, oldKey, newKey) {
  const old = versionKey(site, oldKey);
  if (!state.versions[old]) return;
  delete state.versions[old];
  state.changed.delete(old);
  try {
    await Store.deleteVersions([old]);
  } catch (e) {
    log('Export history not updated: ' + e.message);
  }
  state.touched.add(projectOf(oldKey));
  // The old folder is kept (files are never deleted): its index.md says where the issue went.
  const stub = [
    '---',
    `key: ${yaml(oldKey)}`,
    `movedTo: ${yaml(newKey)}`,
    `url: ${yaml(browseUrl(site, newKey))}`,
    '---',
    '',
    `# ${oldKey} moved to ${newKey}`,
    '',
    `This issue is now [${newKey}](${relativeIssueLink(oldKey, newKey)}).`,
    '',
  ];
  await writeFile(issueFile(oldKey), stub.join('\n'));
}
/** Reads a local text file, or null when it does not exist. */
async function readText(parts) {
  try {
    let dir = root;
    for (const segment of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(segment);
    return await (await (await dir.getFileHandle(parts.at(-1))).getFile()).text();
  } catch {
    return null;
  }
}
const GONE_MARK = '> **⚠ No longer accessible in Jira**';
/**
 * An exported issue Jira refuses (deleted, restricted, moved out of reach): its entry and its
 * file say so, once, so agents do not take it for a live issue. Nothing is deleted.
 */
async function markGone(site, state, key, reason) {
  const vkey = versionKey(site, key);
  const entry = state.versions[vkey];
  if (!entry || entry.gone) return;
  const since = new Date().toISOString().slice(0, 10);
  state.versions[vkey] = { ...entry, gone: `${reason}, since ${since}` };
  state.changed.add(vkey);
  state.touched.add(projectOf(key));
  const parts = issueFile(key);
  const text = await readText(parts);
  if (text === null || text.includes(GONE_MARK)) return;
  const banner = `${GONE_MARK} (${reason}, since ${since}): this copy may be outdated.\n\n`;
  // After the front matter, which must stay at the very start of the file.
  const end = text.startsWith('---\n') ? text.indexOf('\n---\n', 4) : -1;
  const at = end < 0 ? 0 : end + 5;
  await writeFile(
    parts,
    text.slice(0, at) + (at ? '\n' : '') + banner + text.slice(at).replace(/^\n/, ''),
  );
}
async function saveVersions(state) {
  if (!state.changed.size) return;
  const entries = Object.fromEntries([...state.changed].map((k) => [k, state.versions[k]]));
  state.changed.clear();
  try {
    await Store.saveVersions(entries);
  } catch (e) {
    log('Export history not saved: ' + e.message);
  }
}

// ---------------------------------------------------------------- index files

const cell = (s) => mdText(s).replace(/\n/g, ' ');
const byKey = (a, b) =>
  projectOf(a.key).localeCompare(projectOf(b.key)) ||
  Number(a.key.match(/\d+$/)) - Number(b.key.match(/\d+$/));
const statusCell = (v) => (v.gone ? `⚠ ${cell(v.gone)} (was ${cell(v.status)})` : cell(v.status));
/** PROJ/_issues.md: every issue of the project exported in this browser. */
async function writeProjectIndex(site, project, versions) {
  const entries = Object.values(versions)
    .filter((v) => v.project === project)
    .sort(byKey);
  const lines = [
    `# ${project}: exported issues`,
    '',
    `${entries.length} issue(s) exported from <${site.base}>. Each issue is in \`<KEY>/index.md\`.`,
    'Statuses are those of the last export; ⚠ marks issues Jira no longer gives access to.',
    '',
    '| Key | Type | Status | Summary | Assignee | Sprint | Updated |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...entries.map(
      (v) =>
        `| [${v.key}](${encodeURIComponent(safe(v.key))}/index.md) | ${cell(v.type)} | ${statusCell(v)} | ${cell(v.summary)} | ${cell(v.assignee)} | ${cell((v.sprints || []).join(', '))} | ${shortDate(v.updated)} |`,
    ),
  ];
  await writeFile([safe(project), '_issues.md'], lines.join('\n') + '\n');
}
/** Link from the root folder to an issue: its local file when exported, else Jira. */
const rootLink = (site, versions, key) =>
  versions[versionKey(site, key)]
    ? issueFile(key).map(encodeURIComponent).join('/')
    : browseUrl(site, key);
/** _my-issues.md, _sprint.md…: the issues of the last run of a selection, for agents. */
async function writeSelectionFile(site, selection, versions) {
  const rows = selection.issues.map(
    (i) =>
      `| [${i.key}](${rootLink(site, versions, i.key)}) | ${cell(i.type)} | ${cell(i.status)} | ${cell(i.summary)} |`,
  );
  const left = (selection.left || []).map((key) => {
    const v = versions[versionKey(site, key)];
    return `- [${key}](${rootLink(site, versions, key)})${v ? ` ${mdText(v.summary)} — *${v.gone ? cell(v.gone) : cell(v.status)}*` : ''}`;
  });
  const lines = [
    '---',
    `selection: ${yaml(selection.label)}`,
    `jql: ${yaml(selection.jql)}`,
    `site: ${yaml(site.base)}`,
    `synced: ${yaml(new Date().toISOString())}`,
    `count: ${selection.issues.length}`,
    '---',
    '',
    `# ${mdText(selection.label)}`,
    '',
    `JQL: \`${selection.jql.replace(/`/g, "'")}\``,
    '',
    selection.issues.length ? '| Key | Type | Status | Summary |' : '*No issue matches.*',
    ...(selection.issues.length ? ['| --- | --- | --- | --- |', ...rows] : []),
    ...(left.length ? ['', '## Left this selection since the previous sync', '', ...left] : []),
  ];
  await writeFile([selection.file], lines.join('\n') + '\n');
}
/** _selections.md: every selection list written to this folder, to find them. */
async function writeSelectionsIndex(selection) {
  const store = 'selections|' + (root?.name || '');
  const known = (await idbGet(store).catch(() => null)) || {};
  known[selection.file] = {
    label: selection.label,
    jql: selection.jql,
    count: selection.issues.length,
    synced: new Date().toISOString(),
  };
  await idbSet(store, known);
  const lines = [
    '# Selections',
    '',
    'Lists of issues written by the selections exported to this folder.',
    '',
    '| File | Selection | Issues | Synced | JQL |',
    '| --- | --- | --- | --- | --- |',
    ...Object.entries(known)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([file, s]) =>
          `| [${file}](${encodeURIComponent(file)}) | ${cell(s.label)} | ${s.count} | ${shortDate(s.synced)} | \`${s.jql.replace(/[`|]/g, "'")}\` |`,
      ),
  ];
  await writeFile(['_selections.md'], lines.join('\n') + '\n');
}

// ---------------------------------------------------------------- export loop

function setResumeCount(n) {
  resumeCount = n;
  resumeAvailable = n > 0;
  refreshDownloadControls();
}
/** Marks an issue as processed. The resume queue is rewritten in batches, not per issue. */
let jobDone = new Set(),
  jobFlushedAt = 0;
async function completeJob(key) {
  jobDone.add(key);
  if (jobDone.size >= LIMITS.jobFlushPages || Date.now() - jobFlushedAt >= LIMITS.jobFlushMs)
    await flushJob();
}
/** Removes the processed issues from the stored resume queue. */
async function flushJob() {
  jobFlushedAt = Date.now();
  if (!jobDone.size) return;
  const done = jobDone;
  jobDone = new Set();
  try {
    const job = await idbGet('job');
    if (!job) return;
    job.keys = job.keys.filter((x) => !done.has(x));
    await idbSet('job', job);
    setResumeCount(job.keys.length);
  } catch (e) {
    log('Resume queue not updated: ' + e.message);
  }
}
/**
 * Exports the targets (search results, or { key } alone). Issues whose stamp matches the copy on
 * disk are skipped without a request; the delay only separates issues actually downloaded.
 * Keys that failed or were not reached are added to `unfinished`. Returns the reason the export
 * stopped, or ''.
 */
async function exportPrepared(
  site,
  targets,
  delay,
  { useQueue = true, selection = null, unfinished = new Set() } = {},
) {
  const state = {
    versions: await Store.loadVersions(site.base),
    changed: new Set(),
    optionsTag: exportOptionsTag(),
    planned: new Set(targets.map((t) => t.key)),
    touched: new Set(), // projects whose _issues.md must be written again
  };
  for (const t of targets) unfinished.add(t.key);
  pageTimes.length = 0;
  jobFlushedAt = Date.now();
  counters.pending = targets.length;
  stats();
  let i = 0,
    consecutiveFailures = 0,
    downloaded = 0,
    stopReason = '';
  for (const item of targets) {
    if (stopRequested()) break;
    i++;
    let interrupted = false;
    try {
      // An epic's file lists its issues, which only the export reads: never skipped here.
      const epic = item.epic || state.versions[versionKey(site, item.key)]?.epic;
      if (!epic && (await unchangedOnDisk(site, item.key, item.stamp, state))) {
        counters.skipped++;
        trace(`= ${item.key} unchanged`);
      } else {
        if (downloaded++ && !stopRequested()) await waitBetweenIssues(delay);
        if (stopRequested()) throw new ExportError('cancel', 'Stop requested');
        setStatus(`Exporting ${item.key} (${i}/${targets.length})...`);
        const started = performance.now();
        const { outcome } = await exportOne(site, item, state);
        recordPageTime(performance.now() - started);
        if (outcome === 'exported') counters.success++;
        else counters.skipped++;
        await saveVersions(state);
      }
      consecutiveFailures = 0;
      unfinished.delete(item.key);
      if (useQueue) await completeJob(item.key);
    } catch (e) {
      if (e.kind === 'cancel') interrupted = true;
      else if (e.kind === 'access') {
        counters.skipped++;
        consecutiveFailures = 0;
        log(`⊘ ${item.key}: skipped, ${e.message}`);
        await markGone(site, state, item.key, e.code ? `HTTP ${e.code}` : e.message).catch((err) =>
          log(`  ${item.key}: not marked as inaccessible: ${err.message}`),
        );
        await saveVersions(state);
        unfinished.delete(item.key);
        if (useQueue) await completeJob(item.key);
      } else if (FATAL_KINDS.has(e.kind)) {
        stopReason = e.message;
        interrupted = true;
      } else {
        counters.failed++;
        consecutiveFailures++;
        log(`✗ ${item.key}: ${e.message}`);
        if (consecutiveFailures >= LIMITS.maxConsecutiveFailures)
          stopReason = `${LIMITS.maxConsecutiveFailures} consecutive failures: stopped. Check the log, then use Resume.`;
      }
    } finally {
      if (!interrupted) counters.pending--;
      stats();
      $('progress').value = (100 * i) / targets.length;
    }
    if (stopReason || interrupted) break;
  }
  await saveVersions(state);
  if (useQueue) await flushJob();
  try {
    chrome.runtime.sendMessage({ type: 'exported' })?.catch?.(() => {});
  } catch {
    /* no receiver */
  }
  for (const project of state.touched)
    await writeProjectIndex(site, project, state.versions).catch((e) =>
      log(`${project}/_issues.md not written: ${e.message}`),
    );
  if (selection)
    try {
      await writeSelectionFile(site, selection, state.versions);
      await writeSelectionsIndex(selection);
    } catch (e) {
      log(`${selection.file} not written: ${e.message}`);
    }
  return stopReason;
}
/**
 * Runs an export: 'query' (the selection), 'current' (the issue shown in Jira) or 'resume'.
 * `auto` is a run of the automatic sync: it leaves the resume queue alone. Returns
 * { stopReason, error, success, skipped, failed }, or null when the export could not start.
 */
async function run(mode, { auto = false } = {}) {
  if (active || diagnosticBusy || !downloadsEnabled) return null;
  if (
    !auto &&
    resumeAvailable &&
    mode !== 'resume' &&
    !confirm('Replace the existing resume queue?')
  )
    return null;
  let result;
  active = true;
  autoRunning = auto;
  cancel = false;
  if (!auto) lastOutcome = null;
  Object.assign(counters, { success: 0, skipped: 0, failed: 0, pending: 0 });
  stats();
  $('progress').value = 0;
  $('stop').disabled = false;
  refreshDownloadControls();
  try {
    const site = await getConfig();
    if (!diagnosticPassed || fingerprint(site) !== diagnosticSignature) {
      lockDownloads('Diagnostic expired: configuration changed.');
      throw Error('Diagnostic expired: downloads locked.');
    }
    await assertHost(site);
    if (!root || !(await hasFolderPermission())) {
      lockDownloads('Local write permission lost.');
      throw Error('Select or re-authorize a writable local folder.');
    }
    const delay = delayConfig();
    maxFileBytes();
    let targets = [],
      selection = null,
      memory = null; // where the selection's keys are kept between runs
    if (mode === 'resume') {
      const job = await idbGet('job');
      if (!job || job.signature !== diagnosticSignature)
        throw Error('No resume queue for this configuration.');
      targets = job.keys.map((key) => ({ key }));
    } else if (mode === 'current') {
      const key = await currentIssueKey(site);
      if (!key) throw Error('Open the issue to export in a Jira tab.');
      targets = [{ key }];
    } else {
      const values = selectionSettings();
      const jql = jqlFromSettings(values);
      const label =
        SCOPE_LABELS[values.scope] +
        (values.scope !== 'jql' && values.project.trim()
          ? ` (${values.project.trim().toUpperCase()})`
          : '');
      if (!auto) log(`Selection: ${label} — ${jql}`);
      setStatus('Reading the issue list...');
      const found = await searchIssues(site, jql);
      const file = selectionFileName(values, jql);
      // Issues of the previous run that no longer match (resolved, reassigned, out of the
      // sprint…) are read once more, so their file shows their final state.
      memory = { key: `selection|${site.base}|${root.name}|${file}`, found };
      const previous = (await idbGet(memory.key))?.keys || [];
      const current = new Set(found.map((i) => i.key));
      const left = found.truncated ? [] : previous.filter((k) => !current.has(k));
      selection = { label, jql, file, issues: [...found], left };
      targets = [...found, ...left.map((key) => ({ key }))];
      if (!auto || !found.length) log(`${found.length} issue(s) in the selection.`);
      if (left.length) log(`${left.length} issue(s) left the selection: read once more.`);
    }
    targets = [...new Map(targets.map((t) => [t.key, t])).values()];
    if (!targets.length && !selection) throw Error('No issue to export.');
    if (!auto) {
      await idbSet('job', { signature: diagnosticSignature, keys: targets.map((t) => t.key) });
      setResumeCount(targets.length);
    }
    setStatus(`Exporting ${targets.length} issue(s)...`);
    const unfinished = new Set();
    const stopReason = await exportPrepared(site, targets, delay, {
      useQueue: !auto,
      selection,
      unfinished,
    });
    // A complete run becomes the reference for the next one; issues that left the selection
    // and could not be read stay in it, to be tried again.
    if (memory && !stopReason && !cancel && !memory.found.truncated)
      await idbSet(memory.key, {
        keys: [
          ...memory.found.map((i) => i.key),
          ...selection.left.filter((k) => unfinished.has(k)),
        ],
      }).catch((e) => log('Selection not remembered: ' + e.message));
    result = { stopReason, error: '', ...counters };
    const summary = `${counters.success} written, ${counters.skipped} unchanged or skipped, ${counters.failed} failed`;
    if (!auto) {
      lastOutcome = stopReason
        ? { state: 'error', count: counters.success, text: stopReason }
        : { state: 'done', count: counters.success, text: summary };
      if (targets.length > 1)
        notify(
          stopReason ? 'Jira export stopped' : 'Jira export finished',
          stopReason ? `${summary}. ${stopReason}` : summary,
        );
    } else if (counters.success || counters.failed) log(`⟳ Sync: ${summary}.`);
    if (stopReason) {
      log('■ Export stopped: ' + stopReason);
      setStatus(`Export stopped (${summary}): ${stopReason}`);
    } else if (cancel) setStatus(`Export interrupted (${summary}).`);
    else
      setStatus(
        `Done: ${summary}.` +
          (counters.failed && !auto ? ' Use Resume to retry the failed issues.' : ''),
      );
  } catch (e) {
    setStatus('Error: ' + e.message);
    log('ERROR: ' + e.message);
    if (!auto) lastOutcome = { state: 'error', count: counters.success, text: e.message };
    result = { stopReason: '', error: e.message, ...counters };
  } finally {
    active = false;
    autoRunning = false;
    $('stop').disabled = true;
    refreshDownloadControls();
  }
  return result;
}
/** Lists the selection without writing anything. */
async function simulate() {
  if (!diagnosticPassed || active || diagnosticBusy) return;
  active = true;
  cancel = false;
  refreshDownloadControls();
  try {
    const site = await getConfig();
    const jql = buildJql();
    const issues = await searchIssues(site, jql);
    const versions = await Store.loadVersions(site.base);
    const unchanged = issues.filter(
      (i) => versions[versionKey(site, i.key)]?.stamp === i.stamp,
    ).length;
    log(
      `Simulation: ${issues.length} issue(s) for ${jql} — ${issues.length - unchanged} to download, ${unchanged} unchanged since the last export. Nothing written.`,
    );
    for (const i of issues.slice(0, 30)) log(`  ${i.key} [${i.status}] ${i.summary}`);
    if (issues.length > 30) log(`  … and ${issues.length - 30} more`);
    setStatus(`Simulation: ${issues.length} issue(s).`);
  } catch (e) {
    log('Simulation: ' + e.message);
    setStatus('Simulation failed: ' + e.message);
  } finally {
    active = false;
    refreshDownloadControls();
  }
}

// ---------------------------------------------------------------- automatic sync

function refreshSyncState() {
  let text = '';
  if ($('autoSync').checked && downloadsEnabled) {
    text = nextSyncAt > Date.now() ? `Next sync at ${clock(nextSyncAt)}.` : 'Sync due now.';
    if (lastSync)
      text += lastSync.error
        ? ` Last sync at ${clock(lastSync.at)} failed: ${lastSync.error}`
        : ` Last sync at ${clock(lastSync.at)}: ${lastSync.success} written, ${lastSync.skipped} unchanged, ${lastSync.failed} failed.`;
  }
  $('syncState').textContent = text;
}
/** Runs the selection again when the automatic sync is due. Called every few seconds. */
async function syncTick() {
  if (!$('autoSync').checked || !downloadsEnabled || syncing) return;
  if (active || diagnosticBusy || Date.now() < nextSyncAt) return;
  syncing = true;
  try {
    let minutes;
    try {
      minutes = syncMinutes();
    } catch (e) {
      $('autoSync').checked = false;
      log('Automatic sync off: ' + e.message);
      return;
    }
    nextSyncAt = Date.now() + minutes * 60 * 1000;
    const result = await run('query', { auto: true });
    if (!result) {
      nextSyncAt = Date.now() + LIMITS.syncRetryMs;
      return;
    }
    autoExported += result.success;
    lastSync = { at: Date.now(), ...result, error: result.stopReason || result.error };
    if (!downloadsEnabled) {
      // The session expired or access was lost: the sync cannot go on by itself.
      lastOutcome = { state: 'error', count: autoExported, text: lastSync.error || 'locked' };
      notify('Jira automatic sync stopped', lastSync.error || 'Downloads were locked.');
    } else if (result.stopReason)
      // Network or tab problem: try again sooner than the interval.
      nextSyncAt = Date.now() + Math.min(minutes * 60 * 1000, 5 * 60 * 1000);
  } finally {
    syncing = false;
    refreshSyncState();
    reportStatus();
  }
}

// ---------------------------------------------------------------- startup

async function init() {
  const saved = (await chrome.storage.local.get('settings')).settings || {};
  for (const k of settings) {
    if (saved[k] !== undefined) {
      if ($(k).type === 'checkbox') $(k).checked = saved[k];
      else $(k).value = saved[k];
    }
  }
  try {
    root = await idbGet('root');
    if (root) $('folderName').textContent = '📁 ' + root.name;
  } catch (e) {
    log('Previous folder unavailable: ' + e.message);
  }
  $('autoSync').checked = false;
  const from = new URL(location.href).searchParams.get('source');
  const parsed = from && JiraUrl.parse(from);
  if (parsed) {
    $('site').value = from;
    if (parsed.projectKey && !$('project').value.trim()) $('project').value = parsed.projectKey;
  }
  refreshDelaySummary();
  refreshSelection();
  refreshDownloadControls();
  for (const k of settings)
    $(k).addEventListener('change', () => {
      if (['delayMode', 'delayMin', 'delayMax'].includes(k)) refreshDelaySummary();
      saveSettings();
      if (lockingSettings[k]) lockDownloads(lockingSettings[k]);
    });
  for (const k of ['scope', 'project', 'sprint', 'types', 'mineOnly', 'resolved', 'jql'])
    $(k).addEventListener('input', refreshSelection);
  $('scope').addEventListener('change', () => {
    // Switching to custom JQL starts from the query of the previous selection.
    if ($('scope').value === 'jql' && !$('jql').value.trim()) {
      const previous = $('jqlPreview').classList.contains('invalid')
        ? ''
        : $('jqlPreview').textContent;
      $('jql').value = previous;
      saveSettings();
    }
    refreshSelection();
  });
  $('autoSync').addEventListener('change', () => {
    if (!downloadsEnabled) $('autoSync').checked = false;
    if ($('autoSync').checked) {
      nextSyncAt = 0;
      autoExported = 0;
      lastSync = null;
      lastOutcome = null;
      log('Automatic sync on: the selection is exported now, then at every interval.');
      syncTick();
    } else log('Automatic sync off.');
    refreshSyncState();
    reportStatus();
  });
  $('syncMinutes').addEventListener('change', () => {
    if (lastSync) nextSyncAt = lastSync.at + syncMinutes() * 60 * 1000;
    refreshSyncState();
  });
  $('diagnose').addEventListener('click', diagnose);
  $('enable').addEventListener('click', enableDownloads);
  $('disable').addEventListener('click', () => lockDownloads('Disabled manually.'));
  $('folder').addEventListener('click', async () => {
    try {
      await chooseFolder();
    } catch (e) {
      log('Folder: ' + e.message);
    }
    refreshGuidance();
  });
  $('allow').addEventListener('click', async () => {
    lockDownloads('Site permission updated.');
    try {
      await authorize();
    } catch (e) {
      log('Permission: ' + e.message);
    }
    refreshPermission();
    refreshGuidance();
  });
  for (const k of ['site', 'edition'])
    $(k).addEventListener('change', () => {
      refreshPermission();
      refreshCurrentIssue();
    });
  try {
    setResumeCount((await idbGet('job'))?.keys?.length || 0);
  } catch (e) {
    log('Resume queue unavailable: ' + e.message);
  }
  $('query').addEventListener('click', () => run('query'));
  $('current').addEventListener('click', () => run('current'));
  $('resume').addEventListener('click', () => run('resume'));
  $('simulate').addEventListener('click', simulate);
  $('stop').addEventListener('click', () => {
    cancel = true;
    setStatus('Stop requested after the current request...');
  });
  $('saveLog').addEventListener('click', saveLog);
  watchLogScroll();
  $('clear').addEventListener('click', () => {
    $('log').textContent = '';
    logLines = 0;
  });
  window.addEventListener('offline', () => {
    if (active) log('⚠ The browser went offline: the export waits for the connection.');
  });
  setInterval(syncTick, LIMITS.syncCheckMs);
  setInterval(refreshCurrentIssue, 3000);
  setInterval(refreshSyncState, 30 * 1000);
  window.addEventListener('focus', refreshCurrentIssue);
  refreshPermission();
  refreshCurrentIssue();
  stats();
  setStatus('Ready.');
  log('Extension ready. Downloads disabled by default.');
}
init().catch((e) => setStatus('Initialization failed: ' + e.message));
