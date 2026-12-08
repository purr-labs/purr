// A purr server in its own process, wired the way `createGitHubContext` wires a
// real install: settings, fingerprints and credentials (a file keychain) on disk
// under PURR_STATE_DIR, the session cache and clones under PURR_CACHE_DIR, and the
// UI state shared by every instance. Started by the production launcher. Only GitHub is fake: `fakeGitHubEngine`
// answers every request, and `gh` is a table of tokens.
//
// Used two ways: by `test/upgradeJourney.test.ts` (this checkout), and by
// `scripts/recordInstallFixture.ts`, which copies this file into a `git worktree`
// of a pinned older commit and runs it there to record what that build wrote.
// So it may only use what every pinned commit has: `identityContexts.ts` is
// loaded when present, `createAccount` ignores options an older build does not
// know, and the account's stores come from production's own selection
// (`accountStores`) where the build has it, so the journey reads an install where
// this build's `purr` would, and from a copy of the older wiring otherwise.
//
// Configured by PURR_CHILD_CONFIG (see `ChildConfig`). Prints `PORT=<n>` once
// listening. Driven over stdin, one JSON command per line, each answered by
// `ACK <id> <json>` on stdout:
//   {id, op: "respondAlways" | "respondWhen", match, payload, as?}  a fake GitHub rule
//   {id, op: "respondByVariable", match, variable, byValue, as?}     a rule answering per GraphQL variable
//   {id, op: "gh", accounts, active}                                 gh's tokens change
//   {id, op: "viewer", token, viewer}                                GitHub learns a token
//   {id, op: "requests"}                                             every request so far
//   {id, op: "exit"}                                                 closes and exits

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

import type { Account, AccountServe, Lease, Viewer } from "../../src/account/account.ts";
import { createAccount } from "../../src/account/account.ts";
import { fileFingerprintStore } from "../../src/account/fingerprints.ts";
import { createSecretStore } from "../../src/account/secrets.ts";
import { fileSettingsStore } from "../../src/account/settings.ts";
import { createDisposerScope, type DisposerScope } from "../../src/cache.ts";
import { createConnectivity } from "../../src/connectivity.ts";
import { type AccountStores, createGitHub, type GitHub } from "../../src/github.ts";
import { storageRoot, userStateDir } from "../../src/hostStorage.ts";
import type { IdentityContexts } from "../../src/identityContexts.ts";
import { launchWeb } from "../../src/launch.ts";
import { createFakeGitHubEngine, type FakeAnswer } from "./fakeGitHubEngine.ts";

export interface ChildConfig {
  host: string;
  /** "desktop": the desktop app's instance (fixed instance key); otherwise PURR_INSTANCE_KEY. */
  shell?: "desktop";
  /** gh's accounts on this host, by login, and the active one. */
  gh: { accounts: Record<string, string>; active: string | null };
  /** Who each token belongs to, as GitHub's viewer check answers. */
  viewers: Record<string, Viewer>;
  /**
   * A local provider's change beside GitHub's PRs, registered through the test double
   * (`localProvider.ts`): change 1 of `name`, shown as `display`, `viewer` acting. This
   * checkout only; a recording of an older build never sets it.
   */
  local?: { name: string; viewer: string; display: { owner: string; repo: string } };
}

export type ChildCommand =
  | { op: "respondAlways" | "respondWhen"; match: string; payload: FakeAnswer; as?: string }
  | {
      op: "respondByVariable";
      match: string;
      variable: string;
      byValue: Record<string, FakeAnswer>;
      as?: string;
    }
  | { op: "gh"; accounts: Record<string, string>; active: string | null }
  | { op: "viewer"; token: string; viewer: Viewer }
  | { op: "requests" }
  | { op: "exit" };

/** One recorded request, as `requests` reports it. */
export interface ChildRequest {
  method: string;
  endpoint: string;
  path: string;
  login: string | null;
  body: unknown;
}

const raw = process.env.PURR_CHILD_CONFIG;
if (raw === undefined) throw new Error("PURR_CHILD_CONFIG is not set");
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by the parent from `ChildConfig`
const config = JSON.parse(raw) as ChildConfig;

const ghTokens = new Map(Object.entries(config.gh.accounts));
let ghActive = config.gh.active;
const viewers = new Map(Object.entries(config.viewers));

const engine = createFakeGitHubEngine();
const connectivity = createConnectivity();
const host = config.host;

/** The stores an older build wired by hand, before `accountStores` named them. */
const pinnedBuildStores = (): AccountStores => {
  const stateRoot = storageRoot("state", host);
  const fingerprintsPath = join(stateRoot, "fingerprints.json");
  return {
    fingerprints: fileFingerprintStore(fingerprintsPath),
    settings: fileSettingsStore(join(stateRoot, "settings.json")),
    secrets: createSecretStore({
      secrets: null,
      fallbackPath: join(stateRoot, "credentials.json"),
      keychainLockPath: join(userStateDir(), "credentials.lock"),
      isServiceUnavailable: () => true,
    }),
    hasPriorState: () => existsSync(fingerprintsPath),
  };
};

// Credentials go to the credentials file, never the OS keychain (`keychain: null`).
const githubModule: Partial<typeof import("../../src/github.ts")> =
  await import("../../src/github.ts");
const { fingerprints, settings, secrets, hasPriorState } = githubModule.accountStores
  ? githubModule.accountStores(host, { keychain: null })
  : pinnedBuildStores();

const tokenOf = (lease: Lease): string | null =>
  lease.profile.rest === null ? null : lease.authorize(lease.profile.rest);

