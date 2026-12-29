// The servers purr knows of, as a test says them: everything goes in the way the app's own answers
// do (`lib/hostRevisions.ts`), so no test holds an account the app would not.

import type {
  AuthPayload,
  ConnectivityPayload,
  HostAuthPayload,
  HostEntry,
  HostsPayload,
  LaunchOutcomePayload,
  LaunchPayload,
  PrRefPayload,
  ProviderCapabilities,
} from "@purr/api-types";

import { namedRepoScope } from "../../../src/scopes.ts";
import { accountsOf, type Accounts } from "../lib/accounts.ts";
import {
  adoptHosts,
  defaultRevisionOf,
  heldHosts,
  holdHosts,
  resetProcessesForTests,
  type HeldHost,
} from "../lib/hostRevisions.ts";
import { queryClient } from "../queryClient.ts";
import { heldHostsKey } from "../queries/keys.ts";

/** The one server of a test that names none. */
export const TEST_HOST = "github.com";

const ONLINE: ConnectivityPayload = {
  online: true,
  since: "2026-01-01T00:00:00Z",
  outboxCount: 0,
  lastSync: null,
};

/** What the server sends for a GitHub host: GitHub's column, as the server declares it. */
export const GITHUB_CAPABILITIES: ProviderCapabilities = {
  reviewedFiles: true,
  merge: true,
  batchedReview: true,
  mergeQueue: true,
  autoMerge: true,
  nativeStacks: true,
  ciAnnotations: true,
  reactions: true,
  updateFromBase: true,
  draftState: true,
  draftEdits: true,
  closeReopen: true,
  attachments: true,
  reviewRequests: true,
  assignees: true,
  reviewEdits: true,
  commitChecks: true,
  people: true,
  artifacts: true,
};

/** A signed-in GitHub identity whose credential source is confirmed: what a ready server answers once set up. */
export const makeAuth = (overrides: Partial<AuthPayload> = {}): AuthPayload => ({
  revision: "rev.1",
  state: "signed-in",
  reason: null,
  source: "gh",
  host: "github.com",
  webOrigin: "https://github.com",
  login: "octocat",
  credentialStorage: null,
  device: null,
  appAvailable: true,
  identities: [
    { identityKey: "1", login: "octocat", source: "gh", status: "active", confirmed: true },
  ],
  capabilities: GITHUB_CAPABILITIES,
  confirmed: true,
  ...overrides,
});

/** `auth` as a server's entry has it: every identity with its own revision, the active one the default's. */
export const hostAuth = (
  auth: AuthPayload,
  revisions: Readonly<Record<string, string | null>> = {},
): HostAuthPayload => ({
  ...auth,
  identities: (auth.identities ?? []).map((identity) => {
    const { [identity.identityKey]: given } = revisions;
    const usual = identity.status === "active" ? auth.revision : `${identity.identityKey}.1`;
    return { ...identity, revision: given === undefined ? usual : given };
  }),
});

/** A server that is ready, with `auth` its accounts. */
export const readyHost = (
  auth: AuthPayload,
  connectivity: ConnectivityPayload = ONLINE,
  revisions?: Readonly<Record<string, string | null>>,
): HostEntry => ({
  host: auth.host,
  webOrigin: auth.webOrigin ?? null,
  capabilities: auth.capabilities ?? GITHUB_CAPABILITIES,
  state: { phase: "ready", auth: hostAuth(auth, revisions), connectivity },
});

/** `entry` with what it says of one account's revision replaced: none, or one that still loads. */
export const withRevision = (
  entry: HostEntry,
  identityKey: string,
  { revision, loading }: Pick<HostAuthPayload["identities"][number], "revision" | "loading">,
): HostEntry => {
  if (entry.state.phase !== "ready") throw new Error("the server says no account yet");
  const { auth } = entry.state;
  const identities = auth.identities.map((identity) =>
    identity.identityKey === identityKey
      ? { ...identity, revision, ...(loading === true ? { loading } : {}) }
      : identity,
  );
  return { ...entry, state: { ...entry.state, auth: { ...auth, identities } } };
};

export const loadingHost = (host: string = TEST_HOST): HostEntry => ({
  host,
  webOrigin: `https://${host}`,
  capabilities: GITHUB_CAPABILITIES,
  state: { phase: "loading" },
});

let number = 0;
/** What `GET /api/hosts` answers, of one process: each call's `seq` is higher than the last one's. */
export const hostsAnswer = (...hosts: HostEntry[]): HostsPayload => ({
  bootId: "boot",
  seq: ++number,
  hosts,
});

/** `hostsAnswer` of the one server, signed in with the default account's revision `revision`. */
export const hostsAnswerAs = (revision: string): HostsPayload =>
  hostsAnswer(readyHost(makeAuth({ revision })));

/** What `GET /api/launch` answers when purr was started on `ref`. */
export const opens = (ref: PrRefPayload): LaunchOutcomePayload => ({ kind: "open", ref });

