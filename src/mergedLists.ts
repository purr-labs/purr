// The lists of pull requests over every server: the inbox, what the finder searches, and those
// opened before. Each server puts its own accounts' lists together (`browseMerged.ts`), so which
// PRs are one, and whether a row's account is certain, is decided there and never depends on
// another server. Here their parts become one answer, each row with its server and the accounts it
// was read as, after one wait for all of them (`hostParts.ts`). What one server says never reaches
// another.

import type {
  ListsBrowseBody,
  ListsBrowsePayload,
  ListsRecentPayload,
  ListsSearchBody,
  ListsSearchPayload,
  RemoteSearchState,
} from "@purr/api-types";

import { parseAuthorsParam, parseFilterParam, parseSortParam, parseStateParam } from "./browse.ts";
import { BROWSE_FANOUT_GRACE_MS, browseSortOf, sortBrowseRows } from "./browseMerged.ts";
import { ListChangedError } from "./errorAnswers.ts";
import { createGrace, type ReadPart } from "./grace.ts";
import { askGuarded, type HostBrowse } from "./hostAnswers.ts";
import {
  LOADING_HOST_RETRY_MS,
  oneReady,
  readHostPart,
  readTogether,
  type HostPart,
} from "./hostParts.ts";
import type { HostSlots } from "./hostSlots.ts";
import { identityFromKey } from "./providers/github/identityKeys.ts";
import { isRecord, requireBoolean, requireString, requireStringArray } from "./routeReads.ts";
import { BadRequest } from "./scope.ts";
import { finderScopeOf, requestedScope } from "./scopes.ts";

/** The paths of the lists over every server: they only read, and an answer is no one account's. */
export const isListsPath = (pathname: string): boolean => pathname.startsWith("/api/lists/");

/** The largest body such a request has: every server's cursor, of every account it may have. */
export const MAX_LISTS_BODY_BYTES = 256 * 1024;

const requireCursors = (value: unknown): Readonly<Record<string, string>> => {
  if (!isRecord(value) || Array.isArray(value)) throw new BadRequest("next must be an object");
  for (const cursor of Object.values(value)) requireString(cursor, "next");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every value was just checked
  return value as Readonly<Record<string, string>>;
};

/** Reads an optional field: absent is left out. */
const given = <T>(value: unknown, read: (value: unknown) => T): T | undefined =>
  value === undefined ? undefined : read(value);

/** `POST /api/lists/browse`'s body. Its scope and its cursors are read where they are used. */
export const asListsBrowseBody = (body: unknown): ListsBrowseBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const text = (field: string): string => requireString(body[field], field);
  const flag = (field: string): boolean | undefined =>
    given(body[field], (value) => requireBoolean(value, field));
  const q = given(body.q, (value) => requireString(value, "q"));
  const next = given(body.next, requireCursors);
  if (next !== undefined && q !== undefined) {
    throw new BadRequest("an answer to typed words has no further pages");
  }
  const filter = parseFilterParam(text("filter"));
  return {
    scope: text("scope"),
    filter,
    state: parseStateParam(text("state")),
    sort: parseSortParam(text("sort")),
    authors: given(body.authors, (value) => requireStringArray(value, "authors")) ?? [],
    identities: given(body.identities, (value) => requireStringArray(value, "identities")) ?? [],
    q,
    recentlyClosed: flag("recentlyClosed") === true,
    unresolvedThreads: filter === "author" && flag("unresolvedThreads") === true,
    background: flag("background") === true,
    next,
  };
};

/** `POST /api/lists/search`'s body. Its scope is read where it is used. */
export const asListsSearchBody = (body: unknown): ListsSearchBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { q: requireString(body.q, "q"), scope: requireString(body.scope, "scope") };
};

/** One server's part of a page. */
interface PagePart extends HostPart<HostBrowse> {
  /** Where the server goes on: what it said, or the place it was asked from and gave nothing for. */
  readonly cursor?: string;
}

export interface ListsDeps {
  readonly hosts: HostSlots;
  readonly graceMs?: number;
}

/** The lists over every server, each read by one request with one wait for all its servers. */
export interface Lists {
  readonly browse: (body: ListsBrowseBody, signal: AbortSignal) => Promise<ListsBrowsePayload>;
  readonly search: (body: ListsSearchBody, signal: AbortSignal) => Promise<ListsSearchPayload>;
  readonly recents: (signal: AbortSignal) => Promise<ListsRecentPayload>;
}

