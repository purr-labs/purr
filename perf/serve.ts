#!/usr/bin/env -S bun --use-system-ca
import { parseArgs } from "node:util";
import fs from "node:fs";
import path from "node:path";

import { createFakeFetch } from "../.smoke/fakeGitHubFetch.ts";
import { serializeCredential } from "../src/account/account.ts";
import { fileFingerprintStore } from "../src/account/fingerprints.ts";
import { SecretStoreError, type SecretStore } from "../src/account/secrets.ts";
import { createGitHubContext } from "../src/github.ts";
import { formatLaunchLine } from "../src/cliLines.ts";
import { slotOf } from "../src/hostSource.ts";
import { createShutdown, launchWeb } from "../src/launch.ts";
import { createSavedConversations } from "../src/ai/saved.ts";
import { pageSecretOf } from "../src/server.ts";
import type { LocalProviders } from "../src/providers/dispatch.ts";

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    dir: { type: "string" },
    port: { type: "string" },
    initial: { type: "string" },
  },
  strict: false,
});

const dir = values.dir;
if (!dir) {
  console.error("perf/serve: --dir is required");
  process.exit(1);
}

const resolvedDir = path.resolve(dir);
const port = Number(values.port || 0);

const stateDir = path.join(resolvedDir, "state");
const cacheDir = path.join(resolvedDir, "cache");
const cloneDir = path.join(resolvedDir, "clone");

process.env.PURR_STATE_DIR = stateDir;
process.env.PURR_CACHE_DIR = cacheDir;
process.env.HOME = resolvedDir;
process.env.GH_REPO = process.env.GH_REPO ?? "octo/smoke";
// A benchmark server never reports usage, and the first-run usage dialog
// would sit over the diff the scenarios drive.
process.env.PURR_USAGE_ENDPOINT = "";

if (fs.existsSync(cloneDir)) {
  process.chdir(cloneDir);
}

const fingerprintsFile = path.join(stateDir, "fingerprints.json");
const fingerprints = fs.existsSync(fingerprintsFile)
  ? fileFingerprintStore(fingerprintsFile)
  : undefined;

// Multi-identity smoke scenarios only (`.smoke/run.sh` writes the file when a
// fixture names `identities`): gh holds one token per stored identity, and a
// null token is an identity gh has no credential for (signed out). Without
// the file the server is built exactly as before: one identity, octocat.
const identitiesFile = path.join(resolvedDir, "identities.json");
const smokeIdentities: { login: string; token: string | null }[] | null = fs.existsSync(
  identitiesFile,
)
  ? JSON.parse(fs.readFileSync(identitiesFile, "utf8"))
  : null;

// Smoke scenarios with an `appIdentity` only (`.smoke/run.sh` writes the
// file): a stored identity signed in through purr's app, whose credential lives
// in this in-memory keychain with an expiry far past any run (no refresh).
// While `keychain-refused` exists beside it the keychain refuses to read that
// credential, as a locked or denied system keychain does. Each read is logged
// to `keychain-reads.log` beside it (one key per line), so a scenario can show
// which credentials were read. Without the file no keychain is passed, and the
// server is built exactly as before.
const appIdentityFile = path.join(resolvedDir, "app-identity.json");
const appIdentity: { userId: string; login: string } | null = fs.existsSync(appIdentityFile)
  ? JSON.parse(fs.readFileSync(appIdentityFile, "utf8"))
  : null;

