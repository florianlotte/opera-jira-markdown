// Exports end to end with a fake Jira API: files written, unchanged issues skipped without a
// request, failures, fatal stops and the resume queue.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadDashboard, memoryRoot } from './helpers.js';
import { issue } from './fixtures.js';

/**
 * A dashboard ready to export (diagnostic passed, downloads enabled) into an in-memory folder.
 * `jira.issues` maps keys to issues; `jira.fail(key, ExportError)` may throw for a key.
 * `requests` records every API path called.
 */
async function ready({ issues = [], fail = null } = {}) {
  const { window, run } = await loadDashboard();
  const root = memoryRoot();
  const jira = { issues: new Map(issues.map((i) => [i.key, i])), fail, requests: [] };
  window.root = root;
  window.jira = jira;
  await run(`(async () => {
    root = globalThis.root;
    diagnosticPassed = true;
    downloadsEnabled = true;
    diagnosticSignature = fingerprint(await getConfig());
    $('delayMin').value = '0';
    $('delayMax').value = '0';
  })()`);
  const ExportError = run('ExportError');
  window.fakeApi = async (path, params) => {
    jira.requests.push(path);
    if (path === '/rest/api/2/search') {
      const all = [...jira.issues.values()].map((i) => ({ key: i.key, fields: i.fields }));
      const start = Number(params.startAt);
      return {
        issues: all.slice(start, start + Number(params.maxResults)),
        total: all.length,
      };
    }
    const key = decodeURIComponent(path.match(/\/issue\/([^/]+)$/)?.[1] || '');
    jira.fail?.(key, ExportError);
    const found = jira.issues.get(key);
    if (!found) throw new ExportError('access', 'HTTP 404: not found or restricted', 404);
    return structuredClone(found);
  };
  run('api = async (site, path, params) => globalThis.fakeApi(path, params)');
  run(
    `downloadBinary = async (site, url) => ({ blob: new Blob(['file:' + url]), type: 'text/plain' })`,
  );
  return { window, run, root, jira };
}
const issueRequests = (jira) => jira.requests.filter((p) => p.includes('/issue/'));

test('exports the selection to PROJ/KEY/index.md, with attachments and index files', async () => {
  const a = issue('PROJ-1', {
    fields: {
      attachment: [
        {
          id: '9',
          filename: 'spec:v1.txt',
          size: 3,
          created: '2026-01-05T09:30:00.000+0100',
          content: 'https://jira.example.com/jira/secure/attachment/9/spec.txt',
        },
      ],
      subtasks: [{ key: 'PROJ-2', fields: { summary: 'Sub', status: { name: 'To Do' } } }],
    },
  });
  const { run, root } = await ready({ issues: [a, issue('PROJ-2')] });
  const result = await run("run('query')");
  assert.equal(result.error, '');
  assert.deepEqual([...root.files.keys()].sort(), [
    'PROJ/PROJ-1/_attachments/spec-v1.txt',
    'PROJ/PROJ-1/index.md',
    'PROJ/PROJ-2/index.md',
    'PROJ/_issues.md',
    '_my-issues.md',
  ]);
  const md = root.read('PROJ/PROJ-1/index.md');
  assert.match(md, /- \[spec:v1\.txt\]\(_attachments\/spec-v1\.txt\) \(1 KB\)/);
  // PROJ-2 is part of the same export: linked locally.
  assert.match(md, /- \[PROJ-2\]\(\.\.\/PROJ-2\/index\.md\) Sub — \*To Do\*/);
  assert.match(root.read('PROJ/_issues.md'), /\| \[PROJ-2\]\(PROJ-2\/index\.md\) \| Story \|/);
  const list = root.read('_my-issues.md');
  assert.match(
    list,
    /jql: "assignee = currentUser\(\) AND resolution = Unresolved ORDER BY key ASC"/,
  );
  assert.match(
    list,
    /\| \[PROJ-1\]\(PROJ\/PROJ-1\/index\.md\) \| Story \| In Progress \| Summary of PROJ-1 \|/,
  );
  assert.equal(run('counters.success'), 2);
  assert.equal(run('resumeCount'), 0);
});

