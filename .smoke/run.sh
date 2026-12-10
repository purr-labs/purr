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

# A scratch origin + clone, so the diff and the commit rail are real git. A
# fixture's `repoName` (a long owner and repo) replaces octo/smoke.
REPO_NAME="$(bun -e 'console.log(JSON.parse(process.argv[1]).repoName ?? "octo/smoke")' "$OVERRIDES")"
REPO_OWNER="${REPO_NAME%%/*}"
REPO_SHORT="${REPO_NAME#*/}"
ORIGIN="$SMOKE/github.com/$REPO_NAME.git"
mkdir -p "$ORIGIN"
git init -q --bare "$ORIGIN"
CLONE="$SMOKE/clone"
git clone -q "$ORIGIN" "$CLONE" 2>/dev/null
git -C "$CLONE" config user.email s@s
git -C "$CLONE" config user.name smoke
export GIT_AUTHOR_DATE="2026-09-01T00:00:00Z"
export GIT_COMMITTER_DATE="2026-09-01T00:00:00Z"
TALL_LINES="$(bun -e 'console.log(JSON.parse(process.argv[1]).tallFileLines ?? "")' "$OVERRIDES")"
printf 'the widget sits\nthe widget waits\n' > "$CLONE/widget.txt"
if [ -n "$TALL_LINES" ]; then
  bun -e 'const fs = require("node:fs"); const n = Number(process.argv[1]); fs.writeFileSync(process.argv[2], Array.from({ length: n }, (_, i) => `line ${i + 1} before`).join("\n") + "\n");' "$TALL_LINES" "$CLONE/z-scroll-target"
fi
git -C "$CLONE" add .
git -C "$CLONE" commit -qm base
BASE_OID="$(git -C "$CLONE" rev-parse HEAD)"
printf 'the widget sits\nthe widget purrs\n' > "$CLONE/widget.txt"
git -C "$CLONE" commit -aqm 'Teach the widget to purr'
C1_OID="$(git -C "$CLONE" rev-parse HEAD)"
printf 'the widget sits\nthe widget purrs\nthe widget purrs again\n' > "$CLONE/widget.txt"
if [ -n "$TALL_LINES" ]; then
  bun -e 'const fs = require("node:fs"); const n = Number(process.argv[1]); fs.writeFileSync(process.argv[2], Array.from({ length: n }, (_, i) => `line ${i + 1} after`).join("\n") + "\n");' "$TALL_LINES" "$CLONE/z-scroll-target"
fi
# A fixture's `headFiles` ({ path: text }) are added by the head commit, so the PR
# changes them too.
bun -e '
const fs = require("node:fs");
const path = require("node:path");
const files = JSON.parse(process.argv[2]).headFiles ?? {};
for (const [file, text] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(process.argv[1], file)), { recursive: true });
  fs.writeFileSync(path.join(process.argv[1], file), text);
}
' "$CLONE" "$OVERRIDES"
git -C "$CLONE" add .
git -C "$CLONE" commit -aqm 'Make the purr louder'
HEAD_OID="$(git -C "$CLONE" rev-parse HEAD)"
git -C "$CLONE" push -q origin "$BASE_OID:refs/heads/main"
git -C "$CLONE" push -q origin "$HEAD_OID:refs/pull/42/head"
# A scenario's `hiddenPr` (a PR one identity cannot see) exists on the remote
# for the identities that can.
HIDDEN_PR="$(bun -e 'console.log(JSON.parse(process.argv[1]).hiddenPr ?? "")' "$OVERRIDES")"
if [ -n "$HIDDEN_PR" ]; then
  git -C "$CLONE" push -q origin "$HEAD_OID:refs/pull/$HIDDEN_PR/head"
fi
# A fixture's `pullRefs` (PR numbers) exist on the remote like #42, so opening
# them from the Browse list can fetch their heads.
for N in $(bun -e 'console.log((JSON.parse(process.argv[1]).pullRefs ?? []).join(" "))' "$OVERRIDES"); do
  git -C "$CLONE" push -q origin "$HEAD_OID:refs/pull/$N/head"
done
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
' "$CLONE" "$OVERRIDES" "$SMOKE/state/${REPO_OWNER}__${REPO_SHORT}__42.json"

bun -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const token = "smoke_token_octocat";
const fp = crypto.createHash("sha256").update(token).digest("hex");
fs.writeFileSync(process.argv[1], JSON.stringify({
  [fp]: { host: "github.com", userId: "U_octocat", login: "octocat" },
}, null, 2) + "\n");
' "$SMOKE/state/fingerprints.json"

