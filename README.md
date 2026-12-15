# Jira → Markdown for Opera

An Opera (Chromium) **Manifest V3** extension that downloads your Jira issues as Markdown files on your local disk: the issues assigned to you, a sprint, a project, or any JQL query. The files are meant as a working base for coding agents: one folder per issue key, with the description, acceptance criteria, sub-tasks, links, attachments and comments.

No server, no API token, no remote dependency: everything runs in your browser, with your existing Jira session.

## Features

- **Selections**: issues assigned to you, the open sprint (or a sprint by ID or name), a whole project, or a custom JQL query; filter by issue type, only yours, resolved or not. The JQL sent to Jira is shown as you type.
- Jira **Data Center / Server** and **Cloud**, detected from the URL.
- One stable folder per issue key: `PROJ/PROJ-123/index.md`, whatever the summary.
- YAML front matter (key, type, status, sprint, epic, parent, labels, versions…), a details list, the description, rich custom fields such as acceptance criteria as their own sections, the other custom fields (story points…), sub-tasks, linked issues and comments.
- **Attachments** downloaded next to each issue; images in the description and links between exported issues point to the local files.
- **Index files** for agents: `PROJ/_issues.md` lists every exported issue of a project, and each selection writes its last result to the root (`_my-issues.md`, `_sprint.md`, `_project-PROJ.md`, `_jql.md`).
- **Incremental**: an issue whose Jira “updated” date has not changed is skipped without even being requested.
- **Automatic sync**: while the dashboard tab stays open, the selection is exported again every N minutes; only changed issues are written.
- **Safe by default**: downloads stay locked until a diagnostic passes, requests are sequential and throttled, Jira permissions are never bypassed, nothing leaves your machine.

Works in Opera and should work in other Chromium browsers that support the File System Access API (Chrome, Edge, Brave); only Opera is targeted.

## Installation

1. Download `opera-jira-markdown.zip` from the latest release and unzip it (or clone this repository: the repository folder is the extension).
2. Open `opera://extensions` in Opera and enable **Developer mode**.
3. Click **Load unpacked** and select the folder that contains `manifest.json`.
4. Open your Jira and sign in.
5. On a Jira page, click the extension icon (pin it if needed). A dashboard opens, with the site and project of that page filled in.
6. Click **Allow this site**, choose the selection, then **Choose local root folder**.
7. Run the diagnostic, enable downloads, then **Export selection** or **Export current issue**. Tick **Automatic** to keep the folder in sync.

Keep a Jira tab open while exporting: requests go through it, with your session.

## Output structure

```text
ROOT_FOLDER/
├── _my-issues.md            (last result of "Issues assigned to me", with the JQL)
├── _sprint-PROJ.md          (last result of "Sprint" for project PROJ)
└── PROJ/
    ├── _issues.md           (every exported issue of the project)
    ├── PROJ-123/
    │   ├── index.md
    │   └── _attachments/
    │       └── mockup.png
    └── PROJ-124/
        └── index.md
```

An `index.md` looks like this:

```markdown
---
key: 'PROJ-123'
summary: 'Sign in with SSO'
type: 'Story'
status: 'In Progress'
sprints: ['Sprint 12']
epic: 'PROJ-100'
url: 'https://jira.example.com/browse/PROJ-123'
---

# PROJ-123: Sign in with SSO

- **Type:** Story
- **Status:** In Progress
- **Sprint:** Sprint 12
- **Epic:** [PROJ-100](../PROJ-100/index.md)

## Description

…

## Acceptance Criteria

- Given …

## Other fields

- **Story Points:** 5

## Sub-tasks

- [PROJ-124](../PROJ-124/index.md) Add the SSO button — _To Do_

## Attachments

- [mockup.png](_attachments/mockup.png) (120 KB)

## Comments (2)

### Jane Roe — 2026-01-06 08:00

…
```

## Using the files with agents

Point the agent at the root folder, or at one issue folder. For example: “Read `PROJ/PROJ-123/index.md` and its attachments, then implement the story”, or “Go through `_sprint-PROJ.md` and propose an implementation plan per story”. The front matter gives the status and links without parsing the body.

## Options

- **Download attachments**, up to a maximum size per file.
- **Include comments**, **Include custom fields**, **Add YAML front matter**.
- **Skip unchanged issues**: based on the issue's “updated” date recorded in this browser. Changing a content option writes every issue again once.
- **Delay between issues**: fixed or random, only between issues actually downloaded.
- **Debug trace** in the log, and **Save log**.

## Security and privacy

- Downloads start **locked** on every dashboard open; they are enabled explicitly after a diagnostic, for this tab only, and never persisted.
- REST calls run inside your open Jira tab with `credentials: 'same-origin'`: no cookie or API token is read or stored by the extension.
- Requests are sequential (≥ 250 ms apart), wait out network loss, and honor `429`/`503` `Retry-After`. A `401` or sign-in redirect stops the export and locks downloads; `403`/`404` issues are skipped, never worked around.
- Host access is requested per site, at runtime.
- The extension never deletes local files and sends nothing to any third-party service.

## Limits

- Jira Cloud serves attachments from Atlassian's media service after a redirect; if your browser refuses that download, the issue is still exported with links to the attachments in Jira.
- The Markdown comes from Jira's rendered HTML: macros from apps (diagrams, plugins) may be lost.
- At most 5,000 issues per selection.

## Development

Plain JavaScript, no build step. `package.json` holds dev tooling only (never shipped in the zip).

```sh
npm ci
npm test            # Node test runner + jsdom
npm run lint        # ESLint
npm run format      # Prettier
```

## Changelog

### Version 0.1.0 — First version

- Export the issues assigned to you, a sprint, a project or a JQL query to `PROJ/KEY/index.md`, with attachments, custom fields, sub-tasks, links and comments.
- Index files for agents: `PROJ/_issues.md` and one list per selection at the root.
- Incremental export based on the issue's “updated” date, resume queue, automatic sync while the dashboard is open.
- Jira Data Center / Server and Cloud.

## License

MIT
