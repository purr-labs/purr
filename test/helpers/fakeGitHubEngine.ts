/**
 * In-memory GitHub test engine providing HTTP and CLI simulation.
 *
 * Note on GraphQL matching: `respondWhen` matches GraphQL query bodies directly
 * (via body substring or operation name such as `PurrPullRequest`,
 * `PurrPullRequestStatus`, or mutations) because PR operations now dispatch
 * directly over HTTP GraphQL rather than CLI `gh pr view` invocations.
 */

import {
  type Account,
  type AccountServe,
  createAccount,
  type Lease,
  type Principal,
  type Viewer,
} from "../../src/account/account.ts";
import { fingerprint, type FingerprintStore } from "../../src/account/fingerprints.ts";
import type { SecretStore } from "../../src/account/secrets.ts";
import {
  createInMemorySettingsStore,
  type SettingsStore,
  withoutIdentity,
} from "../../src/account/settings.ts";
import { createInMemorySecretStore } from "./accountFakes.ts";
import { isGitNetworkErrorText } from "../../src/git.ts";
import {
  GitHubAbortError,
  GitHubNetworkError,
  GitHubTimeoutError,
} from "../../src/githubErrors.ts";
import {
  currentMutationAttempt,
  type GitHubRequest,
  type GitHubResponse,
  type GitHubTransport,
  type MutationPhase,
  validateDispatch,
  validatePathAndBuildUrl,
} from "../../src/githubTransport.ts";

