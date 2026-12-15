// Requests through the Jira tab: search paging (Data Center and Cloud), comment paging,
// retries and errors.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadDashboard, SITE } from './helpers.js';
import { issue } from './fixtures.js';

/** Dashboard whose Jira tab answers every executeScript with `answer(func, args)`. */
async function withTab(answer) {
  const d = await loadDashboard();
  d.window.chrome.tabs.query = async () => [
    { id: 5, url: `${SITE.base}/browse/PROJ-1`, active: true, lastAccessed: 1 },
  ];
  d.window.chrome.scripting.executeScript = async ({ func, args }) => [
    { result: await answer(func.name, args) },
  ];
  return d;
}
const ok = (json) => ({ ok: true, status: 200, json });
const params = (address) => Object.fromEntries(new URL(address).searchParams);

test('Data Center search pages with startAt until total', async () => {
  const seen = [];
  const { run } = await withTab((name, [address]) => {
    const p = params(address);
    seen.push(`${new URL(address).pathname}?startAt=${p.startAt}`);
    const start = Number(p.startAt);
    const keys = ['A-1', 'A-2', 'A-3'].slice(start, start + 2); // the server caps pages at 2
    return ok({ total: 3, issues: keys.map((key) => ({ key, fields: { updated: 'u' } })) });
  });
  const found = await run('searchIssues')(SITE, 'project = A');
  assert.deepEqual(
    Array.from(found, (i) => i.key),
    ['A-1', 'A-2', 'A-3'],
  );
  assert.equal(found.total, 3);
  assert.deepEqual(seen, [
    '/jira/rest/api/2/search?startAt=0',
    '/jira/rest/api/2/search?startAt=2',
  ]);
});

test('Cloud search pages with nextPageToken, and falls back to /search when missing', async () => {
  const cloud = { ...SITE, edition: 'cloud' };
  const { run } = await withTab((name, [address]) => {
    const p = params(address);
    if (new URL(address).pathname.endsWith('/search/jql'))
      return p.nextPageToken
        ? ok({ issues: [{ key: 'A-2', fields: {} }], isLast: true })
        : ok({ issues: [{ key: 'A-1', fields: {} }], nextPageToken: 'T2', isLast: false });
  });
  assert.deepEqual(
    Array.from(await run('searchIssues')(cloud, 'x'), (i) => i.key),
    ['A-1', 'A-2'],
  );
  const old = await withTab((name, [address]) =>
    new URL(address).pathname.endsWith('/search/jql')
      ? { ok: false, status: 404 }
      : ok({ total: 1, issues: [{ key: 'B-1', fields: {} }] }),
  );
  assert.deepEqual(
    Array.from(await old.run('searchIssues')(cloud, 'x'), (i) => i.key),
    ['B-1'],
  );
});

test('a server site without /search (Cloud on its own domain) uses /search/jql', async () => {
  const paths = [];
  const { run } = await withTab((name, [address]) => {
    const path = new URL(address).pathname;
    paths.push(path);
    return path.endsWith('/search/jql')
      ? ok({ issues: [{ key: 'C-1', fields: {} }], isLast: true })
      : { ok: false, status: 410 };
  });
  const found = await run('searchIssues')(SITE, 'x');
  assert.deepEqual(
    Array.from(found, (i) => i.key),
    ['C-1'],
  );
  assert.deepEqual(paths, ['/jira/rest/api/2/search', '/jira/rest/api/2/search/jql']);
});

test('a refused JQL query reports Jira’s explanation', async () => {
  const { run } = await withTab(() => ({
    ok: false,
    status: 400,
    detail: "The value 'NOPE' does not exist for the field 'project'.",
  }));
  await assert.rejects(run('searchIssues')(SITE, 'project = NOPE'), {
    message: "HTTP 400: The value 'NOPE' does not exist for the field 'project'.",
  });
});

test('comments missing from the issue are read page by page, with their rendered body', async () => {
  const pages = [];
  const { run } = await withTab((name, [address]) => {
    const start = Number(params(address).startAt);
    pages.push(start);
    const all = [1, 2, 3].map((n) => ({
      id: String(n),
      created: `2026-01-0${n}T10:00:00.000+0000`,
      renderedBody: `<p>c${n}</p>`,
    }));
    return ok({ total: 3, comments: all.slice(start, start + 2) });
  });
  const data = issue('A-1', {
    fields: { comment: { comments: [{ id: '1', body: 'c1' }], total: 3, maxResults: 1 } },
  });
  const comments = await run('commentsOf')(SITE, data);
  assert.deepEqual(
    Array.from(comments, (c) => c.html),
    ['<p>c1</p>', '<p>c2</p>', '<p>c3</p>'],
  );
  assert.deepEqual(pages, [0, 2]);
});

test('comments carried by the issue use its rendered fields, without a request', async () => {
  let calls = 0;
  const { run } = await withTab(() => calls++);
  const data = issue('A-1', {
    fields: { comment: { comments: [{ id: '7', body: '*b*' }], total: 1 } },
    renderedFields: { comment: { comments: [{ id: '7', body: '<b>b</b>' }] } },
  });
  const comments = await run('commentsOf')(SITE, data);
  assert.equal(comments[0].html, '<b>b</b>');
  assert.equal(calls, 0);
});

test('HTTP 429 is retried; an expired session locks downloads', async () => {
  let n = 0;
  const { run } = await withTab(() =>
    n++ === 0 ? { ok: false, status: 429, retry: '0' } : ok({ name: 'me' }),
  );
  assert.deepEqual({ ...(await run('api')(SITE, '/rest/api/2/myself')) }, { name: 'me' });
  assert.equal(n, 2);

  const expired = await withTab(() => ({ ok: false, status: 0, kind: 'redirect' }));
  expired.run('downloadsEnabled = true');
  await assert.rejects(expired.run('api')(SITE, '/rest/api/2/myself'), { kind: 'session' });
  assert.equal(expired.run('downloadsEnabled'), false);
});

test('a download refused by the browser fails the file, not the export', async () => {
  const { run } = await loadDashboard();
  const e = run('errorFromResult')({ ok: false, status: 0, kind: 'fetchFailed', detail: 'CORS' });
  assert.equal(e.kind, 'http');
  assert.equal(run('isFatal')(e), false);
});

test('"current issue" is the issue of the most recently used Jira tab', async () => {
  const { window, run } = await loadDashboard();
  window.chrome.tabs.query = async () => [
    { id: 1, url: `${SITE.base}/browse/PROJ-1`, lastAccessed: 100 },
    {
      id: 2,
      url: `${SITE.base}/secure/RapidBoard.jspa?rapidView=1&selectedIssue=PROJ-9`,
      lastAccessed: 300,
      title: '[PROJ-9] Login page - Jira',
    },
    { id: 3, url: 'https://elsewhere.example.org/browse/X-1', lastAccessed: 900 },
  ];
  assert.equal(await run('currentIssueKey')(await run('getConfig()')), 'PROJ-9');
  await run('refreshCurrentIssue()');
  assert.equal(run("$('currentIssue').textContent"), 'Current issue: [PROJ-9] Login page');
});