/** `GET /api/launch` of the one server: nothing asked for, outside a clone, unless `said`. */
export const launchAnswer = ({
  currentRepo = null,
  ...said
}: Partial<Omit<LaunchPayload, "currentRepo">> & {
  /** Its name on the one server. */
  currentRepo?: string | null;
} = {}): LaunchPayload => ({
  ...hostsAnswer(readyHost(makeAuth())),
  launch: { kind: "none" },
  currentRepo:
    currentRepo === null
      ? null
      : {
          host: TEST_HOST,
          nameWithOwner: currentRepo,
          scope: namedRepoScope(TEST_HOST, currentRepo, { several: false }),
        },
  localChanges: [],
  historyPolicy: "eager",
  ...said,
});

/** A second server's name, beside `TEST_HOST`. */
export const OTHER_HOST = "ghe.example.com";

/** `login`'s account on `host`, signed in: the server's default account and its only one. */
export const authOn = (
  host: string,
  login: string,
  overrides: Partial<AuthPayload> = {},
): AuthPayload =>
  makeAuth({
    host,
    webOrigin: `https://${host}`,
    revision: `${host}.1`,
    login,
    identities: [
      {
        identityKey: `github:${host}:${login}`,
        login,
        source: "gh",
        status: "active",
        confirmed: true,
      },
    ],
    ...overrides,
  });

/** `authOn` once nobody is signed in there. */
export const signedOutOn = (host: string): AuthPayload =>
  authOn(host, "", {
    state: "signed-out",
    reason: "none",
    source: null,
    login: null,
    identities: [],
  });

/** Every server's accounts (`AccountsContext`) while `auth`'s server is the only one. */
export const accountsWith = (auth: AuthPayload): Accounts | null =>
  accountsOf({
    hosts: [
      {
        entry: readyHost(auth),
        seq: 0,
        auth: hostAuth(auth),
        connectivity: null,
        revision: auth.revision ?? null,
        previousRevision: null,
      },
    ],
  });

/** What the page holds is exactly these servers, as a new answer says them. */
export const seedHosts = (...hosts: HostEntry[]): void => {
  void adoptHosts(hostsAnswer(...hosts));
};

/** `GET /api/hosts` and `GET /api/hosts/<host>`, by path. */
export const isHostsUrl = (url: string): boolean => /\/api\/hosts(?:\/[^/]+)?$/.test(url);

/** The one server, loading and with no account known, as a page has it at first. */
export const resetAccountRevisionForTests = (): void => {
  queryClient.removeQueries({ queryKey: heldHostsKey });
  resetProcessesForTests();
  void adoptHosts(hostsAnswer(loadingHost()));
};

const onlyHeld = (): HeldHost => {
  if (heldHosts() === undefined) resetAccountRevisionForTests();
  const [only, other] = heldHosts()?.hosts ?? [];
  if (only === undefined || other !== undefined) throw new Error("the test holds not one server");
  return only;
};

/** The one server's default account, as the page holds it; null while not known. */
export const accountRevision = (): string | null => defaultRevisionOf(TEST_HOST);

/** The one server's default account moves to `rev`, its accounts otherwise as they were. */
export const setAccountRevision = async (rev: string | null): Promise<void> => {
  const only = onlyHeld();
  if (only.revision === rev) return;
  const held = heldHosts()!;
  const auth =
    only.auth === null || rev === null
      ? only.auth
      : hostAuth({ ...only.auth, revision: rev } satisfies AuthPayload);
  await holdHosts({
    ...held,
    hosts: [
      {
        ...only,
        auth,
        entry:
          auth !== null && only.entry.state.phase === "ready"
            ? { ...only.entry, state: { ...only.entry.state, auth } }
            : only.entry,
        revision: rev,
        previousRevision: only.revision,
      },
    ],
  });
};

/** The one server answers `auth` (and `connectivity`), as `GET /api/hosts` would. */
export const seedAuth = (
  auth: AuthPayload,
  connectivity?: ConnectivityPayload,
  revisions?: Readonly<Record<string, string | null>>,
): void => {
  const shown = connectivity ?? heldHosts()?.hosts[0]?.connectivity ?? ONLINE;
  void adoptHosts(hostsAnswer(readyHost(auth, shown, revisions)));
};

/** The one server's connection, its accounts as they are (none while it is still loading). */
export const seedConnectivity = (connectivity: ConnectivityPayload): void => {
  const only = onlyHeld();
  const held = heldHosts()!;
  const { state } = only.entry;
  const entry =
    state.phase === "ready" ? { ...only.entry, state: { ...state, connectivity } } : only.entry;
  void holdHosts({ ...held, hosts: [{ ...only, entry, connectivity }] });
};

/** The one server's accounts, as the page holds them. */
export const heldAuth = (): HostAuthPayload | null => heldHosts()?.hosts[0]?.auth ?? null;