const smokeKeychain = (app: { userId: string; login: string }): SecretStore => {
  const refusedFlag = path.join(resolvedDir, "keychain-refused");
  const readsLog = path.join(resolvedDir, "keychain-reads.log");
  const appKey = `github.com:${app.userId}`;
  const data = new Map<string, string>([
    [
      appKey,
      serializeCredential({
        accessToken: `smoke_app_token_${app.login}`,
        expiresAt: Date.UTC(2100, 0, 1),
      }),
    ],
  ]);
  let queue: Promise<void> = Promise.resolve();
  return {
    kind: "keychain",
    async get(name) {
      fs.appendFileSync(readsLog, `${name}\n`);
      if (name === appKey && fs.existsSync(refusedFlag)) {
        throw new SecretStoreError("The smoke keychain refused (keychain-refused)");
      }
      return data.get(name) ?? null;
    },
    async set(name, value) {
      data.set(name, value);
    },
    async delete(name) {
      data.delete(name);
    },
    exclusive(fn) {
      const next = queue.then(fn, fn);
      queue = next.then(
        () => {},
        () => {},
      );
      return next;
    },
    allowAgain() {},
  };
};

// Smoke scenarios with a `local` fixture only (`.smoke/run.sh` writes the file): the test double's
// local change beside GitHub's PRs (`test/helpers/localProvider.ts`), so a scenario can open a
// local-provider tab. Without the file no provider is registered, and the server is built exactly
// as before.
const localFile = path.join(resolvedDir, "local.json");
const providers: LocalProviders | undefined = fs.existsSync(localFile)
  ? (await import("../test/helpers/localProvider.ts")).sandboxProviders(
      JSON.parse(fs.readFileSync(localFile, "utf8")),
    )
  : undefined;

const context = createGitHubContext({
  host: "github.com",
  readGhToken: smokeIdentities
    ? async (_host, ghAccount) =>
        smokeIdentities.find(
          (identity) => identity.login === (ghAccount ?? smokeIdentities[0]?.login),
        )?.token ?? null
    : async () => "smoke_token_octocat",
  ...(smokeIdentities
    ? {
        listGhAccounts: async () => ({
          accounts: smokeIdentities
            .filter((identity) => identity.token !== null)
            .map((identity, index) => ({ name: identity.login, active: index === 0 })),
          supported: true,
          installed: true,
        }),
      }
    : {}),
  fetch: createFakeFetch(resolvedDir),
  ...(fingerprints ? { fingerprints } : {}),
  ...(appIdentity ? { secrets: smokeKeychain(appIdentity) } : {}),
});

// The benchmark only (`bootFixture` writes the file): a walkthrough somebody asked for before, saved
// as purr saves one. No model is set up, and none is asked.
const walkthroughFile = path.join(resolvedDir, "walkthrough.json");
if (fs.existsSync(walkthroughFile)) {
  const { owner, conversation } = JSON.parse(fs.readFileSync(walkthroughFile, "utf8"));
  createSavedConversations({
    exclusively: async (_change, use) => {
      await use();
      return true;
    },
    setDown: () => true,
  }).write(owner, conversation);
}

let initial = {
  owner: "octo",
  repo: "smoke",
  number: 42,
};
if (values.initial) {
  const m = values.initial.match(/^(?:([^/]+)\/([^#]+)#)?(\d+)$/);
  if (m && m[3]) {
    initial = {
      owner: m[1] ?? "octo",
      repo: m[2] ?? "smoke",
      number: Number(m[3]),
    };
  }
}

const { server, address, opened, stopBackground } = await launchWeb({
  servers: [
    slotOf({
      github: context.github,
      connectivity: context.connectivity,
      account: context.account,
      ...(smokeIdentities ? { identities: context.identities } : {}),
    }),
  ],
  // As the CLI launches: opened now when signed in (every perf:check run), else kept until then (a
  // smoke fixture whose identity gh holds no token for).
  asked: { target: `${initial.owner}/${initial.repo}#${initial.number}` },
  port,
  ...(providers ? { providers } : {}),
});

// What a page needs to be one that purr opened: only such a page sees the walkthrough.
fs.writeFileSync(path.join(resolvedDir, "page-secret"), pageSecretOf(server), { mode: 0o600 });

const shutdown = createShutdown(server, stopBackground);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, shutdown);
}

const outcome = await opened;
console.log(formatLaunchLine(outcome));
// Read by `bootFixture` (perf/fixture.mjs): the fixture's PR is open.
console.log(`  ${address}`);
