'use strict';
/**
 * Reads Jira addresses. Shared by the dashboard (<script>) and the service worker
 * (importScripts), exposed as the global JiraUrl.
 */
const JiraUrl = (() => {
  const KEY = /^[A-Z][A-Z0-9_]*-\d+$/i;
  // Data Center may live under a context path (https://host/jira/browse/KEY-1): it is whatever
  // precedes the first known Jira path segment. Cloud sites never have one.
  const MARKERS = /^(.*?)\/(?:browse|projects|secure|issues|plugins|rest)(?:\/|$)/i;
  const isCloudHost = (host) => /\.(atlassian\.net|jira\.com)$/i.test(host);

  /**
   * @returns {{origin: string, base: string, cloud: boolean, issueKey: string,
   *   projectKey: string, boardId: string} | null} null when not an HTTP(S) URL.
   */
  function parse(raw) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(u.protocol)) return null;
    let p = u.pathname;
    try {
      p = decodeURIComponent(p);
    } catch {
      /* keep the raw path */
    }
    const cloud = isCloudHost(u.hostname);
    const context = cloud ? '' : p.match(MARKERS)?.[1] || '';
    const fromPath = p.match(/\/browse\/([A-Z][A-Z0-9_]*-\d+)(?:\/|$)/i)?.[1];
    const selected = u.searchParams.get('selectedIssue');
    const issueKey = (fromPath || (KEY.test(selected || '') ? selected : '') || '').toUpperCase();
    const projectKey = (
      issueKey.replace(/-\d+$/, '') ||
      p.match(/\/projects\/([A-Z][A-Z0-9_]*)(?:\/|$)/i)?.[1] ||
      p.match(/\/browse\/([A-Z][A-Z0-9_]*)\/?$/i)?.[1] ||
      u.searchParams.get('projectKey') ||
      ''
    ).toUpperCase();
    const boardId = u.searchParams.get('rapidView') || p.match(/\/boards\/(\d+)/)?.[1] || '';
    return { origin: u.origin, base: u.origin + context, cloud, issueKey, projectKey, boardId };
  }
  const isIssueKey = (s) => KEY.test(String(s || ''));
  return { parse, isIssueKey };
})();
