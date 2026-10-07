#!/usr/bin/env bash
# Boots purr for the merge box's browser pass, against the PATH-shimmed fake `gh`
# in this directory. NO real `gh` is on the PATH the server sees, so a browser
# click cannot reach GitHub even in principle — see fake-gh.cjs's own note.
#
# usage: .smoke/run.sh <port> [state-overrides-json]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${1:?usage: run.sh <port> [state-json]}"
OVERRIDES="${2:-{\}}"

SMOKE="$ROOT/.smoke/run"
if [ -d "$SMOKE/chrome" ]; then
  find "$SMOKE" -mindepth 1 -maxdepth 1 ! -name chrome -exec rm -rf {} +
else
  rm -rf "$SMOKE"
fi
mkdir -p "$SMOKE/bin" "$SMOKE/state" "$SMOKE/cache"

# A scratch origin + clone, so the diff and the commit rail are real git.
ORIGIN="$SMOKE/github.com/octo/smoke.git"
mkdir -p "$ORIGIN"
git init -q --bare "$ORIGIN"
CLONE="$SMOKE/clone"
git clone -q "$ORIGIN" "$CLONE" 2>/dev/null
git -C "$CLONE" config user.email s@s
git -C "$CLONE" config user.name smoke
export GIT_AUTHOR_DATE="2026-09-01T00:00:00Z"
export GIT_COMMITTER_DATE="2026-09-01T00:00:00Z"
printf 'the widget sits\nthe widget waits\n' > "$CLONE/widget.txt"
git -C "$CLONE" add .
git -C "$CLONE" commit -qm base
BASE_OID="$(git -C "$CLONE" rev-parse HEAD)"
printf 'the widget sits\nthe widget purrs\n' > "$CLONE/widget.txt"
git -C "$CLONE" commit -aqm 'Teach the widget to purr'
C1_OID="$(git -C "$CLONE" rev-parse HEAD)"
printf 'the widget sits\nthe widget purrs\nthe widget purrs again\n' > "$CLONE/widget.txt"
git -C "$CLONE" commit -aqm 'Make the purr louder'
HEAD_OID="$(git -C "$CLONE" rev-parse HEAD)"
git -C "$CLONE" push -q origin "$BASE_OID:refs/heads/main"
git -C "$CLONE" push -q origin "$HEAD_OID:refs/pull/42/head"
git -C "$CLONE" checkout -qB main "$BASE_OID"

# The fake gh's mutable state — which merge status to report, whether the merge
# has happened yet. Per-run, so a screenshot pass can flip one field and reload.
node -e "
const fs = require('node:fs');
const base = {
  headOid: process.argv[1],
  c1Oid: process.argv[2],
  merged: false,
  isDraft: false,
  mergeStateStatus: 'CLEAN',
  mergeable: 'MERGEABLE',
  reviewDecision: 'APPROVED',
  headRefDeleted: false,
  title: 'Teach the widget to purr',
  assignees: [],
  reviewRequests: [],
  rollup: [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
  ],
};
fs.writeFileSync(process.argv[3], JSON.stringify({ ...base, ...JSON.parse(process.argv[4]) }));
" "$HEAD_OID" "$C1_OID" "$SMOKE/state.json" "$OVERRIDES"

# The shim, plus symlinks to exactly the tools purr needs. The server's PATH is
# then ONLY this directory — so `gh` resolves to the fake and the real `gh` is not
# on it at all, rather than merely shadowed by it.
NODE_BIN="$(command -v node)"
GIT_BIN="$(command -v git)"
ln -s "$NODE_BIN" "$SMOKE/bin/node"
ln -s "$GIT_BIN" "$SMOKE/bin/git"
# An absolute-path shebang (`/bin/sh`, not `#!/usr/bin/env bash`): the server's
# PATH holds only this directory, so `env` would have no shell to find.
cat > "$SMOKE/bin/gh" <<SHIM
#!/bin/sh
exec "$NODE_BIN" "$ROOT/.smoke/fake-gh.cjs" "\$@"
SHIM
chmod +x "$SMOKE/bin/gh"
if PATH="$SMOKE/bin" command -v gh | grep -qv "$SMOKE/bin/gh"; then
  echo "refusing to run: a gh other than the shim is reachable" >&2
  exit 1
fi

# The session's own state file, pointing purr at the scratch clone.
node -e '
const fs = require("node:fs");
const clone = process.argv[1];
const overrides = JSON.parse(process.argv[2] || "{}");
const session = {
  approved: overrides.approved ?? {},
  collapsed: overrides.collapsed ?? [],
  notes: overrides.notes ?? [],
  repoPath: clone,
};
fs.writeFileSync(process.argv[3], JSON.stringify(session));
' "$CLONE" "$OVERRIDES" "$SMOKE/state/octo__smoke__42.json"

echo "smoke dir: $SMOKE"
echo "head oid:  $HEAD_OID"
cd "$CLONE"
PATH="$SMOKE/bin" \
PURR_STATE_DIR="$SMOKE/state" \
PURR_CACHE_DIR="$SMOKE/cache" \
PURR_SMOKE_DIR="$SMOKE" \
  exec node "$ROOT/bin/purr.ts" 42 --port "$PORT" --no-open
