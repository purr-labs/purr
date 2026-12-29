// The lists over every server (`/api/lists/…`) as a test answers them. A test says what the
// accounts of one server found and reads what they were asked as a URL's parameters; the shape the request
// and the answer have between the page and purr, and the one the page holds, is made here, once.

import type {
  AnswerStamp,
  BrowsePrRow,
  BrowseSource,
  ListHost,
  ListsActivityPayload,
  ListsBrowseBody,
  ListsBrowsePayload,
  ListsIdentityBody,
  ListsIdentityPayload,
  ListsRecentPayload,
  ListsSearchBody,
  ListsSearchPayload,
  PrActivityPayload,
  PrIdentity,
  RecentPr,
  RemoteSearchState,
  SearchResultPr,
} from "@purr/api-types";

import { heldHosts } from "../lib/hostRevisions.ts";
import type { ActivityList } from "../queries/activity.ts";
import type { IdentityList } from "../queries/identity.ts";
import type { SearchList } from "../queries/prSearch.ts";
import type { RecentsList } from "../queries/recentPrs.ts";
import { TEST_HOST } from "./hosts.ts";

const LISTS_BROWSE = "/api/lists/browse";

/**
 * Every account the page knows, as it is now: what an answer read by all of them is stamped with.
 * One it knows by its revision alone has no key yet.
 */
export const stampsNow = (): AnswerStamp[] =>
  (heldHosts()?.hosts ?? []).flatMap(({ entry: { host }, auth, revision: ofDefault }) => {
    const named: AnswerStamp[] = (auth?.identities ?? []).flatMap(({ identityKey, revision }) =>
      revision === null ? [] : [{ host, identityKey, revision }],
    );
    return named.length > 0 || ofDefault === null
      ? named
      : [{ host, identityKey: null, revision: ofDefault }];
  });

/** One page of the pull requests the only server's accounts found. */
export interface FoundRows {
  rows: readonly BrowsePrRow[];
  total: number;
  /** False while more pages may hold a row found twice: `total` is then the most it can be. */
  totalExact?: false;
  /** Where the next page starts; absent on the last. */
  cursor?: string;
  remote: RemoteSearchState;
  /** One per account, with two or more. */
  sources?: readonly BrowseSource[];
}

/** What the only server's accounts found, as the answer of a list over every server. */
export const listsAnswer = ({
  rows,
  total,
  totalExact,
  cursor,
  remote,
  sources = [],
}: FoundRows): ListsBrowsePayload => ({
  rows: [...rows],
  total,
  ...(totalExact === undefined ? {} : { totalExact }),
  stamps: stampsNow(),
  sources: [...sources],
  ...(cursor === undefined ? {} : { next: { [TEST_HOST]: cursor } }),
  hosts: [{ host: TEST_HOST, status: "ok", remote }],
});

const paramsOf = (body: ListsBrowseBody): URLSearchParams => {
  const { scope, filter, state, sort, authors = [], identities = [], q, next } = body;
  return new URLSearchParams({
    scope,
    filter,
    state,
    sort,
    ...(authors.length > 0 ? { authors: authors.join(",") } : {}),
    ...(identities.length > 0 ? { identities: identities.join(",") } : {}),
    ...(q === undefined ? {} : { q }),
    ...(body.recentlyClosed === true ? { recentlyClosed: "1" } : {}),
    ...(body.unresolvedThreads === true ? { unresolved: "1" } : {}),
    ...(body.background === true ? { background: "1" } : {}),
    ...(next?.[TEST_HOST] === undefined ? {} : { after: next[TEST_HOST] }),
  });
};

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- names the route's body at its call
const bodyOf = <T>(init: RequestInit | undefined): T => {
  if (typeof init?.body !== "string") throw new Error("a list is asked for with a body");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the page's own request
  return JSON.parse(init.body) as T;
};

/** What the page asks the dashboard's list with. */
export const listsBody = (init: RequestInit | undefined): ListsBrowseBody => bodyOf(init);

/** The one server, which answered. */
const answered = (remote?: RemoteSearchState): ListHost[] => [
  { host: TEST_HOST, status: "ok", ...(remote === undefined ? {} : { remote }) },
];

