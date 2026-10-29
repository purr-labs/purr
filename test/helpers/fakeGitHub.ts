import type { TestContext } from "node:test";
import {
  createFakeGitHubEngine,
  type FakeGh,
  type FakeGitHubEngine,
  type FakeGhOptions,
} from "./fakeGitHubEngine.ts";
import { createGitHub, type GitHub } from "../../src/github.ts";
import { createDisposerScope } from "../../src/cache.ts";
import { createConnectivity, type Connectivity } from "../../src/connectivity.ts";
import type { GitHubTransport } from "../../src/githubTransport.ts";
import type { Account, Lease, Viewer } from "../../src/account/account.ts";
import type { SecretStore } from "../../src/account/secrets.ts";
import type { SettingsStore } from "../../src/account/settings.ts";

export type FakeGitHubOptions = FakeGhOptions & {
  connectivity?: Connectivity;
  login?: string;
  host?: string;
  secrets?: SecretStore;
  settings?: SettingsStore;
  fetchViewer?: (lease: Lease) => Promise<Viewer>;
  clientId?: string;
  fetch?: typeof fetch;
};

export interface FakeGitHub extends FakeGh {
  github: GitHub;
  connectivity: Connectivity;
  engine: FakeGitHubEngine;
  account: Account & {
    switchTo(token: string, viewer: Viewer): void;
    advance(ms: number): void;
  };
  scope: import("../../src/cache.ts").DisposerScope;
  http: GitHubTransport;
  httpTransport: (opts: {
    account: Account;
    isCurrent?: (lease: Lease) => boolean;
  }) => GitHubTransport;
  fakeAccount: (opts?: {
    login?: string;
    userId?: string;
    host?: string;
    token?: string;
    ttlMs?: number;
    secrets?: SecretStore;
    settings?: SettingsStore;
    fetchViewer?: (lease: Lease) => Promise<Viewer>;
    clientId?: string;
    fetch?: typeof fetch;
  }) => Account & {
    switchTo(token: string, viewer: Viewer): void;
    advance(ms: number): void;
  };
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
    secrets: options.secrets,
    settings: options.settings,
    fetchViewer: options.fetchViewer,
    clientId: options.clientId,
    fetch: options.fetch,
  });
  const http = engine.httpTransport({ account });
  const scope = createDisposerScope();
  const github = createGitHub({ http, account, connectivity, scope });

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
    requests: engine.requests,
    httpTransport: engine.httpTransport,
    fakeAccount: engine.fakeAccount,
  };
};
