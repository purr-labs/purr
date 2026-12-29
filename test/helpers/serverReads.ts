// What a test asks a purr server that names no pull request in its path: a server's accounts and
// its connection, the launch, and the lists over every server. Each asks one route as the page
// does, fails on any answer but 200, and says what one server (`github.com`, unless named) said.

import assert from "node:assert/strict";

import type {
  ConnectivityPayload,
  HostAuthPayload,
  HostEntry,
  HostsPayload,
  LaunchPayload,
  ListHost,
  ListsActivityPayload,
  ListsBrowseBody,
  ListsBrowsePayload,
  ListsIdentityBody,
  ListsIdentityPayload,
  ListsRecentPayload,
  ListsSearchPayload,
  PrActivityPayload,
  PrIdentity,
  PrRefPayload,
  RemoteSearchState,
} from "@purr/api-types";

const DOTCOM = "github.com";

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- names the route's payload at its call
const answered = async <T>(asked: Promise<Response>): Promise<T> => {
  const res = await asked;
  const text = await res.text();
  assert.equal(res.status, 200, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  return JSON.parse(text) as T;
};

const posted = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** The one of `entries` that is `host`'s. */
const ofHost = <T extends { host: string }>(entries: readonly T[], host: string): T => {
  const found = entries.find((entry) => entry.host === host);
  assert.ok(found, `nothing of ${host}: ${JSON.stringify(entries)}`);
  return found;
};

type Ready = Extract<HostEntry["state"], { phase: "ready" }>;

const readyIn = ({ hosts }: Pick<HostsPayload, "hosts">, host: string): Ready => {
  const { state } = ofHost(hosts, host);
  assert.ok(state.phase === "ready", `${host} is ${state.phase}`);
  return state;
};
const readyState = async (base: string, host: string): Promise<Ready> =>
  readyIn(await answered<HostsPayload>(fetch(`${base}/api/hosts/${host}`)), host);

/** The accounts of `host`. */
export const authOf = async (base: string, host = DOTCOM): Promise<HostAuthPayload> =>
  (await readyState(base, host)).auth;

/** The connection of `host`, and what is queued for it. */
export const connectivityOf = async (base: string, host = DOTCOM): Promise<ConnectivityPayload> =>
  (await readyState(base, host)).connectivity;

/** What the page opens with, once it is known what came of the launch. */
export const launchOf = async (base: string): Promise<LaunchPayload> => {
  for (let i = 0; i < 400; i++) {
    // oxlint-disable-next-line no-await-in-loop -- polling, as a page does when it is told
    const launch = await answered<LaunchPayload>(fetch(`${base}/api/launch`));
    if (launch.launch.kind !== "pending") return launch;
    // oxlint-disable-next-line no-await-in-loop -- polling, as a page does when it is told
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("the launch stayed pending");
};

/** The change `launch` opens, or null when it opens none. */
export const openedBy = ({ launch }: LaunchPayload): PrRefPayload | null =>
  launch.kind === "open" ? launch.ref : null;

/** Why what `launch` was asked for can't be opened, or null when nothing is wrong with it. */
export const failureOf = ({ launch }: LaunchPayload): { target: string; message: string } | null =>
  launch.kind === "failed" ? { target: launch.target, message: launch.message } : null;

/** The accounts of `host`, as `launch` has them. */
export const authIn = (launch: LaunchPayload, host = DOTCOM): HostAuthPayload =>
  readyIn(launch, host).auth;

/** The dashboard's list, of everything unless `asked` says otherwise. */
export const askBrowse = (base: string, asked: Partial<ListsBrowseBody> = {}): Promise<Response> =>
  fetch(
    `${base}/api/lists/browse`,
    posted({ scope: "all", filter: "involves", state: "open", sort: "updated-desc", ...asked }),
  );
export const browseOf = (
  base: string,
  asked?: Partial<ListsBrowseBody>,
): Promise<ListsBrowsePayload> => answered(askBrowse(base, asked));

export const searchOf = (base: string, q: string, scope = "all"): Promise<ListsSearchPayload> =>
  answered(fetch(`${base}/api/lists/search`, posted({ q, scope })));

export const recentsOf = (base: string): Promise<ListsRecentPayload> =>
  answered(fetch(`${base}/api/lists/recent`));

/** What `host` said of the accounts an answer over the servers asked. */
export const remoteOf = (
  { hosts }: { hosts: readonly ListHost[] },
  host = DOTCOM,
): RemoteSearchState => {
  const { remote } = ofHost(hosts, host);
  assert.ok(remote, `${host} said nothing of what it asked`);
  return remote;
};

export const askActivity = (
  base: string,
  prs: readonly string[],
  active?: string,
): Promise<Response> => {
  const params = new URLSearchParams({
    prs: prs.join(","),
    ...(active === undefined ? {} : { active }),
  });
  return fetch(`${base}/api/lists/activity?${params}`);
};
/** What was observed on each of the tabs `prs`, by its locator. */
export const activityOf = async (
  base: string,
  prs: readonly string[],
  active?: string,
): Promise<Record<string, PrActivityPayload>> => {
  const { activity } = await answered<ListsActivityPayload>(askActivity(base, prs, active));
  return Object.fromEntries(activity.map((entry) => [entry.locator, entry.activity]));
};

export const askIdentities = (
  base: string,
  prs: readonly string[],
  refs: ListsIdentityBody["refs"] = [],
): Promise<Response> => fetch(`${base}/api/lists/identity`, posted({ prs, refs }));
/** The tabs' titles, by locator, beside the answer they came in. */
export const identitiesOf = async (
  base: string,
  prs: readonly string[],
  refs?: ListsIdentityBody["refs"],
): Promise<Omit<ListsIdentityPayload, "identities"> & { titles: Record<string, PrIdentity> }> => {
  const { identities, ...said } = await answered<ListsIdentityPayload>(
    askIdentities(base, prs, refs),
  );
  return {
    ...said,
    titles: Object.fromEntries(identities.map(({ locator, identity }) => [locator, identity])),
  };
};
