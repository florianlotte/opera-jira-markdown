#!/usr/bin/env bash
# PostToolUse(Write|Edit): format the edited file with Prettier, then syntax-check it.
# Exit 2 sends stderr back to Claude as feedback.
f=$(jq -r '.tool_input.file_path // .tool_response.filePath')
[ -f "$f" ] || exit 0
root="${CLAUDE_PROJECT_DIR:-$(pwd)}"

case "$f" in
  "$root"/node_modules/*) exit 0 ;;
  "$root"/*)
    if [ -x "$root/node_modules/.bin/prettier" ]; then
      (cd "$root" && ./node_modules/.bin/prettier --write --ignore-unknown --log-level warn "$f") || exit 2
    fi
    ;;
esac

case "$f" in
  *.js) node --check "$f" || exit 2 ;;
  */manifest.json) jq -e . "$f" >/dev/null || exit 2 ;;
esac
exit 0