export const createLists = ({ hosts, graceMs = BROWSE_FANOUT_GRACE_MS }: ListsDeps): Lists => ({
  browse: createBrowse({ hosts, graceMs }),
  search: createSearch({ hosts, graceMs }),
  recents: createRecents({ hosts, graceMs }),
});

/** Fails with the first error when every one of `parts` has one: no server gave anything. */
const orAllFailed = (parts: readonly HostPart<unknown>[]): void => {
  if (parts.every(({ error }) => error !== undefined)) throw parts[0]?.error;
};

/**
 * What the default account of every server `body.scope` is on finds, in the servers' order: the
 * client ranks. The answer goes out `graceMs` after the first server that answered well.
 */
const createSearch =
  ({ hosts, graceMs }: Required<ListsDeps>): Lists["search"] =>
  async ({ q, scope: named }, signal) => {
    // Read before any server is waited for or asked: a refused scope reaches none.
    const scope = requestedScope(named, hosts);
    const asked = scope.kind === "all" ? hosts.names() : [scope.host];
    await oneReady(hosts, asked, signal);
    const grace = createGrace(graceMs);
    const parts = await readTogether(
      asked.map((host) =>
        readHostPart(hosts, host, {
          failure: "could not search its pull requests",
          signal,
          ask: (engine) => engine.search(q, finderScopeOf(scope), { grace, signal }),
        }),
      ),
    );
    orAllFailed(parts);
    const several = hosts.only() === undefined;
    const answers = parts.map(({ said, answer }): ListsSearchPayload => {
      const { host, status, retryAfterMs } = said;
      const missing = (remote: RemoteSearchState): ListsSearchPayload => ({
        prs: [],
        remotes: [{ host, remote }],
        stamps: [],
      });
      if (answer === undefined) {
        return missing({ ...(said.remote ?? { status: "loading" }), retryAfterMs });
      }
      // Another window's words took its turn: this one's are asked for again.
      if (several && status === "ok" && answer.remote.status === "superseded") {
        return missing({ status: "loading", retryAfterMs: LOADING_HOST_RETRY_MS });
      }
      const { prs, remote, stamps } = answer;
      return { prs: [...prs], remotes: [{ host, remote }], stamps: [...stamps] };
    });
    return {
      prs: answers.flatMap(({ prs }) => prs),
      remotes: answers.flatMap(({ remotes }) => remotes),
      stamps: answers.flatMap(({ stamps }) => stamps),
    };
  };

/**
 * The open pull requests of the folder purr was started in, then the saved ones of every server,
 * the last used first.
 */
const createRecents =
  ({ hosts, graceMs }: Required<ListsDeps>): Lists["recents"] =>
  async (signal) => {
    await oneReady(hosts, hosts.names(), signal);
    const grace = createGrace(graceMs);
    const parts = await readTogether(
      hosts.names().map((host) =>
        readHostPart(hosts, host, {
          failure: "could not list its recent pull requests",
          signal,
          grace,
          ask: async (engine) => {
            const read = await engine.recents();
            grace.answered();
            return read;
          },
        }),
      ),
    );
    orAllFailed(parts);
    const answers = parts.flatMap(({ answer }) => answer ?? []);
    const saved = answers
      .flatMap((answer) => answer.saved)
      .toSorted((a, b) => Date.parse(b.lastInteractionAt) - Date.parse(a.lastInteractionAt));
    return {
      prs: [...answers.flatMap(({ cwd }) => cwd), ...saved.map(({ pr }) => pr)],
      hosts: parts.map(({ said }) => said),
      stamps: answers.flatMap(({ stamps }) => stamps),
    };
  };

/**
 * One page of the pull requests of every server `body.scope` is on.
 * - A first page ends once every account has settled, or `graceMs` after the first that answered
 *   well on any server. Load more waits for each of its accounts.
 * - A server that isn't ready is `loading` at once; only when none of those asked is ready is the
 *   first that will be waited for. When every one of them fails, so does the request.
 */