const makeImmutableHeaders = (headers: Headers): Headers =>
  new Proxy(headers, {
    get(target, prop, receiver) {
      if (prop === "set" || prop === "append" || prop === "delete") {
        return () => {
          throw new TypeError("Failed to execute: Headers are immutable");
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

const isGraphqlQueryBody = (body: unknown): body is { query: string } => {
  if (typeof body !== "object" || body === null) return false;
  return "query" in body && typeof body.query === "string";
};

const GRAPHQL_OPERATION = /^\s*(query|mutation)\s+([A-Za-z_][A-Za-z0-9_]*)/;
const GRAPHQL_OPERATION_RULE = /^(?:(query|mutation)\s+)?([A-Za-z_][A-Za-z0-9_]*)$/;

export type FakeAnswer =
  | string
  | { status: number; body?: string | object; headers?: Record<string, string> }
  | { reject: "network" | "abort" | "timeout" }
  /** Computed per request: for an answer that depends on who asked (`request.login`). */
  | ((request: FakeRecordedRequest) => FakeAnswer);

export interface FakeRecordedRequest {
  method: string;
  endpoint: string;
  path: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  generation: number;
  /** The issuing account's `key()`. */
  accountKey: string;
  /** Who sent it: the lease's principal login, null while unverified. */
  login: string | null;
  authFingerprint: string;
}

/** `as`: the rule answers only requests sent as this login. */
export interface FakeRuleOptions {
  as?: string;
}

export interface FakeGh {
  /** Every HTTP request so far. */
  requests: () => FakeRecordedRequest[];
  /**
   * Queues stdout payloads, consumed FIFO by calls that don't match any
   * `respondWhen` rule. `"!error"` fails the call with a generic stderr;
   * `"!error:<stderr>"` fails it with that exact stderr (e.g. a network
   * shape for connectivity-classifier tests); `"!partial:<body>"` answers
   * `<body>` on stdout AND exits non-zero with gh's own
   * `gh: <first errors[].message>` line — which is exactly what real gh does
   * for a GraphQL 200 carrying both `data` and per-alias `errors[]` (verified
   * live against a 50-alias document; see `github.pullRequestIdentities`).
   * Fine for one gh call per test; concurrent calls should use `respondWhen`
   * instead, since FIFO order across concurrently-spawned processes is not
   * deterministic.
   */
  respond: (...payloads: FakeAnswer[]) => void;
  /**
   * Answers only calls whose content contains `match`: the GraphQL query text (from
   * `-f query=...` or the `--input -` stdin body) for a GraphQL call, and the joined
   * ARGV for everything else — so a REST call can be named too, which is what makes
   * it possible to exercise a REST write under `defaultDeny` at all.
   *
   * Rules are tried in the order registered and each is consumed at most once —
   * register one per expected concurrent call. With `as`, only requests sent as that login
   * match; others pass it by without consuming it.
   */
  respondWhen: (match: string, payload: FakeAnswer, opts?: FakeRuleOptions) => void;
  /**
   * Like `respondWhen`, but repeats indefinitely without being consumed.
   * Matching calls always receive this payload (latest-registered repeat rule wins),
   * unless overridden by a matching one-time `respondWhen` rule.
   */
  respondAlways: (match: string, payload: FakeAnswer, opts?: FakeRuleOptions) => void;
  /**
   * `respondWhen`, but the matching call holds its answer until `release()`:
   * the process signals `reached()` once it has matched, then waits. Lets a
   * test act while a caller is awaiting that exact call. Teardown releases
   * held calls with payload so a failing test never leaves a child waiting.
   */
  respondWhenGated: (
    match: string,
    payload: FakeAnswer,
    opts?: FakeRuleOptions,
  ) => { reached: () => Promise<void>; release: () => void };
  idle: (timeoutMs?: number) => Promise<void>;
  reset: (options?: FakeGhOptions) => void;
  /**
   * GitHub no longer accepts `token`: every later request sent with it answers 401 Bad
   * credentials, before any rule is tried (it is still recorded).
   */
  rejectToken: (token: string) => void;
  /**
   * GitHub's GraphQL quota runs low: once a GraphQL request whose body contains `trigger` is
   * answered, `allowed` more GraphQL requests are answered, and every later one is refused as
   * rate-limited (before any rule is tried; it is still recorded).
   */
  limitGraphqlAfter: (trigger: string, allowed: number) => void;
}

export interface FakeGhOptions {
  /**
   * Refuses (exit 1 or HTTP 599), for a test that means to exercise READS only:
   *
   *   1. any call no `respondWhen` rule and no queued FIFO payload answers;
   *   2. any GraphQL body containing `mutation` that no `respondWhen` rule
   *      matched — the FIFO queue does NOT satisfy this one;
   *   3. any REST WRITE that no rule matched — `gh api --method POST|PATCH|PUT|
   *      DELETE`, and the implicit-POST form `gh api <endpoint> -f x=y` (gh
   *      switches to POST as soon as a field is supplied, with no `--method` to
   *      grep for).
   */
  defaultDeny?: boolean;
}

export interface FakeGitHubEngine extends FakeGh {
  /**
   * Takes the network away (`true`) or gives it back: while it is gone every request fails as one
   * GitHub never answered, whatever rule would match (it is still recorded).
   */
  unplug: (gone: boolean) => void;
  httpTransport: (opts: {
    account: Account;
    isCurrent?: (lease: Lease) => boolean;
  }) => GitHubTransport;
  fakeAccount: (opts?: FakeAccountOptions) => FakeAccount;
  dispose: () => void;
}

export type FakeGhEngine = FakeGitHubEngine;

export class Gate {
  private reached = false;
  private released = false;
  private readonly reachedWaiters: (() => void)[] = [];
  private readonly releaseWaiters: (() => void)[] = [];

  signalReached(): void {
    this.reached = true;
    for (const waiter of this.reachedWaiters) waiter();
    this.reachedWaiters.length = 0;
  }

  release(): void {
    this.released = true;
    for (const waiter of this.releaseWaiters) waiter();
    this.releaseWaiters.length = 0;
  }

  async waitForReached(deadline: number, matchName: string): Promise<void> {
    if (this.reached) return;
    return new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        if (this.reached) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`no gh call matched gated rule "${matchName}"`));
        }
      }, 5);
      this.reachedWaiters.push(() => {
        clearInterval(timer);
        resolve();
      });
    });
  }

  async waitForRelease(): Promise<void> {
    if (this.released) return;
    return new Promise<void>((resolve) => {
      this.releaseWaiters.push(resolve);
    });
  }
}

