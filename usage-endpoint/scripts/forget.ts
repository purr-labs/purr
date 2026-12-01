#!/usr/bin/env bun
// Erasure requests: `PRIVACY.md` promises people can have their data
// deleted, and this is the thing that honours it.
//
//   bun usage-endpoint/scripts/forget.ts --install-id <uuid>
//   bun usage-endpoint/scripts/forget.ts --handle <github-username>
//
// Needs CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_D1_DATABASE_ID and
// CLOUDFLARE_API_TOKEN (a token with D1 edit rights).
//
// It runs the same `forget` the contract suite tests, over the D1 HTTP API,
// so the rules in spec §4.6 -- drop the handle's rows, and the install only when
// no other handle remains -- cannot drift from an
// operator script written by hand under time pressure.
import { parseArgs } from "node:util";

import { isGitHubLogin } from "@purr/usage-wire";
import { sqlStore } from "../src/stores/sql.ts";
import { httpD1 } from "../src/stores/httpD1.ts";

const { values } = parseArgs({
  options: {
    "install-id": { type: "string" },
    handle: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

const USAGE = `usage: forget.ts (--install-id <uuid> | --handle <github-username>)

Deletes one person's usage records. Prints the number of rows removed.

  --install-id   erase an install entirely (the id from \`purr telemetry\`)
  --handle       erase a github.com username's history, and any install left
                 with no other username on it. Matches github.com usernames
                 only; an Enterprise Managed User's name is never stored, so
                 erase that install by --install-id

Environment: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_D1_DATABASE_ID,
CLOUDFLARE_API_TOKEN`;

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const installId = values["install-id"];
const { handle } = values;
if ((installId === undefined) === (handle === undefined)) {
  console.error(`${USAGE}\n\nerror: pass exactly one of --install-id or --handle`);
  process.exit(1);
}

if (handle !== undefined && !isGitHubLogin(handle.trim().toLowerCase())) {
  console.error(
    `error: ${JSON.stringify(handle)} is not a github.com username (letters, digits and single hyphens, no @, no underscore)`,
  );
  process.exit(1);
}

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    console.error(`error: ${name} is not set`);
    process.exit(1);
  }
  return value;
};

const store = sqlStore(
  httpD1({
    accountId: env("CLOUDFLARE_ACCOUNT_ID"),
    databaseId: env("CLOUDFLARE_D1_DATABASE_ID"),
    apiToken: env("CLOUDFLARE_API_TOKEN"),
  }),
);

const key = installId === undefined ? { handle: handle ?? "" } : { installId };
const removed = await store.forget(key);
console.log(`removed ${removed} row(s) for ${JSON.stringify(key)}`);
if (removed === 0) {
  console.log("nothing matched — already erased, or never recorded");
}