const createBrowse = ({ hosts, graceMs }: Required<ListsDeps>): Lists["browse"] => {
  /**
   * Whether purr has two or more accounts over all servers, so a list says which read what. One
   * server does so by itself. The accounts of one that can't say are not known, so they count.
   */
  const severalAccounts = (): boolean => {
    if (hosts.only() !== undefined) return false;
    const counts = hosts.names().map((name) => {
      const state = hosts.phaseOf(name);
      if (state.phase !== "ready") return 1;
      const [count = 1] = askGuarded(name, "count its accounts", () => state.engine.accountCount());
      return count;
    });
    return counts.reduce((sum, count) => sum + count, 0) >= 2;
  };

  /**
   * The accounts of a filter to ask, by their server: those that can act, and of a server that
   * isn't ready every one, which it may yet. When none can on any server, everyone is asked
   * (undefined), whatever server the list is of. Otherwise a server without one is given an empty
   * list, never none, so the filter brings nobody it doesn't name.
   */
  const chosenAccounts = (
    keys: readonly string[],
  ): ((name: string) => readonly string[] | undefined) => {
    const hostOf = (key: string): string | undefined => identityFromKey(key)?.host;
    const acting = keys.filter((key) => {
      const name = hostOf(key);
      if (name === undefined || !hosts.serves(name)) return false;
      const state = hosts.phaseOf(name);
      if (state.phase !== "ready") return true;
      const [can = false] = askGuarded(name, "say who can act", () => state.engine.canAct(key));
      return can;
    });
    return (name) =>
      acting.length === 0 ? undefined : acting.filter((key) => hostOf(key) === name);
  };

  return async (body, signal) => {
    // Read before any server is waited for or asked: a refused scope reaches none.
    const scope = requestedScope(body.scope, hosts);
    const { next } = body;
    const inScope = scope.kind === "all" ? hosts.names() : [scope.host];
    const asked =
      next === undefined ? inScope : inScope.filter((name) => Object.hasOwn(next, name));
    if (asked.length === 0) throw new ListChangedError();
    const waitedFor = chosenAccounts(body.identities ?? []);
    await oneReady(
      hosts,
      asked.filter((name) => waitedFor(name)?.length !== 0),
      signal,
    );
    // Again: a server ready since says which of its accounts can act.
    const identitiesOn = chosenAccounts(body.identities ?? []);

    const several = hosts.only() === undefined;
    const tagged = severalAccounts();
    const grace = createGrace(graceMs);
    const request = {
      scope: finderScopeOf(scope),
      filter: body.filter,
      state: body.state,
      sort: body.sort,
      authors: parseAuthorsParam((body.authors ?? []).join(",")),
      q: body.q,
      recentlyClosed: body.recentlyClosed,
      unresolvedThreads: body.unresolvedThreads,
      background: body.background,
      signal,
    };
    const readPart = async (host: string): Promise<ReadPart<PagePart>> => {
      const after = next?.[host];
      const part = await readHostPart(hosts, host, {
        failure: "could not list its pull requests",
        signal,
        ask: (engine) =>
          engine.browse({ ...request, identities: identitiesOn(host) }, { grace, after, tagged }),
      });
      return () => pagePartOf(part(), after);
    };
    const pagePartOf = (part: HostPart<HostBrowse>, after: string | undefined): PagePart => {
      const { said, answer, error } = part;
      const { host } = said;
      // None of its accounts can go on: nothing of it is left in the position.
      if (error instanceof ListChangedError) return { said, error };
      if (answer === undefined) return { said, error, cursor: after };
      const { remote, cursor } = answer;
      // Its only account was late, or a later search took its turn: it is asked again.
      return several && remote?.status === "superseded"
        ? {
            said: { host, status: "loading", retryAfterMs: LOADING_HOST_RETRY_MS },
            answer,
            cursor,
          }
        : { said: { ...said, remote }, answer, cursor };
    };
    const parts = await readTogether(asked.map(readPart));

    const answers = parts.flatMap(({ answer }) => answer ?? []);
    if (parts.every(({ error }) => error !== undefined)) {
      const failure = parts.find(({ error }) => !(error instanceof ListChangedError));
      throw failure === undefined ? new ListChangedError() : failure.error;
    }
    const [first] = answers;
    const typed = body.q !== undefined && body.q.trim() !== "";
    const cursors = Object.fromEntries(
      parts.flatMap(({ said, cursor }) => (cursor === undefined ? [] : [[said.host, cursor]])),
    );
    return {
      // One server's own order stands.
      rows:
        first !== undefined && answers.length === 1
          ? first.rows
          : sortBrowseRows(
              answers.flatMap(({ rows }) => rows),
              browseSortOf(body.sort),
              typed,
            ),
      total: answers.reduce((sum, { total }) => sum + total, 0),
      ...(answers.some(({ totalExact }) => totalExact === false) ? { totalExact: false } : {}),
      stamps: answers.flatMap(({ stamps }) => stamps),
      sources: answers.flatMap(({ sources }) => sources),
      ...(typed || Object.keys(cursors).length === 0 ? {} : { next: cursors }),
      hosts: parts.map(({ said }) => said),
    };
  };
};