export interface FakeAccountOptions {
  login?: string;
  userId?: string;
  host?: string;
  token?: string;
  ttlMs?: number;
  secrets?: SecretStore;
  /** Replaces the default settings (one confirmed gh identity for `login`). */
  settings?: SettingsStore;
  fetchViewer?: (lease: Lease) => Promise<Viewer>;
  clientId?: string;
  fetch?: typeof fetch;
  /** Boot like an install from before identities: settings `"auto"` and prior state on disk. */
  legacyAuto?: boolean;
  /** false: the initial token's fingerprint is not on record yet, so boot verifies it. */
  fingerprintKnown?: boolean;
  /** false: gh is too old to list its accounts (`gh auth status --json` is unknown). */
  ghListingSupported?: boolean;
  /** false: there is no `gh` on PATH at all. */
  ghInstalled?: boolean;
  /**
   * Extra confirmed identities stored after the main one (default token `token_<login>`,
   * source gh). gh holds the gh ones' tokens; app ones are in `secrets` under
   * `<host>:<userId>`. Their fingerprints are known.
   */
  others?: { login: string; userId: string; token?: string; source?: "gh" | "app" }[];
  serve?: AccountServe;
}

export type FakeAccount = Account & {
  /** gh side only: gh account `viewer.login` now holds `token` and becomes gh's active account. */
  switchTo(token: string, viewer: Viewer): void;
  /** gh switches to the account and purr is told to use it (`useGh`): an identity change. */
  switchUser(token: string, viewer: Viewer): Promise<void>;
  /**
   * The one stored identity is replaced by another user: its entry is forgotten, then
   * `switchUser`. Like signing out and in as someone else, open tabs follow in place
   * (with the old entry kept, `switchUser` leaves them on their identity).
   */
  replaceUser(token: string, viewer: Viewer): Promise<void>;
  /** gh forgets the account (`gh auth logout --user`). */
  ghLogout(ghAccount: string): void;
  advance(ms: number): void;
  /** The settings file the account reads and writes. */
  settings: SettingsStore;
  /** The fingerprint store the account reads and writes (shared with pinned accounts). */
  fingerprints: FingerprintStore;
  /** Every gh read this account object made, as the gh account it was pinned to (null: unpinned). */
  ghReads: (string | null)[];
  /**
   * Secret-store reads (`get`, refused ones included) per key, by this account and every
   * account pinned from it. Empty when the fake was built without a secret store.
   */
  secretReads: () => Record<string, number>;
  /** The fake's clock, which `advance` moves. */
  now: () => number;
  /**
   * An account pinned to `userId`, sharing this fake's gh tokens, viewers, fingerprints,
   * settings, secrets, refresh `fetch` and clock.
   */
  pinned(userId: string): FakeAccount;
};

/**
 * `inner`, counting every `get` per key in `counts`. Each call reaches `inner`'s method at
 * call time, so a test that replaces `inner.get` (a refusing keychain) is still counted.
 */
const countingSecretStore = (inner: SecretStore, counts: Map<string, number>): SecretStore => ({
  get kind() {
    return inner.kind;
  },
  allowAgain: () => inner.allowAgain(),
  get: (name) => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
    return inner.get(name);
  },
  set: (name, value) => inner.set(name, value),
  delete: (name) => inner.delete(name),
  exclusive: (fn) => inner.exclusive(fn),
  refreshing: (key, run) => inner.refreshing(key, run),
});

