import type { TestContext } from "node:test";
import {
  createFakeGitHubEngine,
  type FakeGh,
  type FakeGitHubEngine,
  type FakeGhOptions,
  type FakeAccount,
  type FakeAccountOptions,
  type FakeRecordedRequest,
} from "./fakeGitHubEngine.ts";
import { createGitHub, type GitHub } from "../../src/github.ts";
import { createDisposerScope } from "../../src/cache.ts";
import { createConnectivity, type Connectivity } from "../../src/connectivity.ts";
import type { GitHubTransport } from "../../src/githubTransport.ts";
import type { Account, Lease, Viewer } from "../../src/account/account.ts";
import type { SecretStore } from "../../src/account/secrets.ts";
import type { SettingsStore } from "../../src/account/settings.ts";
import { createIdentityContexts, type IdentityContexts } from "../../src/identityContexts.ts";

export type FakeGitHubOptions = FakeGhOptions & {
  connectivity?: Connectivity;
  login?: string;
  host?: string;
  /** The account's token; `token_<login>` by default. */
  token?: string;
  secrets?: SecretStore;
  settings?: SettingsStore;
  fetchViewer?: (lease: Lease) => Promise<Viewer>;
  clientId?: string;
  fetch?: typeof fetch;
  legacyAuto?: boolean;
  fingerprintKnown?: boolean;
  ghListingSupported?: boolean;
  ghInstalled?: boolean;
  /** Extra stored identities (see `FakeAccountOptions.others`), servable through `identities`. */
  others?: FakeAccountOptions["others"];
};

export interface FakeGitHub extends FakeGh {
  github: GitHub;
  connectivity: Connectivity;
  engine: FakeGitHubEngine;
  account: FakeAccount;
  scope: import("../../src/cache.ts").DisposerScope;
  http: GitHubTransport;
  httpTransport: (opts: {
    account: Account;
    isCurrent?: (lease: Lease) => boolean;
  }) => GitHubTransport;
  fakeAccount: (opts?: FakeAccountOptions) => FakeAccount;
  /** The default context over `account`/`github`; pinned ones built as production builds them. */
  identities: IdentityContexts;
  /** Every request sent as `login`. */
  requestsAs: (login: string) => FakeRecordedRequest[];
}

/**
 * Builds an in-process fake GitHub client with an engine, transport, and connectivity.
 * No child process, no unix socket, no PATH, no disk.
 */
export const fakeGitHub = (t?: TestContext, options: FakeGitHubOptions = {}): FakeGitHub => {
  const engine = createFakeGitHubEngine(options);
  const connectivity = options.connectivity ?? createConnectivity();
  const account = engine.fakeAccount({
    ...(options.login ? { login: options.login } : {}),
    ...(options.host ? { host: options.host } : {}),
    ...(options.token ? { token: options.token } : {}),
    secrets: options.secrets,
    settings: options.settings,
    fetchViewer: options.fetchViewer,
    clientId: options.clientId,
    fetch: options.fetch,
    legacyAuto: options.legacyAuto,
    fingerprintKnown: options.fingerprintKnown,
    ghListingSupported: options.ghListingSupported,
    ghInstalled: options.ghInstalled,
    others: options.others,
  });
  const http = engine.httpTransport({ account });
  const scope = createDisposerScope();
  const github = createGitHub({ http, account, connectivity, scope });
  const identities = createIdentityContexts({
    default: { account, github, scope },
    pinned: (userId) => {
      const pinnedAccount = account.pinned(userId);
      const pinnedScope = createDisposerScope();
      return {
        account: pinnedAccount,
        github: createGitHub({
          http: engine.httpTransport({ account: pinnedAccount }),
          account: pinnedAccount,
          connectivity,
          scope: pinnedScope,
        }),
        scope: pinnedScope,
      };
    },
  });

  t?.after(() => {
    scope.dispose();
    engine.dispose();
  });

  return {
    github,
    connectivity,
    engine,
    account,
    scope,
    http,
    respond: engine.respond,
    respondWhen: engine.respondWhen,
    respondAlways: engine.respondAlways,
    respondWhenGated: engine.respondWhenGated,
    idle: engine.idle,
    reset: engine.reset,
    rejectToken: engine.rejectToken,
    limitGraphqlAfter: engine.limitGraphqlAfter,
    requests: engine.requests,
    httpTransport: engine.httpTransport,
    fakeAccount: engine.fakeAccount,
    identities,
    requestsAs: (login) => engine.requests().filter((r) => r.login === login),
  };
};

/**
 * A client over `account` on `gh`'s engine, connectivity and scope: for a test that brings
 * its own account. A client only serves its own account's leases.
 */
export const githubFor = (gh: FakeGitHub, account: Account): GitHub =>
  createGitHub({
    http: gh.engine.httpTransport({ account }),
    account,
    connectivity: gh.connectivity,
    scope: gh.scope,
  });
