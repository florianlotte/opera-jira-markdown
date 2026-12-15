---
name: release
description: Cut a new version of the extension — bump manifest version, document changes in the README, and build the distributable zip.
disable-model-invocation: true
---

Release the extension. Optional argument: the new version or bump level (`patch`, `minor`, `major`): $ARGUMENTS

1. Read the current `version` in `manifest.json`. Compute the new version from $ARGUMENTS (default: `minor`). If the working tree has uncommitted changes, list them and confirm they belong in this release.
2. Update `"version"` in `manifest.json`. Validate with `jq -e . manifest.json`.
3. Summarize user-visible changes since the last release (`git log` since the last version tag, plus the diff). Add a `### Version X.Y.Z — <short title>` section at the top of the `## Changelog` in `README.md` (newest first), matching the bullet style of earlier version sections. Show it to the user for approval.
4. Run `npm test`, `npm run lint` and `npm run format:check`; stop and report if any fails.
5. Build the zip with only the extension files. The current list is below; if files were added, derive it again from what the extension loads: `manifest.json`, every file it references (service worker, icons, etc.), every `<script>`/`<link>` in its HTML pages, plus `README.md`. Never include `.git`, `.claude`, `.remember`, `node_modules`, `test`, `scripts`, `package*.json`, lint/format configs or `CLAUDE.md`.
   ```sh
   rm -f opera-jira-markdown.zip
   zip -X opera-jira-markdown.zip manifest.json background.js store.js jira-url.js dashboard.html dashboard.js markdown.js style.css README.md icons/*.png
   unzip -l opera-jira-markdown.zip
   ```
   If the file list differs from the CI workflow's zip step (`.github/workflows/`), point it out so both stay in sync.
6. Remind the user to reload the unpacked extension in `opera://extensions` and smoke-test before distributing. Do not commit, tag, or push unless asked.
7. When asked to publish: commit, create an annotated tag `vX.Y.Z`, and push the commit and the tag.