/** gh-backed fake account. gh holds one token per account name; reads pinned with `--user` see that account's. */
export const fakeAccount = (opts?: FakeAccountOptions): FakeAccount => {
  const host = opts?.host ?? "github.com";
  const login = opts?.login ?? "octocat";
  const userId = opts?.userId ?? "U_octocat";
  const initialToken = opts?.token ?? `token_${login}`;
  const ttlMs = opts?.ttlMs ?? 60_000;
  const others = (opts?.others ?? []).map((o) => ({
    ...o,
    token: o.token ?? `token_${o.login}`,
    source: o.source ?? "gh",
  }));

  let currentTime = 1_000_000;
  // oxlint-disable-next-line purr/no-adhoc-state -- test fake: gh's accounts by name
  const ghTokens = new Map<string, string>([[login, initialToken]]);
  // oxlint-disable-next-line purr/no-adhoc-state -- test fake: who each token belongs to
  const viewers = new Map<string, Viewer>([[initialToken, { id: userId, login }]]);
  let ghActive: string | null = login;
  let lastViewer: Viewer = { id: userId, login };

  const initialPrincipal: Principal = { host, userId, login };
  // oxlint-disable-next-line purr/no-adhoc-state -- test fake: fingerprint store
  const store = new Map<string, Principal>();
  if (opts?.fingerprintKnown !== false) store.set(fingerprint(initialToken), initialPrincipal);

  const store0 =
    opts?.secrets ??
    (others.some((o) => o.source === "app") ? createInMemorySecretStore() : undefined);
  // oxlint-disable-next-line purr/no-adhoc-state -- test fake: secret reads per key
  const secretReadCounts = new Map<string, number>();
  const secrets = store0 === undefined ? undefined : countingSecretStore(store0, secretReadCounts);
  for (const other of others) {
    viewers.set(other.token, { id: other.userId, login: other.login });
    store.set(fingerprint(other.token), { host, userId: other.userId, login: other.login });
    if (other.source === "gh") ghTokens.set(other.login, other.token);
    // In-memory stores write synchronously; the account reads after boot starts.
    else void secrets?.set(`${host}:${other.userId}`, other.token);
  }

  const fingerprints: FingerprintStore = {
    get(fp: string): Principal | null {
      return store.get(fp) ?? null;
    },
    set(fp: string, p: Principal): void {
      store.set(fp, p);
    },
  };

  const settings =
    opts?.settings ??
    createInMemorySettingsStore(
      opts?.legacyAuto
        ? { mode: "auto" }
        : {
            mode: { source: "gh" },
            activeUserId: userId,
            identities: [
              {
                userId,
                login,
                ghAccount: login,
                source: "gh",
                confirmed: true,
                addedAt: new Date(0).toISOString(),
              },
              ...others.map((other) => ({
                userId: other.userId,
                login: other.login,
                ...(other.source === "gh" ? { ghAccount: other.login } : {}),
                source: other.source,
                confirmed: true,
                addedAt: new Date(0).toISOString(),
              })),
            ],
          },
    );

  const switchTo = (token: string, viewer: Viewer): void => {
    ghTokens.set(viewer.login, token);
    viewers.set(token, viewer);
    ghActive = viewer.login;
    lastViewer = viewer;
  };

  const build = (serve: AccountServe | undefined): FakeAccount => {
    const ghReads: (string | null)[] = [];
    const account = createAccount({
      host,
      readGhToken: async (_host, ghAccount) => {
        ghReads.push(ghAccount);
        const name = ghAccount ?? ghActive;
        return name === null ? null : (ghTokens.get(name) ?? null);
      },
      listGhAccounts: async () =>
        opts?.ghInstalled === false
          ? { accounts: [], supported: true, installed: false }
          : opts?.ghListingSupported === false
            ? { accounts: [], supported: false, installed: true }
            : {
                accounts: [...ghTokens.keys()].map((name) => ({
                  name,
                  active: name === ghActive,
                })),
                supported: true,
                installed: true,
              },
      fetchViewer:
        opts?.fetchViewer ??
        (async (lease) => {
          const rest = lease.profile.rest;
          const token = rest === null ? null : lease.authorize(rest);
          return (token !== null ? viewers.get(token) : undefined) ?? lastViewer;
        }),
      fingerprints,
      now: () => currentTime,
      ttlMs,
      secrets,
      settings,
      hasPriorState: () => opts?.legacyAuto === true,
      clientId: opts?.clientId,
      fetch: opts?.fetch,
      ...(serve !== undefined ? { serve } : {}),
    });

    return Object.assign(account, {
      settings,
      fingerprints,
      ghReads,
      secretReads: (): Record<string, number> => Object.fromEntries(secretReadCounts),
      now: (): number => currentTime,
      switchTo,
      async switchUser(token: string, viewer: Viewer): Promise<void> {
        switchTo(token, viewer);
        await account.useGh(viewer.login);
      },
      async replaceUser(token: string, viewer: Viewer): Promise<void> {
        const served = account.storedUserId();
        if (served !== null) settings.set(withoutIdentity(settings.get(), served));
        switchTo(token, viewer);
        await account.useGh(viewer.login);
      },
      ghLogout(ghAccount: string): void {
        ghTokens.delete(ghAccount);
        if (ghActive === ghAccount) ghActive = [...ghTokens.keys()][0] ?? null;
      },
      advance(ms: number): void {
        currentTime += ms;
      },
      pinned(pinnedUserId: string): FakeAccount {
        return build({ userId: pinnedUserId });
      },
    });
  };

  return build(opts?.serve);
};

