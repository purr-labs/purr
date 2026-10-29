#!/usr/bin/env bash
# Boots purr for the merge box's browser pass, against the in-process fake GitHub
# fetch (.smoke/fakeGitHubFetch.ts). Nothing here can reach GitHub.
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
mkdir -p "$SMOKE/state" "$SMOKE/cache"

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
bun -e "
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

# The session's own state file, pointing purr at the scratch clone.
bun -e '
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

bun -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const token = "smoke_token_octocat";
const fp = crypto.createHash("sha256").update(token).digest("hex");
fs.writeFileSync(process.argv[1], JSON.stringify({
  [fp]: { host: "github.com", userId: "U_octocat", login: "octocat" },
}, null, 2) + "\n");
' "$SMOKE/state/fingerprints.json"

echo "smoke dir: $SMOKE"
echo "head oid:  $HEAD_OID"
cd "$CLONE"
PURR_STATE_DIR="$SMOKE/state" \
PURR_CACHE_DIR="$SMOKE/cache" \
GH_REPO="octo/smoke" \
  exec bun --use-system-ca "$ROOT/perf/serve.ts" --dir "$SMOKE" --port "$PORT"
