// Exports end to end with a fake Jira API: files written, unchanged issues skipped without a
// request, failures, fatal stops and the resume queue.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadDashboard, memoryRoot } from './helpers.js';
import { issue } from './fixtures.js';

/**
 * A dashboard ready to export (diagnostic passed, downloads enabled) into an in-memory folder.
 * `jira.issues` maps keys to issues; `jira.fail(key, ExportError)` may throw for a key.
 * The search returns every issue but those in `jira.hidden` (issues that left the selection);
 * a JQL on "Epic Link" returns the issues whose Epic Link field holds the key.
 * `requests` records every API path called.
 */
async function ready({ issues = [], fail = null } = {}) {
  const { window, run } = await loadDashboard();
  const root = memoryRoot();
  const jira = {
    issues: new Map(issues.map((i) => [i.key, i])),
    hidden: new Set(),
    fail,
    requests: [],
  };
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
      const epic = params.jql.match(/^"Epic Link" = "([^"]+)"/)?.[1];
      const all = [...jira.issues.values()]
        .filter((i) => (epic ? i.fields.customfield_10101 === epic : !jira.hidden.has(i.key)))
        .filter((i) => i.key === jira.issues.get(i.key)?.key)
        .map((i) => ({ key: i.key, fields: i.fields }));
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
    '_selections.md',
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

