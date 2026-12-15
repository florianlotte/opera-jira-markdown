// Jira URLs and the JQL built from the selection settings.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadDashboard, loadJiraUrl } from './helpers.js';

const JiraUrl = loadJiraUrl();
const plain = (o) => JSON.parse(JSON.stringify(o));

test('parses a Data Center issue URL with a context path', () => {
  assert.deepEqual(plain(JiraUrl.parse('https://jira.example.com/jira/browse/proj-12?focus=1')), {
    origin: 'https://jira.example.com',
    base: 'https://jira.example.com/jira',
    cloud: false,
    issueKey: 'PROJ-12',
    projectKey: 'PROJ',
    boardId: '',
  });
});

test('parses boards, selected issues and project pages', () => {
  const board = JiraUrl.parse(
    'https://jira.example.com/secure/RapidBoard.jspa?rapidView=42&selectedIssue=ABC-7',
  );
  assert.equal(board.base, 'https://jira.example.com');
  assert.equal(board.boardId, '42');
  assert.equal(board.issueKey, 'ABC-7');
  const cloud = JiraUrl.parse('https://acme.atlassian.net/jira/software/projects/WEB/boards/3');
  assert.equal(cloud.cloud, true);
  assert.equal(cloud.base, 'https://acme.atlassian.net');
  assert.equal(cloud.projectKey, 'WEB');
  assert.equal(cloud.boardId, '3');
  assert.equal(cloud.issueKey, '');
  assert.equal(JiraUrl.parse('https://jira.example.com/browse/OPS').projectKey, 'OPS');
});

test('rejects what is not an HTTP(S) URL', () => {
  assert.equal(JiraUrl.parse('ftp://jira.example.com/browse/A-1'), null);
  assert.equal(JiraUrl.parse('not a url'), null);
});

test('builds the JQL of each selection', async () => {
  const { run } = await loadDashboard();
  const jql = run('jqlFromSettings');
  assert.equal(
    jql({ scope: 'mine' }),
    'assignee = currentUser() AND resolution = Unresolved ORDER BY key ASC',
  );
  assert.equal(
    jql({ scope: 'sprint', project: 'proj', mineOnly: true }),
    'project = "PROJ" AND sprint in openSprints() AND assignee = currentUser() AND resolution = Unresolved ORDER BY key ASC',
  );
  assert.equal(
    jql({ scope: 'sprint', sprint: '118', resolved: true }),
    'sprint = 118 ORDER BY key ASC',
  );
  assert.equal(
    jql({ scope: 'sprint', sprint: 'Sprint "12"', resolved: true }),
    'sprint = "Sprint \\"12\\"" ORDER BY key ASC',
  );
  assert.equal(
    jql({ scope: 'project', project: 'WEB', types: 'Story, Bug ,', resolved: true }),
    'project = "WEB" AND issuetype in ("Story", "Bug") ORDER BY key ASC',
  );
  assert.equal(jql({ scope: 'jql', jql: '  key = A-1 ' }), 'key = A-1');
  assert.throws(() => jql({ scope: 'project' }), /project key/);
  assert.throws(() => jql({ scope: 'jql', jql: ' ' }), /JQL query/);
});

test('each selection has its own list file at the root', async () => {
  const { run } = await loadDashboard();
  const name = (values) => run('selectionFileName')({ project: '', ...values });
  // Main settings: readable names (those of 0.1.0).
  assert.equal(name({ scope: 'mine' }), '_my-issues.md');
  assert.equal(name({ scope: 'mine', project: 'web' }), '_my-issues-WEB.md');
  assert.equal(name({ scope: 'sprint' }), '_sprint.md');
  assert.equal(name({ scope: 'sprint', project: 'web' }), '_sprint-WEB.md');
  assert.equal(
    name({ scope: 'sprint', project: 'WEB', sprint: 'Sprint 12' }),
    '_sprint-WEB-Sprint-12.md',
  );
  assert.equal(name({ scope: 'project', project: 'WEB' }), '_project-WEB.md');
  // Other filters and custom JQL: a hash of the query, so lists do not overwrite each other.
  const bugs = name({ scope: 'project', project: 'WEB', types: 'Bug' });
  const stories = name({ scope: 'project', project: 'WEB', types: 'Story' });
  assert.match(bugs, /^_project-WEB-[0-9a-f]{6}\.md$/);
  assert.notEqual(bugs, stories);
  const a = name({ scope: 'jql', jql: 'key = A-1' });
  assert.match(a, /^_jql-[0-9a-f]{6}\.md$/);
  assert.notEqual(a, name({ scope: 'jql', jql: 'key = A-2' }));
  assert.equal(a, name({ scope: 'jql', jql: 'key = A-1' }));
});

test('the form shows the fields of the selection and the JQL sent', async () => {
  const { run } = await loadDashboard();
  run("$('scope').value = 'project'; $('project').value = ''; refreshSelection()");
  assert.equal(run("$('sprint').closest('[data-scopes]').hidden"), true);
  assert.equal(run("$('projectNeed').textContent"), '(required)');
  assert.equal(run("$('jqlPreview').classList.contains('invalid')"), true);
  run("$('project').value = 'web'; refreshSelection()");
  assert.match(run("$('jqlPreview').textContent"), /^project = "WEB"/);
  run("$('scope').value = 'jql'; refreshSelection()");
  assert.equal(run("$('jql').closest('[data-scopes]').hidden"), false);
});

test('the dashboard opened from a Jira tab takes its site and project', async () => {
  const source = encodeURIComponent('https://jira.example.com/browse/WEB-9');
  const { run } = await loadDashboard({
    url: 'chrome-extension://x/dashboard.html?source=' + source,
  });
  // loadDashboard sets its own site afterwards; the project field keeps the one from the URL.
  assert.equal(run("$('project').value"), 'WEB');
});