test('a second run downloads only the issues updated since, without requesting the others', async () => {
  const { run, jira, window } = await ready({ issues: [issue('PROJ-1'), issue('PROJ-2')] });
  await run("run('query')");
  jira.requests.length = 0;
  let r = await run("run('query')");
  assert.deepEqual([r.success, r.skipped], [0, 2]);
  assert.deepEqual(issueRequests(jira), []);
  jira.issues.get('PROJ-2').fields.updated = '2026-02-02T08:00:00.000+0100';
  r = await run("run('query')");
  assert.deepEqual([r.success, r.skipped], [1, 1]);
  assert.deepEqual(issueRequests(jira), ['/rest/api/2/issue/PROJ-2']);
  // A content option changes every file: all issues are written again once.
  jira.requests.length = 0;
  window.document.getElementById('comments').checked = false;
  r = await run("run('query')");
  assert.equal(r.success, 2);
});

test('an issue whose file was deleted is written again', async () => {
  const { run, root } = await ready({ issues: [issue('PROJ-1')] });
  await run("run('query')");
  root.files.delete('PROJ/PROJ-1/index.md');
  const r = await run("run('query')");
  assert.equal(r.success, 1);
  assert.ok(root.read('PROJ/PROJ-1/index.md'));
});

test('inaccessible issues are skipped and leave the queue; failures stay queued', async () => {
  const { run } = await ready({
    issues: [issue('PROJ-1'), issue('PROJ-2'), issue('PROJ-3')],
    fail: (key, ExportError) => {
      if (key === 'PROJ-2') throw new ExportError('access', 'HTTP 403: no permission', 403);
      if (key === 'PROJ-3') throw new ExportError('http', 'HTTP 500', 500);
    },
  });
  const r = await run("run('query')");
  assert.deepEqual([r.success, r.skipped, r.failed], [1, 1, 1]);
  assert.match(run("$('log').textContent"), /⊘ PROJ-2: skipped, HTTP 403/);
  assert.deepEqual(Array.from((await run("idbGet('job')")).keys), ['PROJ-3']);
});

test('a network stop keeps the current and remaining issues for Resume', async () => {
  const keys = ['PROJ-1', 'PROJ-2', 'PROJ-3', 'PROJ-4'];
  const { run, jira } = await ready({
    issues: keys.map((k) => issue(k)),
    fail: (key, ExportError) => {
      if (key === 'PROJ-2') throw new ExportError('network', 'No network connection');
    },
  });
  const r = await run("run('query')");
  assert.equal(r.stopReason, 'No network connection');
  assert.deepEqual(Array.from((await run("idbGet('job')")).keys), ['PROJ-2', 'PROJ-3', 'PROJ-4']);
  assert.equal(run('resumeCount'), 3);
  jira.fail = null;
  const resumed = await run("run('resume')");
  assert.equal(resumed.success, 3);
  assert.equal(run('resumeCount'), 0);
});

test('a moved issue is written under its new key', async () => {
  const moved = issue('NEW-5');
  const { run, root, jira } = await ready({ issues: [] });
  jira.issues.set('OLD-5', moved);
  await run(`(async () => {
    const state = { versions: {}, changed: new Set(), optionsTag: exportOptionsTag(), planned: new Set() };
    return exportOne(await getConfig(), { key: 'OLD-5' }, state);
  })()`);
  assert.ok(root.read('NEW/NEW-5/index.md'));
  assert.match(run("$('log').textContent"), /OLD-5 is now NEW-5/);
});

test('an empty selection still writes its list file', async () => {
  const { run, root } = await ready({ issues: [] });
  const r = await run("run('query')");
  assert.equal(r.error, '');
  assert.match(root.read('_my-issues.md'), /count: 0[^]*\*No issue matches\.\*/);
});

test('nothing is exported while downloads are locked', async () => {
  const { run, root } = await ready({ issues: [issue('PROJ-1')] });
  run('downloadsEnabled = false');
  assert.equal(await run("run('query')"), null);
  assert.equal(root.files.size, 0);
});
