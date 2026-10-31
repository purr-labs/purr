#!/usr/bin/env -S bun --use-system-ca
import { parseArgs } from "node:util";
import fs from "node:fs";
import path from "node:path";

import { createFakeFetch } from "../.smoke/fakeGitHubFetch.ts";
import { fileFingerprintStore } from "../src/account/fingerprints.ts";
import { createGitHubContext } from "../src/github.ts";
import { createShutdown, launchWeb } from "../src/launch.ts";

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

const context = createGitHubContext({
  host: "github.com",
  readGhToken: async () => "smoke_token_octocat",
  fetch: createFakeFetch(resolvedDir),
  ...(fingerprints ? { fingerprints } : {}),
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

const { server, stopBackground } = await launchWeb({
  initial,
  port,
  open: false,
  github: context.github,
  connectivity: context.connectivity,
  account: context.account,
});

const shutdown = createShutdown(server, stopBackground);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, shutdown);
}