/** What the one server's account found for the finder. */
export interface FoundPrs {
  prs?: readonly SearchResultPr[];
  remote?: RemoteSearchState;
}
export const searchAnswer = ({
  prs = [],
  remote = { status: "ok" },
}: FoundPrs = {}): ListsSearchPayload => ({
  prs: [...prs],
  remotes: [{ host: TEST_HOST, remote }],
  stamps: stampsNow(),
});
export const recentsAnswer = (prs: readonly RecentPr[] = []): ListsRecentPayload => ({
  prs: [...prs],
  hosts: answered(),
  stamps: stampsNow(),
});
/** What was observed on the one server's tabs, by locator. */
export const activityAnswer = (
  observed: Readonly<Record<string, PrActivityPayload>> = {},
): ListsActivityPayload => ({
  activity: Object.entries(observed).map(([locator, activity]) => ({ locator, activity })),
  hosts: answered(),
  stamps: stampsNow(),
});
/** What the one server knows of the tabs, or the references, it was asked for, by locator or text. */
export interface KnownPrs {
  identities?: Readonly<Record<string, PrIdentity>>;
  remote?: RemoteSearchState;
  /** When the server tries again; null, as absent: not by itself. */
  nextAttemptAt?: string | null;
}
export const identityAnswer = (
  { identities = {}, remote = { status: "ok" }, nextAttemptAt }: KnownPrs = {},
  { refs }: Pick<ListsIdentityBody, "refs"> = { refs: [] },
): ListsIdentityPayload => {
  const texts = refs.flatMap((asked) => asked.texts);
  return {
    identities: Object.entries(identities)
      .filter(([locator]) => !texts.includes(locator))
      .map(([locator, identity]) => ({ locator, identity })),
    refs: Object.keys(identities)
      .filter((text) => texts.includes(text))
      .map((text) => ({ host: TEST_HOST, text })),
    hosts: answered({ ...remote, ...(nextAttemptAt ? { nextAttemptAt } : {}) }),
    stamps: stampsNow(),
  };
};

/** Each answer as its query holds it. */
export const heldSearch = (found?: FoundPrs): SearchList => {
  const { prs, ...said } = searchAnswer(found);
  return { rows: prs, ...said };
};
export const heldRecents = (prs?: readonly RecentPr[]): RecentsList => {
  const { prs: rows, ...said } = recentsAnswer(prs);
  return { rows, ...said };
};
export const heldActivity = (
  observed?: Readonly<Record<string, PrActivityPayload>>,
): ActivityList => {
  const { activity, ...said } = activityAnswer(observed);
  return { rows: activity, ...said };
};
export const heldIdentities = (known?: KnownPrs): IdentityList => {
  const { identities, hosts, stamps } = identityAnswer(known);
  return { rows: identities, hosts, stamps };
};

type Fetch = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * A `fetch` that asks `answer` each list's request as a URL with parameters, and takes one server's
 * answer for it:
 * - `/api/lists/browse?scope=…` (`paramsOf`): `FoundRows`;
 * - `/api/lists/search?q=…&scope=…`: `FoundPrs`;
 * - `/api/lists/recent`: `{ prs }`;
 * - `/api/lists/activity?prs=…`: the activity by locator;
 * - `/api/lists/identity?prs=…` or `?refs=…`: `KnownPrs`.
 */
export const listsFetch =
  (answer: Fetch): Fetch =>
  async (path, init) => {
    const route = path.split("?")[0]!;
    if (!route.startsWith("/api/lists/")) return await answer(path, init);
    const asked = (params: Record<string, string>): string =>
      `${path}?${new URLSearchParams(params).toString()}`;
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- what the test answers this route
    const answerOf = async <T>(
      url: string,
      toPayload: (said: T) => unknown,
      isPost = true,
    ): Promise<Response> => {
      if (isPost) assertRead(init);
      const response = await answer(url, init);
      return response.ok ? Response.json(toPayload(await response.json())) : response;
    };
    switch (route) {
      case LISTS_BROWSE:
        return await answerOf(`${path}?${paramsOf(listsBody(init)).toString()}`, listsAnswer);
      case "/api/lists/search": {
        const { q, scope } = bodyOf<ListsSearchBody>(init);
        return await answerOf(asked({ q, scope }), searchAnswer);
      }
      case "/api/lists/recent":
        return await answerOf<{ prs?: RecentPr[] }>(path, ({ prs }) => recentsAnswer(prs), false);
      case "/api/lists/activity":
        return await answerOf(path, activityAnswer, false);
      case "/api/lists/identity": {
        const body = bodyOf<ListsIdentityBody>(init);
        const texts = body.refs.flatMap((ref) => ref.texts);
        const params: Record<string, string> =
          texts.length > 0 ? { refs: texts.join(",") } : { prs: body.prs.join(",") };
        return await answerOf<KnownPrs>(asked(params), (known) => identityAnswer(known, body));
      }
      default:
        return await answer(path, init);
    }
  };

/** The list is a read sent as a POST: it names no account. */
const assertRead = (init: RequestInit | undefined): void => {
  if (init?.method !== "POST") throw new Error("a list is asked for by a POST");
  if (new Headers(init.headers).has("x-purr-account")) {
    throw new Error("a list names the account it is asked as");
  }
};
