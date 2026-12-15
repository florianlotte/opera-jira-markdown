# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Opera (Chromium) Manifest V3 extension that downloads Jira issues (assigned to me, a sprint, a project, or a JQL query) to Markdown files on local disk, as a working base for coding agents. It is the Jira counterpart of `../opera-confluence-markdown`: same architecture and patterns; check how that project solved a problem before inventing a new approach.

Plain vanilla JS: no build step, no bundler; the repo folder is the unpacked extension. Files are classic scripts sharing globals, not ES modules. `package.json` holds dev-only tooling (Prettier, ESLint, jsdom) and is never shipped in the zip.

- `background.js` — service worker: toolbar state from the dashboard's `status` messages, ✓ badge on tabs of exported issues, opens/focuses the dashboard. It records no visits.
- `dashboard.html` / `dashboard.js` — all export logic: JQL selection, diagnostic and download lock, REST calls through the Jira tab, issue → Markdown, index files, resume queue, automatic sync.
- `jira-url.js` (global `JiraUrl`), `store.js` (global `Store`, IndexedDB: `state` + one `versions` record per issue), `markdown.js` (global `MD`, rendered HTML → Markdown) — loaded by `<script>` tags before `dashboard.js`, and the first two by `importScripts` in the worker.

Output layout is a contract with the user's agents: `<root>/PROJ/PROJ-123/index.md` (+ `_attachments/`), `PROJ/_issues.md`, one list per selection at the root (`selectionFileName`: `_my-issues.md`, `_sprint-PROJ.md`, `_project-PROJ.md`; extra filters and custom JQL add a hash, `_jql-<hash>.md`) and `_selections.md`. Don't change paths or the front matter keys without saying so; bump `FORMAT_VERSION` in `dashboard.js` when the Markdown changes, so issues are rewritten once. Never delete local files: a moved issue leaves a stub, an inaccessible one is flagged (`markGone`).

REST: `/rest/api/2` everywhere (issue GET with `expand=renderedFields,names`, so Markdown is converted from rendered HTML). Search uses `/search/jql` (token paging) on Cloud and `/search` (startAt paging) on Data Center, each falling back on the other on 404/410. Unchanged issues are skipped without an issue request by comparing the search result's `stamp` (`updated` + parent, sub-tasks and links, so `LIST_FIELDS` must keep those) with the stored version entry; anything shown in a file that the search cannot see (an epic's issues) must disable that pre-check or go into the stamp. Each selection remembers its keys between runs, so issues that left it are read once more.

## Commands

- `npm test` — Node test runner + jsdom (`node --test test/*.test.js`). Run a single file with `node --test test/<name>.test.js`.
- `npm run lint` — ESLint flat config (browser + webextensions globals, `sourceType: 'script'`; tests and `scripts/*.mjs` are Node ES modules). Run before finishing a change.
- `npm run format` / `npm run format:check` — Prettier (`singleQuote`, `printWidth: 100`). A PostToolUse hook already formats and `node --check`s every edited file.

## Testing

`test/helpers.js` evaluates the classic scripts in a jsdom window: `loadDashboard()` stubs `chrome.*`, shrinks `LIMITS`, and returns `run(code)` to read or replace dashboard.js bindings (e.g. `run('api = async (site, path) => …')`). `memoryRoot()` is an in-memory folder handle, so the real `writeFile` runs; `test/fixtures.js` builds made-up issues. Values coming from jsdom are from another realm: wrap arrays in `Array.from` before `assert.deepEqual`.

Automated tests cannot reach Opera or Jira. Also verify manually: `opera://extensions` → Developer mode → "Load unpacked" (or reload) on the repo folder, then test against a real Jira. After editing the service worker or `manifest.json`, the extension must be reloaded; dashboard changes only need the tab refreshed. Say explicitly when a change could not be verified in the browser.

## Conventions

- Prettier is the source of truth for formatting.

## Releases

Use `/release`: bump `version` in `manifest.json`, add a `### Version X.Y.Z` section at the top of the README changelog, build `opera-jira-markdown.zip`.

The repository is public on GitHub (`florianlotte/opera-jira-markdown`). Never commit real Jira data (instance URLs, project keys, issue keys, summaries or people from an employer or client): test fixtures use made-up values. Commits use the GitHub noreply e-mail set in the repo's git config.