const buildIdentity = (
  serve: AccountServe,
  scope: DisposerScope,
): { account: Account; github: GitHub; scope: DisposerScope } => {
  const account = createAccount({
    host,
    readGhToken: async (_host: string, ghAccount?: string | null) => {
      const name = ghAccount ?? ghActive;
      return name === null ? null : (ghTokens.get(name) ?? null);
    },
    listGhAccounts: async () => ({
      accounts: [...ghTokens.keys()].map((name) => ({ name, active: name === ghActive })),
      supported: true,
      installed: true,
    }),
    fetchViewer: async (lease) => {
      const token = tokenOf(lease);
      const viewer = token === null ? undefined : viewers.get(token);
      if (!viewer) throw Object.assign(new Error("Bad credentials"), { status: 401 });
      return viewer;
    },
    fingerprints,
    settings,
    secrets,
    hasPriorState,
    now: Date.now,
    serve,
  });
  const github = createGitHub({
    http: engine.httpTransport({ account }),
    account,
    connectivity,
    scope,
  });
  return { account, github, scope };
};

const rootScope = createDisposerScope();
const root = buildIdentity("active", rootScope);

// A build with identities: one context per identity. An older build has neither the module
// nor the option, and serves its one account.
const contexts: typeof import("../../src/identityContexts.ts") | null =
  await import("../../src/identityContexts.ts").catch(() => null);
const identities: IdentityContexts | undefined = contexts?.createIdentityContexts({
  default: root,
  pinned: (userId) => buildIdentity({ userId }, createDisposerScope()),
});

/**
 * The local providers `config.local` names: the test double over a repository in its own
 * namespace (`main`, and `feature` one commit ahead), built on the first launch and kept for
 * the next. Imported only when asked for, so an older build never loads them.
 */
const localProviders = async (local: NonNullable<ChildConfig["local"]>) => {
  const { createLocalProvider, localRegistration, TEST_PROVIDER } =
    await import("./localProvider.ts");
  const { localOriginDir } = await import("../../src/providers/local/namespace.ts");
  const { builderGit } = await import("./fixtureGit.ts");
  const dir = localOriginDir(TEST_PROVIDER, local.name);
  if (!existsSync(join(dir, ".git"))) {
    builderGit("init", "-q", "-b", "main", dir);
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    builderGit("-C", dir, "add", "a.ts");
    builderGit("-C", dir, "commit", "-q", "-m", "base");
    builderGit("-C", dir, "checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
    builderGit("-C", dir, "commit", "-q", "-am", "change a");
  }
  const provider = createLocalProvider({
    repo: dir,
    name: local.name,
    viewer: local.viewer,
    now: () => "2026-12-01T00:00:00Z",
  });
  const seed = {
    number: 1,
    title: "Local change",
    body: "",
    author: local.viewer,
    baseBranch: "main",
    headBranch: "feature",
  };
  return new Map([
    [
      TEST_PROVIDER,
      localRegistration(provider, { [local.name]: [seed] }, { display: local.display }),
    ],
  ]);
};

// The production launcher: the storage janitor (and with it the session cache), the
// deepener and the highlight service, as `purr` and the desktop app start them.
const { server, stopBackground } = await launchWeb({
  initial: null,
  port: 0,
  open: false,
  github: root.github,
  connectivity,
  account: root.account,
  ...(identities ? { identities } : {}),
  ...(config.shell ? { shell: config.shell } : {}),
  ...(config.local ? { providers: await localProviders(config.local) } : {}),
});
const address = server.address();
if (address === null || typeof address === "string") throw new Error("no port");
process.stdout.write(`PORT=${address.port}\n`);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** A GraphQL request's `variables[name]`, or null. */
const variableOf = (body: unknown, name: string): unknown =>
  isRecord(body) && isRecord(body.variables) ? (body.variables[name] ?? null) : null;

const answer = (id: unknown, value: unknown = null): void => {
  process.stdout.write(`ACK ${String(id)} ${JSON.stringify(value)}\n`);
};

const run = async (command: ChildCommand): Promise<unknown> => {
  switch (command.op) {
    case "respondAlways":
    case "respondWhen": {
      const opts = command.as === undefined ? undefined : { as: command.as };
      engine[command.op](command.match, command.payload, opts);
      return null;
    }
    case "respondByVariable": {
      // A build with identities: an answer computed per request (a variable of its query).
      const { byValue, variable } = command;
      const opts = command.as === undefined ? undefined : { as: command.as };
      engine.respondAlways(
        command.match,
        (request) =>
          byValue[String(variableOf(request.body, variable))] ?? { status: 404, body: "{}" },
        opts,
      );
      return null;
    }
    case "gh":
      ghTokens.clear();
      for (const [login, token] of Object.entries(command.accounts)) ghTokens.set(login, token);
      ghActive = command.active;
      return null;
    case "viewer":
      viewers.set(command.token, command.viewer);
      return null;
    case "requests":
      return engine.requests().map((r): ChildRequest => ({
        method: r.method,
        endpoint: r.endpoint,
        path: r.path,
        login: r.login ?? null,
        body: r.body ?? null,
      }));
    case "exit":
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      stopBackground();
      rootScope.dispose();
      engine.dispose();
      return null;
    default: {
      const unknown: never = command;
      throw new Error(`unknown command ${JSON.stringify(unknown)}`);
    }
  }
};

// One command at a time, in order: a rule registered before a request is in place for it.
let chain = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (line) => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by the parent from `ChildCommand`
  const { id, ...command } = JSON.parse(line) as ChildCommand & { id: number };
  chain = chain.then(async () => {
    try {
      answer(id, await run(command));
    } catch (error) {
      process.stdout.write(
        `ERR ${String(id)} ${JSON.stringify(error instanceof Error ? error.message : String(error))}\n`,
      );
    }
    if (command.op === "exit") process.exit(0);
  });
});