# Multi-identity scenarios only: a fixture's `identities` (the first is the
# active one; `signedIn: false` is an identity gh holds no token for) become the
# stored identities, their fingerprints and gh's tokens (identities.json, read by
# perf/serve.ts); its `tabActing` is the identity each restored tab remembers.
# A fixture's `appIdentity` ({ userId, login }, beside `identities`) is one more
# stored identity signed in through purr's app (`source: "app"`): its credential
# lives in the keychain perf/serve.ts fakes (app-identity.json), which refuses
# to read it while `$SMOKE/keychain-refused` exists (`keychain: "refuse"` here,
# or a `fakeState` step `{ keychain: "refuse" | "allow" }` mid-scenario).
# Without them nothing here runs, and single-identity scenarios are unchanged.
bun -e '
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const [smoke, clone, raw, repoOwner, repoShort] = process.argv.slice(1);
const overrides = JSON.parse(raw || "{}");
const identities = overrides.identities;
if (!Array.isArray(identities) || identities.length === 0) process.exit(0);
const tokenOf = (identity) => (identity.signedIn === false ? null : `smoke_token_${identity.login}`);
const app = overrides.appIdentity ?? null;
const state = path.join(smoke, "state");
const fingerprints = {};
const known = (token, identity) => {
  const fp = crypto.createHash("sha256").update(token).digest("hex");
  fingerprints[fp] = { host: "github.com", userId: identity.userId, login: identity.login };
};
for (const identity of identities) {
  const token = tokenOf(identity);
  if (token === null) continue;
  known(token, identity);
}
if (app) known(`smoke_app_token_${app.login}`, app);
fs.writeFileSync(path.join(state, "fingerprints.json"), JSON.stringify(fingerprints, null, 2) + "\n");
fs.writeFileSync(path.join(state, "settings.json"), JSON.stringify({
  mode: { source: "gh" },
  activeUserId: identities[0].userId,
  identities: [
    ...identities.map((identity) => ({
      userId: identity.userId,
      login: identity.login,
      ghAccount: identity.login,
      source: "gh",
      confirmed: true,
      addedAt: "2026-09-01T00:00:00.000Z",
    })),
    ...(app
      ? [{ userId: app.userId, login: app.login, source: "app", confirmed: true, addedAt: "2026-09-01T00:00:00.000Z" }]
      : []),
  ],
}, null, 2) + "\n");
fs.writeFileSync(path.join(smoke, "identities.json"), JSON.stringify(
  identities.map((identity) => ({ login: identity.login, token: tokenOf(identity) })),
));
if (app) {
  fs.writeFileSync(path.join(smoke, "app-identity.json"), JSON.stringify({ userId: app.userId, login: app.login }));
  // Beside identities.json, never under state/ (the server state dir, PURR_STATE_DIR).
  if (overrides.keychain === "refuse") fs.writeFileSync(path.join(smoke, "keychain-refused"), "");
}
// `rememberedChoices`: identity choices remembered per repo or owner
// (identity-choices.json: { repos: { "owner/repo": userId }, owners: { owner: userId } }).
if (overrides.rememberedChoices) {
  fs.writeFileSync(path.join(state, "identity-choices.json"), JSON.stringify({
    version: 1,
    repos: overrides.rememberedChoices.repos ?? {},
    owners: overrides.rememberedChoices.owners ?? {},
  }, null, 2) + "\n");
}
// `reach`: per userId, the SAML orgs a stored identity has not authorised
// (`[{ id?, login }]`; `login: null` is one GitHub would not name), as a reach
// refresh records them (identity-reach.json). Refreshed now, so a live
// identity is not refreshed again at launch; no credentialAt, as the stored
// identities here have none.
if (overrides.reach) {
  const now = new Date().toISOString();
  const identitiesReach = {};
  for (const [userId, needsAuthorising] of Object.entries(overrides.reach)) {
    identitiesReach[userId] = {
      refreshedAt: now,
      credentialAt: null,
      complete: { orgs: false, repos: false, teams: false },
      orgs: [],
      repos: [],
      privateRepos: [],
      teams: [],
      needsAuthorising,
      notVisibleRepos: {},
      checkedOwners: {},
      involvement: {},
    };
  }
  fs.writeFileSync(path.join(state, "identity-reach.json"), JSON.stringify({
    version: 1,
    identities: identitiesReach,
  }, null, 2) + "\n");
}
// `dismissedHints`: discovery hints already dismissed (the chip hint, for the
// scenarios whose sheets show the chip without it).
// `browseIdentities` (user ids) is the Browse identity filter persisted from an
// earlier run; `tabGroups` the custom tab groups of the session.
if (overrides.tabActing || overrides.dismissedHints || overrides.browseIdentities) {
  fs.mkdirSync(path.join(state, "ui"), { recursive: true });
  fs.writeFileSync(path.join(state, "ui", "ui-state.json"), JSON.stringify({
    version: 1,
    global: {
      ...(overrides.dismissedHints ? { dismissedHints: overrides.dismissedHints } : {}),
      ...(overrides.browseIdentities ? { browseIdentities: overrides.browseIdentities } : {}),
    },
    prs: {},
    sessions: overrides.tabActing
      ? {
          [clone]: {
            // No active tab: the server pre-opens #42, and the restored tab (and
            // the identity it remembers) is what that open lands on. A
            // fixture `restoredTabs` (PR numbers) restores more tabs beside it.
            tabs: (overrides.restoredTabs ?? [42]).map((number) => ({ owner: repoOwner, repo: repoShort, number })),
            tabActing: overrides.tabActing,
            ...(overrides.tabGroups ? { tabGroups: overrides.tabGroups } : {}),
          },
        }
      : {},
    touched: {},
    sessionTouched: overrides.tabActing ? { [clone]: 1 } : {},
  }));
}
' "$SMOKE" "$CLONE" "$OVERRIDES" "$REPO_OWNER" "$REPO_SHORT"

# A fixture's `local` ({ name, viewer, display: { owner, repo } }) registers the test double's
# local change beside the PR (perf/serve.ts reads local.json); its tab opens at
# `#pr=testlocal:local:<name>%231`.
bun -e '
const fs = require("node:fs");
const local = JSON.parse(process.argv[2]).local;
if (local) fs.writeFileSync(process.argv[1], JSON.stringify(local));
' "$SMOKE/local.json" "$OVERRIDES"

echo "smoke dir: $SMOKE"
echo "head oid:  $HEAD_OID"
cd "$CLONE"
INITIAL=()
if [ "$REPO_NAME" != "octo/smoke" ]; then INITIAL=(--initial "$REPO_NAME#42"); fi
PURR_STATE_DIR="$SMOKE/state" \
PURR_CACHE_DIR="$SMOKE/cache" \
GH_REPO="$REPO_NAME" \
  exec bun --use-system-ca "$ROOT/perf/serve.ts" --dir "$SMOKE" --port "$PORT" "${INITIAL[@]}"
