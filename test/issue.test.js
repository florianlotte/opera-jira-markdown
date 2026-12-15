// One issue to Markdown: front matter, details, custom fields, links, attachments, comments.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadDashboard, SITE } from './helpers.js';
import { issue } from './fixtures.js';

const OPTIONS = { frontmatter: true, comments: true, customFields: true };

async function render(data, ctx = {}) {
  const { run } = await loadDashboard();
  return run('issueMarkdown')(SITE, data, {
    options: OPTIONS,
    exportedAt: '2026-03-01T00:00:00.000Z',
    ...ctx,
  });
}

test('front matter and details summarize the issue', async () => {
  const md = await render(
    issue('PROJ-7', {
      fields: {
        labels: ['backend'],
        fixVersions: [{ name: '2.0' }],
        customfield_10100: [
          'com.atlassian.greenhopper.service.sprint.Sprint@1a[id=3,rapidViewId=2,state=CLOSED,name=Sprint 11,startDate=…]',
          { id: 4, name: 'Sprint 12', state: 'active' },
        ],
        customfield_10101: 'PROJ-1',
      },
    }),
  );
  assert.match(
    md,
    /^---\nkey: "PROJ-7"\nsummary: "Summary of PROJ-7"\ntype: "Story"\nstatus: "In Progress"\npriority: "Medium"\nassignee: "Jane Roe"\nreporter: "John Doe"\nproject: "PROJ"\nsprints: \["Sprint 11", "Sprint 12"\]\nactiveSprint: "Sprint 12"\nepic: "PROJ-1"\nlabels: \["backend"\]\nfixVersions: \["2.0"\]\n/,
  );
  assert.match(md, /url: "https:\/\/jira\.example\.com\/jira\/browse\/PROJ-7"\n/);
  assert.match(md, /\n# PROJ-7: Summary of PROJ-7\n/);
  assert.match(md, /- \*\*Sprint:\*\* Sprint 11 \(closed\), Sprint 12 \(active\)\n/);
  // The epic was not exported: it links to Jira.
  assert.match(
    md,
    /- \*\*Epic:\*\* \[PROJ-1\]\(https:\/\/jira\.example\.com\/jira\/browse\/PROJ-1\)\n/,
  );
  assert.match(md, /## Description\n\n# Goal\n/);
});

test('without front matter, the file starts with the title', async () => {
  const md = await render(issue('PROJ-7'), { options: { ...OPTIONS, frontmatter: false } });
  assert.ok(md.startsWith('# PROJ-7: Summary of PROJ-7\n'));
});

test('custom fields: rich text as sections, simple values listed, internal ones hidden', async () => {
  const md = await render(
    issue('PROJ-7', {
      fields: {
        customfield_10102: 5,
        customfield_10103: '* Given a user\n* Then it works',
        customfield_10105: { value: 'Platform', child: { value: 'API' } },
        customfield_10106: '{summaryBean=com.atlassian…}',
      },
      names: { customfield_10106: 'Development' },
      renderedFields: {
        customfield_10103: '<ul><li>Given a user</li><li>Then it works</li></ul>',
      },
    }),
  );
  assert.match(md, /## Acceptance Criteria\n\n- Given a user\n- Then it works\n/);
  assert.match(
    md,
    /## Other fields\n\n- \*\*Story Points:\*\* 5\n- \*\*Team Choice:\*\* Platform \/ API\n/,
  );
  assert.doesNotMatch(md, /Rank|Development|0\|i0001/);
});

test('custom fields can be left out', async () => {
  const md = await render(issue('PROJ-7', { fields: { customfield_10102: 5 } }), {
    options: { ...OPTIONS, customFields: false },
  });
  assert.doesNotMatch(md, /Story Points/);
});

test('sub-tasks and linked issues link to local copies when they exist', async () => {
  const linkTo = (key) => (key === 'PROJ-8' ? '../PROJ-8/index.md' : null);
  const md = await render(
    issue('PROJ-7', {
      fields: {
        subtasks: [
          { key: 'PROJ-8', fields: { summary: 'Write tests', status: { name: 'To Do' } } },
        ],
        issuelinks: [
          {
            type: { inward: 'is blocked by', outward: 'blocks' },
            inwardIssue: {
              key: 'OPS-3',
              fields: { summary: 'Open port', status: { name: 'Done' } },
            },
          },
        ],
      },
    }),
    { linkTo },
  );
  assert.match(
    md,
    /## Sub-tasks\n\n- \[PROJ-8\]\(\.\.\/PROJ-8\/index\.md\) Write tests — \*To Do\*\n/,
  );
  assert.match(
    md,
    /## Linked issues\n\n- is blocked by \[OPS-3\]\(https:\/\/jira\.example\.com\/jira\/browse\/OPS-3\) Open port — \*Done\*\n/,
  );
});

test('attachments and the images of the description point to the downloaded files', async () => {
  const content = `${SITE.base}/secure/attachment/501/mock%20up.png`;
  const md = await render(
    issue('PROJ-7', {
      fields: {
        attachment: [
          { id: '501', filename: 'mock up.png', size: 2048, content },
          {
            id: '502',
            filename: 'big.zip',
            size: 4096,
            content: `${SITE.base}/secure/attachment/502/big.zip`,
          },
        ],
      },
      renderedFields: {
        description: `<p><span class="image-wrap"><img src="/jira/secure/attachment/501/501_mock%20up.png"></span> see <a href="/jira/browse/PROJ-7">self</a></p>`,
      },
    }),
    { attachments: new Map([['501', 'mock up.png']]) },
  );
  assert.match(md, /!\[\]\(_attachments\/mock%20up\.png\) see \[self\]\(index\.md\)/);
  assert.match(md, /- \[mock up\.png\]\(_attachments\/mock%20up\.png\) \(2 KB\)\n/);
  // Not downloaded: the link stays on Jira.
  assert.match(
    md,
    /- \[big\.zip\]\(https:\/\/jira\.example\.com\/jira\/secure\/attachment\/502\/big\.zip\) \(4 KB\)\n/,
  );
});

test('comments in order, with their author and date', async () => {
  const data = issue('PROJ-7');
  data.comments = [
    {
      id: '1',
      author: { displayName: 'Ann' },
      created: '2026-01-06T08:00:00.000+0100',
      html: '<p>First <b>idea</b></p>',
    },
    {
      id: '2',
      author: { displayName: 'Bob' },
      created: '2026-01-07T09:15:00.000+0100',
      body: 'plain body',
    },
  ];
  const md = await render(data);
  assert.match(
    md,
    /## Comments \(2\)\n\n### Ann — 2026-01-06 08:00\n\nFirst \*\*idea\*\*\n\n### Bob — 2026-01-07 09:15\n\nplain body\n$/,
  );
  const without = await render(data, { options: { ...OPTIONS, comments: false } });
  assert.doesNotMatch(without, /Comments/);
});

test('Data Center sprint names may contain commas', async () => {
  const md = await render(
    issue('PROJ-7', {
      fields: {
        customfield_10100: [
          'com.atlassian.greenhopper.service.sprint.Sprint@9[id=8,rapidViewId=2,state=FUTURE,name=Sprint 13, hardening,startDate=<null>,endDate=<null>,completeDate=<null>,sequence=8,goal=]',
        ],
      },
    }),
  );
  assert.match(md, /sprints: \["Sprint 13, hardening"\]\n/);
  assert.match(md, /- \*\*Sprint:\*\* Sprint 13, hardening \(future\)\n/);
  assert.doesNotMatch(md, /activeSprint/);
});

test('Flagged and Team are shown with the other fields', async () => {
  const md = await render(
    issue('PROJ-7', {
      names: { customfield_10200: 'Flagged', customfield_10201: 'Team' },
      fields: {
        customfield_10200: [{ value: 'Impediment' }],
        customfield_10201: { name: 'Payments' },
      },
    }),
  );
  assert.match(md, /- \*\*Flagged:\*\* Impediment\n/);
  assert.match(md, /- \*\*Team:\*\* Payments\n/);
});

test('comments say when they were edited and who may see them', async () => {
  const data = issue('PROJ-7');
  data.comments = [
    {
      id: '1',
      author: { displayName: 'Ann' },
      created: '2026-01-06T08:00:00.000+0100',
      updated: '2026-01-08T17:30:00.000+0100',
      visibility: { type: 'role', value: 'Developers' },
      body: 'internal note',
    },
  ];
  assert.match(
    await render(data),
    /### Ann — 2026-01-06 08:00 \(edited 2026-01-08 17:30\) · 🔒 Developers\n/,
  );
});
