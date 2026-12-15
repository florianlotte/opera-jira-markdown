/*
 * Jira rendered HTML (renderedFields, renderedBody) to Markdown, with no remote dependencies.
 * Jira Data Center and Cloud render wiki markup to the same kind of HTML: code and noformat
 * panels, info panels, tables, image thumbnails, issue links and user mentions.
 */
'use strict';
// Global consumed by dashboard.js (loaded after this file).
const MD = (() => {
  const esc = (s) =>
    String(s || '')
      .replace(/\\/g, '\\\\')
      .replace(/([*_`[\]])/g, '\\$1');
  const clean = (s) =>
    String(s || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n');
  const lower = (node) => node.tagName?.toLowerCase() || '';
  function codeBlock(text, lang) {
    const body = String(text || '').replace(/\n+$/, '');
    const fence = body.includes('```') ? '````' : '```';
    return `\n\n${fence}${lang || ''}\n${body}\n${fence}\n\n`;
  }
  function inlineCode(text) {
    const t = String(text || '');
    const fence = t.includes('`') ? '``' : '`';
    return fence + (fence === '``' ? ' ' + t + ' ' : t) + fence;
  }

  /**
   * @param {string} html Rendered Jira field.
   * @param {object} options
   * @param {string} options.baseUrl URL used to resolve relative links.
   * @param {(url: string) => string|null} [options.rewrite] Maps an absolute URL (attachment,
   *   issue) to a local relative path, or null to keep the URL.
   * @returns {{markdown: string, images: {url: string, alt: string}[]}}
   */
  function convert(html, options = {}) {
    const { baseUrl = '', rewrite = () => null } = options;
    const doc = new DOMParser().parseFromString(html || '', 'text/html');
    doc.querySelectorAll('script,style,noscript,svg,iframe').forEach((x) => x.remove());
    const images = [];

    function urlOf(src) {
      try {
        return new URL(src, baseUrl).href;
      } catch {
        return src || '';
      }
    }
    const encodeTarget = (url) => url.replace(/ /g, '%20').replace(/\)/g, '%29');
    const target = (url) => encodeTarget(rewrite(url) ?? url);
    function image(url, alt) {
      if (!url) return alt ? `*[${esc(alt)}]*` : '';
      images.push({ url, alt });
      return `![${esc(alt)}](${target(url)})`;
    }

    function walk(node) {
      if (node.nodeType === 3) return esc(node.nodeValue.replace(/\s+/g, ' '));
      if (node.nodeType !== 1) return '';
      const tag = lower(node);
      const content = () => walkChildren(node);

      if (tag === 'br') return '  \n';
      if (tag === 'hr') return '\n\n---\n\n';
      if (/^h[1-6]$/.test(tag))
        return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + content().trim() + '\n\n';
      if (['strong', 'b'].includes(tag)) return wrap('**', content());
      if (['em', 'i', 'cite'].includes(tag)) return wrap('*', content());
      if (['del', 's', 'strike'].includes(tag)) return wrap('~~', content());
      // {{monospace}} renders as <tt> in Jira.
      if (tag === 'code' || tag === 'tt') return inlineCode(node.textContent);
      if (tag === 'pre') {
        // {code:java} renders as <pre class="code-java">; {noformat} as a bare <pre>.
        const lang =
          node.getAttribute('data-language') ||
          node.className.match(/(?:^|\s)code-([\w+#-]+)/)?.[1] ||
          '';
        return codeBlock(node.textContent, lang === 'none' ? '' : lang);
      }
      if (tag === 'a') {
        const text = content().trim();
        // User mentions: keep the name, the profile link is useless outside Jira.
        if (/\buser-hover\b/.test(node.className) || node.hasAttribute('data-account-id'))
          return text.startsWith('@') ? text : '@' + text;
        const href = node.getAttribute('href');
        const label = text || href || '';
        if (!href) return label;
        if (href.startsWith('#')) return `[${label}](${encodeTarget(href)})`;
        return `[${label}](${target(urlOf(href))})`;
      }
      if (tag === 'img') {
        const alt = node.getAttribute('alt') || '';
        if (/\bemoticon\b/.test(node.className)) return esc(alt); // e.g. "(/)", meaning kept
        const src = node.getAttribute('data-src') || node.getAttribute('src') || '';
        return image(src.startsWith('data:') ? '' : urlOf(src), alt);
      }
      if (tag === 'ul' || tag === 'ol') {
        // Item content, nested lists included, is indented once, under the item's text.
        let counter = Number(node.getAttribute('start') || 1);
        const items = Array.from(node.children)
          .filter((x) => lower(x) === 'li')
          .map((li) => {
            const prefix = tag === 'ol' ? `${counter++}. ` : '- ';
            const body = walkChildren(li)
              .trim()
              .replace(/\n\n+(?=\s*(?:[-*] |\d+\. ))/g, '\n')
              .replace(/\n/g, '\n' + ' '.repeat(prefix.length));
            return prefix + body;
          });
        return '\n\n' + items.join('\n') + '\n\n';
      }
      if (tag === 'table') {
        // Direct rows only, so nested tables do not leak their rows into the outer table.
        const rows = Array.from(
          node.querySelectorAll(
            ':scope > tr, :scope > thead > tr, :scope > tbody > tr, :scope > tfoot > tr',
          ),
        ).map((tr) =>
          Array.from(tr.children)
            .filter((c) => /^(td|th)$/i.test(c.tagName))
            .map((td) =>
              walkChildren(td)
                .trim()
                .replace(/ *\n+ */g, '<br>')
                .replace(/\|/g, '\\|'),
            ),
        );
        const width = Math.max(0, ...rows.map((r) => r.length));
        if (!width) return '';
        const pad = (r) => Array.from({ length: width }, (_, i) => r[i] || '');
        const lines = rows.map((r) => '| ' + pad(r).join(' | ') + ' |');
        lines.splice(1, 0, '| ' + Array(width).fill('---').join(' | ') + ' |');
        return '\n\n' + lines.join('\n') + '\n\n';
      }
      if (tag === 'blockquote')
        return (
          '\n\n' +
          content()
            .trim()
            .split('\n')
            .map((l) => '> ' + l)
            .join('\n') +
          '\n\n'
        );
      // {panel:title=X} renders a header div: keep the title as a bold line.
      if (/\bpanelHeader\b/.test(node.className)) {
        const title = content()
          .trim()
          .replace(/^\*\*([^]*)\*\*$/, '$1');
        return title ? '\n\n**' + title + '**\n\n' : '';
      }
      if (['p', 'div', 'section', 'article', 'dl', 'dt', 'dd'].includes(tag))
        return '\n\n' + content().trim() + '\n\n';
      return content();
    }
    function wrap(mark, text) {
      const t = text.trim();
      return t ? mark + t + mark : '';
    }
    function walkChildren(node) {
      return Array.from(node.childNodes).map(walk).join('');
    }
    return { markdown: clean(walkChildren(doc.body)).trim() + '\n', images };
  }
  return { convert };
})();
