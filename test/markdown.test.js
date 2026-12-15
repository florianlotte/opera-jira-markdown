// Jira rendered HTML to Markdown.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadMarkdown } from './helpers.js';

const MD = loadMarkdown();
const md = (html, options = {}) =>
  MD.convert(html, { baseUrl: 'https://jira.example.com/browse/A-1', ...options }).markdown;

test('code and noformat panels become fenced blocks', () => {
  const html = `<div class="code panel"><div class="codeContent panelContent">
    <pre class="code-java">int a = 1;\nreturn a;</pre></div></div>
    <div class="preformatted panel"><pre>raw text</pre></div>`;
  assert.equal(md(html), '```java\nint a = 1;\nreturn a;\n```\n\n```\nraw text\n```\n');
});

test('monospace, emphasis, mentions and emoticons', () => {
  const html =
    '<p>Run <tt>npm test</tt>, <b>bold</b> <em>it</em> <del>old</del>, ' +
    '<a href="/secure/ViewProfile.jspa?name=jdoe" class="user-hover" rel="jdoe">John Doe</a> ' +
    '<img class="emoticon" src="/images/icons/emoticons/check.png" alt="(/)"></p>';
  assert.equal(md(html), 'Run `npm test`, **bold** *it* ~~old~~, @John Doe (/)\n');
});

test('panels keep their title; tables and lists are converted', () => {
  const html = `<div class="panel"><div class="panelHeader"><b>Acceptance</b></div>
    <div class="panelContent"><ul><li>first<ol><li>nested</li></ol></li><li>second</li></ul></div></div>
    <div class="table-wrap"><table class="confluenceTable"><tbody>
      <tr><th>Given</th><th>Then</th></tr><tr><td>a | b</td><td>c</td></tr>
    </tbody></table></div>`;
  assert.equal(
    md(html),
    '**Acceptance**\n\n- first\n  1. nested\n- second\n\n| Given | Then |\n| --- | --- |\n| a \\| b | c |\n',
  );
});

test('links and images go through rewrite; other URLs are made absolute', () => {
  const rewrite = (url) =>
    url.includes('/secure/attachment/10/') ? '_attachments/shot.png' : null;
  const html =
    '<p><a href="/secure/attachment/10/shot.png"><img src="/secure/thumbnail/10/_thumb_10.png" alt="shot"></a> ' +
    '<a href="https://example.org/a b">doc</a> <a href="#anchor">here</a></p>';
  const r = MD.convert(html, { baseUrl: 'https://jira.example.com/browse/A-1', rewrite });
  assert.equal(
    r.markdown,
    '[![shot](https://jira.example.com/secure/thumbnail/10/_thumb_10.png)](_attachments/shot.png) [doc](https://example.org/a%20b) [here](#anchor)\n',
  );
  // Values from jsdom come from another realm: copy them before deepEqual.
  assert.deepEqual(
    Array.from(r.images, (i) => i.alt),
    ['shot'],
  );
});

test('Markdown characters in text are escaped', () => {
  assert.equal(md('<p>a_b *c* [d]</p>'), 'a\\_b \\*c\\* \\[d\\]\n');
});