test('a moved issue: written under its new key, the old folder points to it', async () => {
  const { run, root, jira } = await ready({ issues: [issue('OLD-5')] });
  await run("run('query')");
  // OLD-5 moves to project NEW and leaves the selection; a GET on OLD-5 answers NEW-5.
  jira.hidden.add('OLD-5');
  jira.issues.set('OLD-5', issue('NEW-5', { fields: { updated: '2026-03-01T10:00:00.000+0100' } }));
  await run("run('query')");
  assert.ok(root.read('NEW/NEW-5/index.md'));
  const stub = root.read('OLD/OLD-5/index.md');
  assert.match(stub, /movedTo: "NEW-5"/);
  assert.match(stub, /\[NEW-5\]\(\.\.\/\.\.\/NEW\/NEW-5\/index\.md\)/);
  assert.doesNotMatch(root.read('OLD/_issues.md'), /OLD-5/);
  assert.match(root.read('NEW/_issues.md'), /\[NEW-5\]/);
  assert.equal(await run("Store.getVersion('https://jira.example.com/jira|OLD-5')"), undefined);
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

test('an issue that leaves the selection is read once more, then listed as left', async () => {
  const { run, root, jira } = await ready({ issues: [issue('PROJ-1'), issue('PROJ-2')] });
  await run("run('query')");
  // PROJ-2 is resolved: the default selection (unresolved only) no longer returns it.
  const done = jira.issues.get('PROJ-2');
  done.fields.status = { name: 'Done' };
  done.fields.updated = '2026-02-03T08:00:00.000+0100';
  jira.hidden.add('PROJ-2');
  jira.requests.length = 0;
  const r = await run("run('query')");
  assert.deepEqual(issueRequests(jira), ['/rest/api/2/issue/PROJ-2']);
  assert.equal(r.success, 1);
  assert.match(root.read('PROJ/PROJ-2/index.md'), /status: "Done"/);
  assert.match(
    root.read('PROJ/_issues.md'),
    /\| \[PROJ-2\]\(PROJ-2\/index\.md\) \| Story \| Done \|/,
  );
  const list = root.read('_my-issues.md');
  assert.match(list, /count: 1\n/);
  assert.match(
    list,
    /## Left this selection since the previous sync\n\n- \[PROJ-2\]\(PROJ\/PROJ-2\/index\.md\) Summary of PROJ-2 — \*Done\*/,
  );
  // Read once only: the next run no longer asks for it.
  jira.requests.length = 0;
  await run("run('query')");
  assert.deepEqual(issueRequests(jira), []);
  assert.doesNotMatch(root.read('_my-issues.md'), /Left this selection/);
});

test('an issue Jira no longer gives access to is flagged, its file kept', async () => {
  const { run, root, jira } = await ready({ issues: [issue('PROJ-1'), issue('PROJ-2')] });
  await run("run('query')");
  jira.issues.delete('PROJ-2');
  await run("run('query')");
  assert.match(
    root.read('PROJ/_issues.md'),
    /\| ⚠ HTTP 404, since \d{4}-\d\d-\d\d \(was In Progress\) \|/,
  );
  const md = root.read('PROJ/PROJ-2/index.md');
  // The warning comes after the front matter, which stays at the start of the file.
  assert.match(
    md,
    /^---\nkey: "PROJ-2"[^]*\n---\n\n> \*\*⚠ No longer accessible in Jira\*\* \(HTTP 404/,
  );
  assert.equal(md.match(/No longer accessible/g).length, 1);
});

test('a failed attachment is retried at the next export', async () => {
  const attachment = {
    id: '9',
    filename: 'spec.txt',
    size: 3,
    created: '2026-01-05T09:30:00.000+0100',
    content: 'https://jira.example.com/jira/secure/attachment/9/spec.txt',
  };
  const { run, root, window } = await ready({
    issues: [issue('PROJ-1', { fields: { attachment: [attachment] } })],
  });
  run(`globalThis.downloads = 0; downloadBinary = async () => {
    if (++globalThis.downloads === 1) throw new ExportError('http', 'HTTP 500', 500);
    return { blob: new Blob(['abc']), type: 'text/plain' };
  }`);
  await run("run('query')");
  assert.equal(root.read('PROJ/PROJ-1/_attachments/spec.txt'), undefined);
  assert.match(run("$('log').textContent"), /retried at the next export/);
  const r = await run("run('query')");
  assert.equal(r.success, 1);
  assert.equal(root.read('PROJ/PROJ-1/_attachments/spec.txt'), 'abc');
  assert.match(root.read('PROJ/PROJ-1/index.md'), /\(_attachments\/spec\.txt\)/);
  // Complete now: skipped from then on.
  assert.equal((await run("run('query')")).skipped, 1);
  assert.equal(window.downloads, 2);
});

test('raising the size limit downloads the attachments that were too large', async () => {
  const big = {
    id: '9',
    filename: 'video.mp4',
    size: 3 * 1024 * 1024,
    created: '2026-01-05T09:30:00.000+0100',
    content: 'https://jira.example.com/jira/secure/attachment/9/video.mp4',
  };
  const { run, root } = await ready({
    issues: [issue('PROJ-1', { fields: { attachment: [big] } })],
  });
  run("$('maxFileMb').value = '2'");
  await run("run('query')");
  assert.equal(root.read('PROJ/PROJ-1/_attachments/video.mp4'), undefined);
  assert.equal((await run("run('query')")).skipped, 1);
  run("$('maxFileMb').value = '5'");
  assert.equal((await run("run('query')")).success, 1);
  assert.ok(root.read('PROJ/PROJ-1/_attachments/video.mp4'));
});

test('a sub-task status change rewrites the parent, without a change of its own', async () => {
  const sub = { key: 'PROJ-2', fields: { summary: 'Sub', status: { name: 'To Do' } } };
  const { run, root, jira } = await ready({
    issues: [issue('PROJ-1', { fields: { subtasks: [sub] } })],
  });
  await run("run('query')");
  assert.equal((await run("run('query')")).skipped, 1);
  sub.fields.status = { name: 'Done' }; // the parent's `updated` stays the same
  assert.equal((await run("run('query')")).success, 1);
  assert.match(root.read('PROJ/PROJ-1/index.md'), /Sub — \*Done\*/);
  assert.equal(jira.issues.get('PROJ-1').fields.updated, '2026-02-01T10:00:00.000+0100');
});

test('a link to an issue exported later becomes local', async () => {
  const link = {
    type: { inward: 'is blocked by', outward: 'blocks' },
    outwardIssue: { key: 'PROJ-2', fields: { summary: 'Other', status: { name: 'To Do' } } },
  };
  const { run, root, jira } = await ready({
    issues: [issue('PROJ-1', { fields: { issuelinks: [link] } }), issue('PROJ-2')],
  });
  jira.hidden.add('PROJ-2');
  await run("run('query')");
  assert.match(root.read('PROJ/PROJ-1/index.md'), /\[PROJ-2\]\(https:\/\/jira\.example\.com/);
  jira.hidden.delete('PROJ-2');
  const r = await run("run('query')");
  assert.equal(r.success, 2);
  assert.match(root.read('PROJ/PROJ-1/index.md'), /blocks \[PROJ-2\]\(\.\.\/PROJ-2\/index\.md\)/);
  assert.equal((await run("run('query')")).skipped, 2);
});

test('an epic lists its issues, and is written again when one of them changes', async () => {
  const epic = issue('PROJ-1', { fields: { issuetype: { name: 'Epic' } } });
  const story = issue('PROJ-2', { fields: { customfield_10101: 'PROJ-1' } });
  const { run, root, jira } = await ready({ issues: [epic, story] });
  await run("run('query')");
  assert.match(
    root.read('PROJ/PROJ-1/index.md'),
    /## Issues in this epic \(1\)\n\n- \[PROJ-2\]\(\.\.\/PROJ-2\/index\.md\) Summary of PROJ-2 — \*In Progress\* \(Story\)/,
  );
  // Unchanged epic: read (its issues only come with an export) but not written.
  let r = await run("run('query')");
  assert.deepEqual([r.success, r.skipped], [0, 2]);
  story.fields.status = { name: 'Done' };
  story.fields.updated = '2026-02-05T08:00:00.000+0100';
  r = await run("run('query')");
  assert.equal(r.success, 2);
  assert.match(root.read('PROJ/PROJ-1/index.md'), /Summary of PROJ-2 — \*Done\*/);
  assert.ok(jira.requests.some((p) => p === '/rest/api/2/search'));
});