export const createFakeGitHubEngine = ({
  defaultDeny = false,
}: FakeGhOptions = {}): FakeGitHubEngine => {
  const queue: FakeAnswer[] = [];
  interface RuleEntry {
    match: string;
    payload: FakeAnswer;
    gate?: Gate;
    repeat?: boolean;
    claimed?: boolean;
    as?: string;
  }
  const allRules: RuleEntry[] = [];
  const allGates: Gate[] = [];
  const recordedRequests: FakeRecordedRequest[] = [];
  const deniedCalls: string[] = [];
  // oxlint-disable-next-line purr/no-adhoc-state -- test fake: fingerprints GitHub refuses
  const rejectedFingerprints = new Set<string>();
  // oxlint-disable-next-line purr/no-adhoc-state -- test fake: the GraphQL quota a test set
  let graphqlQuota: { trigger: string; allowed: number; left: number | null } | null = null;
  let unplugged = false;
  let callCounter = 0;
  let inFlight = 0;

  const httpTransport = (opts: {
    account: Account;
    isCurrent?: (lease: Lease) => boolean;
  }): GitHubTransport => {
    const isCurrent = opts.isCurrent ?? ((l: Lease) => opts.account.isCurrent(l));

    return async (lease: Lease, request: GitHubRequest): Promise<GitHubResponse> => {
      const notifyPhase = (phase: MutationPhase): void => {
        if (!request.write) return;
        (request.onPhase ?? currentMutationAttempt()?.set)?.(phase);
      };
      inFlight++;
      try {
        let token: string;
        try {
          validateDispatch(lease, request, isCurrent);
          ({ token } = validatePathAndBuildUrl(lease, request));

          if (request.signal?.aborted) {
            throw new GitHubAbortError("GitHub request aborted", {
              cause: request.signal.reason,
            });
          }
        } catch (error) {
          notifyPhase("not-sent");
          throw error;
        }
        const authFingerprint = fingerprint(token);
        const login = lease.principal?.login ?? null;
        notifyPhase("maybe-sent");

        const callIndex = callCounter++;

        let bodyText = "";
        let parsedBody: unknown;
        if (request.body !== undefined) {
          if (typeof request.body === "string") {
            bodyText = request.body;
          } else if (request.body instanceof Uint8Array) {
            bodyText = Buffer.from(request.body).toString("utf8");
          }
          if (bodyText) {
            try {
              parsedBody = JSON.parse(bodyText);
            } catch {
              parsedBody = request.body;
            }
          }
        }

        let queryText: string | undefined;
        if (request.endpoint === "graphql" && isGraphqlQueryBody(parsedBody)) {
          queryText = parsedBody.query;
        }

        const queryRecord: Record<string, string> | undefined = request.query
          ? Object.fromEntries(Object.entries(request.query).map(([k, v]) => [k, String(v)]))
          : undefined;

        const recorded: FakeRecordedRequest = {
          method: request.method,
          endpoint: request.endpoint,
          path: request.path,
          ...(request.headers ? { headers: request.headers } : {}),
          ...(queryRecord ? { query: queryRecord } : {}),
          ...(parsedBody !== undefined ? { body: parsedBody } : {}),
          ...(request.signal ? { signal: request.signal } : {}),
          ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
          generation: lease.generation,
          accountKey: lease.accountKey,
          login,
          authFingerprint,
        };
        recordedRequests.push(recorded);

        if (unplugged) throw new GitHubNetworkError("fake: network error");

        if (graphqlQuota !== null && request.endpoint === "graphql") {
          if (graphqlQuota.left === null) {
            if (bodyText.includes(graphqlQuota.trigger)) graphqlQuota.left = graphqlQuota.allowed;
          } else if (graphqlQuota.left > 0) {
            graphqlQuota.left -= 1;
          } else {
            return {
              status: 200,
              headers: makeImmutableHeaders(new Headers({ "content-type": "application/json" })),
              body: JSON.stringify({
                errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
              }),
              generation: lease.generation,
              authFingerprint,
            };
          }
        }

        if (rejectedFingerprints.has(authFingerprint)) {
          return {
            status: 401,
            headers: makeImmutableHeaders(new Headers({ "content-type": "application/json" })),
            body: JSON.stringify({ message: "Bad credentials" }),
            generation: lease.generation,
            authFingerprint,
          };
        }

        // Match target: GraphQL query text (same for argv and HTTP calls), else "<METHOD> <path> <json body>"
        let matchTarget = "";
        let graphqlBodyTarget = "";
        let graphqlFullTarget = "";
        let graphqlOp: { keyword: string; name: string; bounded: boolean } | null = null;
        if (request.endpoint === "graphql") {
          if (queryText !== undefined && isGraphqlQueryBody(parsedBody)) {
            const { query: _ignoredQuery, ...graphqlRest } = parsedBody as Record<string, unknown>;
            const restText = Object.keys(graphqlRest).length > 0 ? JSON.stringify(graphqlRest) : "";
            const opMatch = GRAPHQL_OPERATION.exec(queryText);
            if (opMatch) {
              const afterOp = queryText[opMatch[0].length] ?? "";
              graphqlOp = {
                keyword: opMatch[1]!,
                name: opMatch[2]!,
                bounded: afterOp === "(" || /\s/.test(afterOp),
              };
            }
            const withoutOpName = opMatch
              ? `${opMatch[1]!}${queryText.slice(opMatch[0].length)}`
              : queryText;
            graphqlBodyTarget = restText ? `${withoutOpName}\n${restText}` : withoutOpName;
            graphqlFullTarget = restText ? `${queryText}\n${restText}` : queryText;
          } else {
            graphqlBodyTarget = bodyText;
            graphqlFullTarget = bodyText;
          }
        } else {
          matchTarget = [request.method, request.path, bodyText].filter(Boolean).join(" ");
        }

        const matchTargetWithSlash = request.path.startsWith("/")
          ? matchTarget
          : [request.method, `/${request.path}`, bodyText].filter(Boolean).join(" ");
        const matchTargetWithoutSlash = request.path.startsWith("/")
          ? [request.method, request.path.replace(/^\/+/, ""), bodyText].filter(Boolean).join(" ")
          : matchTarget;

        const matchesRule = ({ match: ruleMatch, as }: RuleEntry): boolean => {
          if (as !== undefined && as !== login) return false;
          if (request.endpoint === "graphql") {
            const opRule = GRAPHQL_OPERATION_RULE.exec(ruleMatch);
            if (
              opRule !== null &&
              (opRule[1] !== undefined || (ruleMatch !== "query" && ruleMatch !== "mutation"))
            ) {
              if (
                graphqlOp?.bounded &&
                graphqlOp.name === opRule[2] &&
                (opRule[1] === undefined || opRule[1] === graphqlOp.keyword)
              ) {
                return true;
              }
              return opRule[1] === undefined && graphqlBodyTarget.includes(ruleMatch);
            }
            return graphqlFullTarget.includes(ruleMatch);
          }
          const stripped = ruleMatch.replace(/^--method\s+/, "");
          return (
            matchTarget.includes(ruleMatch) ||
            matchTarget.includes(stripped) ||
            matchTargetWithSlash.includes(ruleMatch) ||
            matchTargetWithSlash.includes(stripped) ||
            matchTargetWithoutSlash.includes(ruleMatch) ||
            matchTargetWithoutSlash.includes(stripped)
          );
        };

        let next: FakeAnswer | undefined;
        let matched = false;
        let matchedGate: Gate | undefined;

        // 1. One-shot rules oldest-first
        for (let i = 0; i < allRules.length; i++) {
          const rule = allRules[i]!;
          if (rule.repeat) continue;
          if (!matchesRule(rule)) continue;
          if (rule.claimed) continue;
          rule.claimed = true;
          next = rule.payload;
          matched = true;
          matchedGate = rule.gate;
          break;
        }

        // 2. Repeat rules newest-first
        if (!matched) {
          for (let i = allRules.length - 1; i >= 0; i--) {
            const rule = allRules[i]!;
            if (!rule.repeat) continue;
            if (!matchesRule(rule)) continue;
            next = rule.payload;
            matched = true;
            break;
          }
        }

        // 3. Queue[callIndex]
        if (!matched) {
          next = queue[callIndex];
        }

        const waitForGateIfAny = async (): Promise<void> => {
          if (matchedGate) {
            matchedGate.signalReached();
            if (request.signal) {
              if (request.signal.aborted) {
                throw new GitHubAbortError("GitHub request aborted", {
                  cause: request.signal.reason,
                });
              }
              let onAbort: (() => void) | undefined;
              const abortPromise = new Promise<never>((_, reject) => {
                onAbort = () =>
                  reject(
                    new GitHubAbortError("GitHub request aborted", {
                      cause: request.signal?.reason,
                    }),
                  );
                request.signal?.addEventListener("abort", onAbort, { once: true });
              });
              try {
                await Promise.race([matchedGate.waitForRelease(), abortPromise]);
              } finally {
                if (onAbort) request.signal.removeEventListener("abort", onAbort);
              }
            } else {
              await matchedGate.waitForRelease();
            }
          }
        };

        const deny = async (reason: string): Promise<GitHubResponse> => {
          deniedCalls.push(reason);
          await waitForGateIfAny();
          return {
            status: 599,
            headers: makeImmutableHeaders(new Headers({ "content-type": "application/json" })),
            body: JSON.stringify({ message: "fake: denied" }),
            generation: lease.generation,
            authFingerprint,
          };
        };

        // 4. defaultDeny
        if (defaultDeny) {
          const isMutation =
            request.endpoint === "graphql" && /mutation/.test(queryText ?? bodyText);
          if (isMutation && !matched) {
            return await deny("refused an unregistered mutation body");
          }

          const isRestWrite =
            request.endpoint !== "graphql" && (request.write || request.method !== "GET");
          if (isRestWrite && !matched) {
            return await deny(
              `refused an unregistered REST write: ${request.method} ${request.path}`,
            );
          }

          if (next === undefined) {
            return await deny(`no rule for: ${request.method} ${request.path}`);
          }
        }

        await waitForGateIfAny();

        if (request.signal?.aborted) {
          throw new GitHubAbortError("GitHub request aborted", {
            cause: request.signal.reason,
          });
        }

        // 5. Payload forms
        while (typeof next === "function") next = next(recorded);
        if (next === undefined) {
          // An unregistered mutation is accepted with an empty payload: a 200 with no payload
          // is not GitHub's acceptance of a mutation.
          const mutationField =
            request.endpoint === "graphql"
              ? /^\s*mutation\b[^{]*\{\s*([A-Za-z_]\w*)/.exec(queryText ?? "")?.[1]
              : undefined;
          return {
            status: 200,
            headers: makeImmutableHeaders(new Headers({ "content-type": "application/json" })),
            body: mutationField ? JSON.stringify({ data: { [mutationField]: {} } }) : "{}",
            generation: lease.generation,
            authFingerprint,
          };
        }

        if (typeof next === "object" && next !== null && "reject" in next) {
          if (next.reject === "network") {
            throw new GitHubNetworkError("fake: network error");
          }
          if (next.reject === "abort") {
            throw new GitHubAbortError("fake: request aborted");
          }
          throw new GitHubTimeoutError("fake: request timed out");
        }

        if (typeof next === "string") {
          if (next.startsWith("!error")) {
            const errMsg = next.startsWith("!error:")
              ? next.slice("!error:".length)
              : "fake: error";
            if (isGitNetworkErrorText(errMsg)) {
              throw new GitHubNetworkError(errMsg);
            }
            if (request.endpoint === "graphql") {
              return {
                status: 200,
                headers: makeImmutableHeaders(new Headers({ "content-type": "application/json" })),
                body: JSON.stringify({ errors: [{ message: errMsg }] }),
                generation: lease.generation,
                authFingerprint,
              };
            }
            const statusMatch = /HTTP (\d{3})/i.exec(errMsg);
            const status = statusMatch ? Number(statusMatch[1]) : 500;
            return {
              status,
              headers: makeImmutableHeaders(new Headers({ "content-type": "application/json" })),
              body: JSON.stringify({ message: errMsg }),
              generation: lease.generation,
              authFingerprint,
            };
          }
          let str = next;
          if (str.startsWith("!partial:")) {
            str = str.slice("!partial:".length);
          }
          if (str.startsWith("HTTP/")) {
            const crlf = str.indexOf("\r\n\r\n");
            const split = crlf >= 0 ? crlf : str.indexOf("\n\n");
            const head = split >= 0 ? str.slice(0, split) : str;
            const match = /^HTTP\/[\d.]+ (\d{3})/.exec(head);
            const status = match ? Number(match[1]) : 200;
            const text = split >= 0 ? str.slice(split + (crlf >= 0 ? 4 : 2)).trim() : "";
            return {
              status,
              headers: makeImmutableHeaders(new Headers({ "content-type": "application/json" })),
              body: text,
              generation: lease.generation,
              authFingerprint,
            };
          }
          return {
            status: 200,
            headers: makeImmutableHeaders(new Headers({ "content-type": "application/json" })),
            body: str,
            generation: lease.generation,
            authFingerprint,
          };
        }

        const respHeaders = new Headers(next.headers);
        if (!respHeaders.has("content-type")) {
          respHeaders.set("content-type", "application/json");
        }
        let respBody = "";
        if (typeof next.body === "object" && next.body !== null) {
          respBody = JSON.stringify(next.body);
        } else if (typeof next.body === "string") {
          respBody = next.body;
        }

        return {
          status: next.status,
          headers: makeImmutableHeaders(respHeaders),
          body: respBody,
          generation: lease.generation,
          authFingerprint,
        };
      } finally {
        inFlight--;
      }
    };
  };

  return {
    requests: (): FakeRecordedRequest[] => recordedRequests.map((r) => ({ ...r })),
    respond: (...payloads: FakeAnswer[]): void => {
      queue.push(...payloads);
    },
    respondWhen: (match: string, payload: FakeAnswer, opts?: FakeRuleOptions): void => {
      allRules.push({ match, payload, ...(opts?.as !== undefined ? { as: opts.as } : {}) });
    },
    respondAlways: (match: string, payload: FakeAnswer, opts?: FakeRuleOptions): void => {
      allRules.push({
        match,
        payload,
        repeat: true,
        ...(opts?.as !== undefined ? { as: opts.as } : {}),
      });
    },
    respondWhenGated: (
      match: string,
      payload: FakeAnswer,
      opts?: FakeRuleOptions,
    ): { reached: () => Promise<void>; release: () => void } => {
      const gate = new Gate();
      allGates.push(gate);
      allRules.push({ match, payload, gate, ...(opts?.as !== undefined ? { as: opts.as } : {}) });
      return {
        reached: async (): Promise<void> => {
          const deadline = Date.now() + 10_000;
          await gate.waitForReached(deadline, match);
        },
        release: (): void => {
          gate.release();
        },
      };
    },
    idle: async (timeoutMs = 5_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (inFlight === 0) {
          if (deniedCalls.length > 0) {
            const first = deniedCalls[0];
            deniedCalls.length = 0;
            throw new Error(`fake gh (default-deny): ${first}`);
          }
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("Timed out waiting for fake gh to be idle");
    },
    reset: (newOpts?: FakeGhOptions): void => {
      callCounter = 0;
      queue.length = 0;
      allRules.length = 0;
      recordedRequests.length = 0;
      deniedCalls.length = 0;
      rejectedFingerprints.clear();
      if (newOpts?.defaultDeny !== undefined) {
        defaultDeny = newOpts.defaultDeny;
      }
    },
    rejectToken: (token: string): void => {
      rejectedFingerprints.add(fingerprint(token));
    },
    unplug: (gone: boolean): void => {
      unplugged = gone;
    },
    limitGraphqlAfter: (trigger: string, allowed: number): void => {
      graphqlQuota = { trigger, allowed, left: null };
    },
    httpTransport,
    fakeAccount: (opts) => {
      return fakeAccount(opts);
    },
    dispose: (): void => {
      for (const gate of allGates) {
        gate.release();
      }
    },
  };
};

export const createFakeGhEngine = createFakeGitHubEngine;
