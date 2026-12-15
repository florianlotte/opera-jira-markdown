// Made-up Jira issues, shaped like GET /rest/api/2/issue/KEY?expand=renderedFields,names.
export const BASE = 'https://jira.example.com/jira';

export function issue(key, extra = {}) {
  const { fields = {}, renderedFields = {}, names = {}, ...rest } = extra;
  const id = key.match(/\d+$/)[0];
  return {
    id,
    key,
    names: {
      customfield_10100: 'Sprint',
      customfield_10101: 'Epic Link',
      customfield_10102: 'Story Points',
      customfield_10103: 'Acceptance Criteria',
      customfield_10104: 'Rank',
      customfield_10105: 'Team Choice',
      ...names,
    },
    fields: {
      summary: `Summary of ${key}`,
      issuetype: { name: 'Story' },
      status: { name: 'In Progress' },
      priority: { name: 'Medium' },
      resolution: null,
      assignee: { displayName: 'Jane Roe', name: 'jroe' },
      reporter: { displayName: 'John Doe', name: 'jdoe' },
      project: { key: key.replace(/-\d+$/, '') },
      labels: [],
      components: [],
      fixVersions: [],
      versions: [],
      created: '2026-01-05T09:30:00.000+0100',
      updated: '2026-02-01T10:00:00.000+0100',
      description: 'h1. Goal',
      attachment: [],
      subtasks: [],
      issuelinks: [],
      comment: { comments: [], total: 0, maxResults: 0 },
      customfield_10100: null,
      customfield_10101: null,
      customfield_10102: null,
      customfield_10103: null,
      customfield_10104: '0|i0001:',
      customfield_10105: null,
      ...fields,
    },
    renderedFields: { description: '<h1>Goal</h1>', ...renderedFields },
    ...rest,
  };
}
