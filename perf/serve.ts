#!/usr/bin/env -S bun --use-system-ca
import { parseArgs } from "node:util";
import fs from "node:fs";
import path from "node:path";

import { createFakeFetch } from "../.smoke/fakeGitHubFetch.ts";
import { serializeCredential } from "../src/account/account.ts";
import { fileFingerprintStore } from "../src/account/fingerprints.ts";
import { SecretStoreError, type SecretStore } from "../src/account/secrets.ts";
import { createGitHubContext } from "../src/github.ts";
import { createShutdown, launchWeb } from "../src/launch.ts";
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

await context.account.ready;

let initial: { owner: string; repo: string; number: number } | null = {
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

// Not signed in at startup (a smoke fixture whose identity gh holds no token for): the PR is the
// pending launch intent, resolved once signed in, as the CLI launches (`launchIntent`); a
// signed-in start (every perf:check run) pre-opens it as before.
const signedIn = context.account.state().kind === "signed-in";

const { server, stopBackground } = await launchWeb({
  initial: signedIn ? initial : null,
  ...(signedIn || initial === null
    ? {}
    : { launchTarget: `${initial.owner}/${initial.repo}#${initial.number}` }),
  port,
  open: false,
  github: context.github,
  connectivity: context.connectivity,
  account: context.account,
  ...(smokeIdentities ? { identities: context.identities } : {}),
  ...(providers ? { providers } : {}),
});

const shutdown = createShutdown(server, stopBackground);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, shutdown);
}
