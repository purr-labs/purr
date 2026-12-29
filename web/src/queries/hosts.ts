// The servers purr is configured with, as the page reads them: `GET /api/hosts` holds every one of
// them with its accounts and its connection (`lib/hostRevisions.ts` decides what of an answer is
// taken), and the lists read over several servers are checked here as they arrive.

import { createContext, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import {
  useQuery,
  type DefaultError,
  type Query,
  type QueryKey,
  type UseQueryResult,
} from "@tanstack/react-query";
import type {
  AnswerStamp,
  AuthPayload,
  ConnectivityPayload,
  HostAuthPayload,
  HostEntry,
  HostsPayload,
} from "@purr/api-types";

import { api, hostOfPr, NetworkError } from "../api.ts";
import { accountsOf, type Accounts } from "../lib/accounts.ts";
import {
  accountsFingerprint,
  adoptHosts,
  askedNow,
  currentParts,
  heldHosts,
  hostNamed,
  hasMovedPart,
  hostsFingerprint,
  keptParts,
  severalHosts,
  shareHosts,
  soleHost,
  type HeldHost,
  type HeldHosts,
  type StampedPage,
} from "../lib/hostRevisions.ts";
import { queryClient } from "../queryClient.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { heldHostsKey, hostOfKey, keyPr } from "./keys.ts";

export { hasMovedPart, keptParts, type StampedPage } from "../lib/hostRevisions.ts";

/** How often the connection is asked after, which nothing announces. */
export const CONNECTIVITY_POLL_INTERVAL_MS = 10_000;
/** How often while a sign-in waits for its code, or a server loads. */
const WAITING_POLL_INTERVAL_MS = 1_000;
/** How long an answer serves the views that mount after it: a change is announced. */
const HOSTS_STALE_MS = 5_000;

const waitingInterval = (
  query: Query<HeldHosts, DefaultError, HeldHosts, typeof heldHostsKey>,
): number | false =>
  query.state.data?.hosts.some(
    ({ entry, auth }) => entry.state.phase === "loading" || auth?.device?.state === "pending",
  ) === true
    ? WAITING_POLL_INTERVAL_MS
    : false;

/**
 * Every server and its accounts. The answer is stored by `adoptHosts` as it arrives, so a later
 * one stored meanwhile stands (`shareHosts`). It is the page's own server that answers, so the
 * browser's internet status pauses nothing. Never dropped while the page is open, for the app's
 * root reads it throughout (`PrRevisionProvider`): the accounts' revisions are held nowhere else.
 */
export const hostsQuery = (): QueryDef<HeldHosts, DefaultError, typeof heldHostsKey> =>
  defineQuery({
    class: "live",
    account: "local",
    queryKey: heldHostsKey,
    staleTime: HOSTS_STALE_MS,
    networkMode: "always",
    refetchInterval: waitingInterval,
    structuralSharing: shareHosts,
    queryFn: async ({ signal }) => {
      const asked = askedNow();
      const answer = await api<HostsPayload>("/api/hosts", { signal });
      await adoptHosts(answer, { asked });
      const held = heldHosts();
      if (held === undefined) throw new Error("the servers were forgotten as they were read");
      return held;
    },
  });

/** An observer of the hosts query on the app's own client, which the key builders read too. */
const useHeldHosts = <T>(
  select: (held: HeldHosts) => T,
  options: { enabled?: boolean; refetchInterval?: typeof waitingInterval } = {},
): UseQueryResult<T> => useQuery({ ...hostsQuery(), ...options, select }, queryClient);

const NO_HOSTS: HostEntry[] = [];
const entriesOf = (held: HeldHosts): HostEntry[] => held.hosts.map(({ entry }) => entry);

/** Reactive: every server, as last read; none until the first answer. */
export const useHosts = (): HostEntry[] => useHeldHosts(entriesOf).data ?? NO_HOSTS;

/** Reactive: the server `host` names, or undefined while it isn't known. */
export const useHost = (host: string | undefined): HostEntry | undefined => {
  const select = useCallback(
    (held: HeldHosts) => entriesOf(held).find((entry) => entry.host === host) ?? null,
    [host],
  );
  return useHeldHosts(select).data ?? undefined;
};

/** Reactive: `hostsFingerprint`, for what shows a list over every server; asks for nothing. */
export const useHostsFingerprint = (): string =>
  useHeldHosts(hostsFingerprint, { enabled: false }).data ?? hostsFingerprint();

/** Reactive: `accountsFingerprint`, for what shows a list read as every account; asks for nothing. */
export const useAccountsFingerprint = (): string =>
  useHeldHosts(accountsFingerprint, { enabled: false }).data ?? accountsFingerprint();

const severalFingerprint = (held: HeldHosts): string | null =>
  severalHosts(held) ? hostsFingerprint(held) : null;

/** Reactive: `hostsFingerprint` while there are several servers, null with one; asks for nothing. */
export const useSeveralFingerprint = (): string | null =>
  useHeldHosts(severalFingerprint, { enabled: false }).data ?? null;

/**
 * Reactive: the accounts of the server something is on (`hostNamed`), as it last said them; asks
 * for them. Undefined until they are known.
 */
export const useAuth = (host: string | undefined): { data: AuthPayload | undefined } => {
  const select = useCallback(
    (held: HeldHosts): HostAuthPayload | null => hostNamed(host, held)?.auth ?? null,
    [host],
  );
  return { data: useHeldHosts(select).data ?? undefined };
};

/** Reactive: the name of the server something is on (`hostNamed`), asking for nothing. */
export const useHostName = (host: string | undefined): string | undefined => {
  const select = useCallback(
    (held: HeldHosts) => hostNamed(host, held)?.entry.host ?? null,
    [host],
  );
  return useHeldHosts(select, { enabled: false }).data ?? undefined;
};

/** Reactive: every server's accounts (`accountsOf`), asking for nothing; null while not known. */
export const useAccounts = (): Accounts | null =>
  useHeldHosts(accountsOf, { enabled: false }).data ?? null;

/**
 * Every server's accounts (`useAccounts`), observed once by `PrRevisionProvider` at the app's root
 * and handed to repeated rows, so a row adds no observer of its own. `undefined` outside it.
 */
export const AccountsContext = createContext<Accounts | null | undefined>(undefined);

/** Picks a server for a view, given the one it is on (null for none). */
type HostChoice = (held: HeldHosts, shown: string | null) => string | null;

/**
 * Reactive: the server `choose` picks, told which one the view is on, so what is typed there for
 * one server is never sent to another that is ready later. A ref and not state: keeping it is no
 * render of its own.
 */
const useChosenHost = (choose: HostChoice, options: { enabled?: boolean } = {}): string | null => {
  const shown = useRef<string | null>(null);
  const select = useCallback((held: HeldHosts) => choose(held, shown.current), [choose]);
  const host = useHeldHosts(select, options).data ?? null;
  useLayoutEffect(() => {
    shown.current = host;
  }, [host]);
  return host;
};

// The views of no change say no server until Settings has a section for each: the first listed
// that is ready stands for them all.
const accountsHost: HostChoice = (held, shown) => {
  const on =
    soleHost(held) ??
    held.hosts.find(({ entry }) => entry.host === shown) ??
    held.hosts.find(({ entry }) => entry.state.phase === "ready");
  return on?.entry.host ?? null;
};
const firstAccountsHost = (held: HeldHosts): string | null => accountsHost(held, null);

/**
 * Reactive: the server the views of no change are about, asking for nothing; undefined while none
 * is known. Moves to an earlier one that becomes ready: a view with a form takes `useSettingsHost`.
 */
export const useAccountsHost = (): string | undefined =>
  useHeldHosts(firstAccountsHost, { enabled: false }).data ?? undefined;

/** `useAccountsHost` for Settings, which stays on the server it opened on while that is listed. */
export const useSettingsHost = (): string | undefined =>
  useChosenHost(accountsHost, { enabled: false }) ?? undefined;

const signedOutHost: HostChoice = (held, shown) => {
  const only = soleHost(held);
  if (only !== null) return only.auth?.state === "signed-out" ? only.entry.host : null;
  // One that hasn't said its accounts yet may have some; one that failed before it did has none.
  const canAct = ({ entry, auth }: HeldHost): boolean =>
    auth === null
      ? entry.state.phase !== "failed"
      : auth.state !== "signed-out" || auth.anyCanAct === true;
  if (held.hosts.some(canAct)) return null;
  const said = held.hosts.filter(({ auth }) => auth !== null);
  const to =
    said.find(({ entry }) => entry.host === shown) ??
    said.find(({ entry }) => entry.state.phase === "ready") ??
    said[0];
  return to?.entry.host ?? null;
};
const firstSignedOutHost = (held: HeldHosts): string | null => signedOutHost(held, null);

/**
 * Reactive: once no server has an account that can act, the one a sign-in from no PR is to; null
 * while one has, or may. The only server is signed out as its default account is.
 */
export const useSignedOutHost = (): string | null => useHeldHosts(firstSignedOutHost).data ?? null;

/** `useSignedOutHost` for the sign-in itself, which stays with the server it was opened for. */
export const useSignInHost = (): string | null => useChosenHost(signedOutHost);

const connectionInterval: typeof waitingInterval = (query) =>
  waitingInterval(query) || CONNECTIVITY_POLL_INTERVAL_MS;

/** One server's connection, as it last said it; null until it first does. */
export interface HostConnection {
  readonly host: string;
  readonly connectivity: ConnectivityPayload | null;
}
const NO_CONNECTIONS: readonly HostConnection[] = [];
const connectionsOf = (held: HeldHosts): readonly HostConnection[] =>
  held.hosts.map(({ entry, connectivity }) => ({ host: entry.host, connectivity }));

/**
 * Reactive: every server's connection, polled: neither it nor how many comments wait to be sent
 * is announced. A server that loads again keeps what it last said.
 */
export const useConnections = (): readonly HostConnection[] =>
  useHeldHosts(connectionsOf, { refetchInterval: connectionInterval }).data ?? NO_CONNECTIONS;

/** Reactive: whether the server something is on (`hostNamed`) is reached, true until it says. */
export const useHostOnline = (host: string | undefined): boolean => {
  const select = useCallback(
    (held: HeldHosts) => hostNamed(host, held)?.connectivity?.online !== false,
    [host],
  );
  return useHeldHosts(select, { refetchInterval: connectionInterval }).data ?? true;
};

/** Reads every server again where a view shows them; else the next view does. */
export const rereadHosts = (): void => {
  void queryClient.invalidateQueries({ queryKey: heldHostsKey });
};

const REREAD_BACKOFF_MS = [500, 1000, 2000, 5000];
const REREAD_RETRIES = 5;

/** One read of one server, whose answer goes to the hosts query: nothing is kept of it here. */
const hostRereadQuery = (host: string) => ({
  ...defineQuery({
    class: "on-demand",
    account: "local",
    queryKey: ["global", "host-reread", host] as const,
    gcTime: 0,
    networkMode: "always",
    queryFn: async () => {
      const asked = askedNow();
      const answer = await api<HostsPayload>(`/api/hosts/${encodeURIComponent(host)}`);
      await adoptHosts(answer, { only: host, asked });
      return null;
    },
  }),
  // Requests of this server wait for it, so purr restarting is waited out.
  retry: (failures: number, error: Error): boolean =>
    error instanceof NetworkError && failures < REREAD_RETRIES,
  retryDelay: (failures: number): number =>
    REREAD_BACKOFF_MS[Math.min(failures, REREAD_BACKOFF_MS.length - 1)]!,
});

/** Reads one server's accounts again and resolves once they are held; a read under way is joined. */
export const rereadHost = async (host: string): Promise<void> => {
  await queryClient.fetchQuery(hostRereadQuery(host));
};

/** The re-read of `host` under way, which its requests wait for; null when there is none. */
export const rereadUnderWay = (host: string): Promise<void> | null => {
  const state = queryClient.getQueryState(hostRereadQuery(host).queryKey);
  return state === undefined || state.fetchStatus === "idle" ? null : rereadHost(host);
};

/**
 * Reads one server's accounts after something changed them: a read under way was sent before, so
 * it isn't joined but waited for.
 */
export const rereadHostAfterChange = async (host: string): Promise<void> => {
  await rereadUnderWay(host)?.catch(() => {});
  await rereadHost(host);
};

/** What a list query holds: its page, and the accounts that had moved when it was asked again. */
export type HeldPage<P> = P & { readonly askedAgainFor?: string };

const movedStamps = (stamps: readonly AnswerStamp[], stale: readonly string[]): string =>
  JSON.stringify([accountsFingerprint(), stamps.filter(({ host }) => stale.includes(host))]);

/**
 * Reads a list over every server for `key`, and keeps of it only what is still as it was read. The
 * servers whose accounts moved are read again, then the list, once: when it is held with the same
 * accounts moved already, that has been done, and the next poll asks.
 */
export const readParts = async <
  R extends { host?: string; as?: string[] },
  P extends StampedPage<R>,
>(
  key: QueryKey,
  read: () => Promise<P>,
): Promise<HeldPage<P>> => {
  const page = await read();
  const { stale } = currentParts(page.rows, page.stamps);
  if (stale.length === 0) return page;
  const askedAgainFor = movedStamps(page.stamps, stale);
  if (queryClient.getQueryData<HeldPage<P>>(key)?.askedAgainFor === askedAgainFor) {
    return { ...keptParts(page), askedAgainFor };
  }
  // The answer may be the one ahead, and the page what is behind: once the page has learned the
  // accounts, the answer is taken. A read under way may teach it that already, as when several
  // lists are the first to be read as an account.
  const staleNow = (): string[] => currentParts(page.rows, page.stamps).stale;
  await Promise.allSettled(
    stale.map(async (host) => {
      await rereadUnderWay(host)?.catch(() => {});
      if (staleNow().includes(host)) await rereadHost(host);
    }),
  );
  const again = staleNow().length === 0 ? page : await read();
  const { stale: still } = currentParts(again.rows, again.stamps);
  if (still.length === 0) return again;
  return { ...keptParts(again), askedAgainFor: movedStamps(again.stamps, still) };
};

/**
 * What a list over every server shows until `key`'s own answer arrives: `shown`, what its view had
 * until now, or else the same list as it was last read, with the rows that still hold
 * (`keptParts`). Nothing when none does: it would read as an empty list.
 */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- callers name the page the list's key holds
export const previousParts = <P extends StampedPage<{ host?: string; as?: string[] }>>(
  key: QueryKey,
  shown?: P,
): P | undefined => {
  const page = shown ?? lastRead<P>(key);
  if (page === undefined) return undefined;
  const kept = keptParts(page);
  return kept.rows.length === 0 && hasMovedPart(page) ? undefined : kept;
};

const revisionsOf = (held: HeldHosts): (string | null)[][] =>
  held.hosts.map(({ revision, auth }) => [
    revision,
    ...(auth?.identities ?? []).map((identity) => identity.revision),
  ]);

/**
 * Reactive: `previousParts` for a query's `placeholderData`, another function once any account has
 * moved. What stands in is in no query, so `dropMovedParts` doesn't reach it, and the list's key
 * goes by the default accounts alone: a new function has TanStack work it out again, which asks
 * for nothing. It goes by the revisions themselves, for `accountsFingerprint` leaves out those of
 * accounts that still load. The dashboard doesn't need it: its key moves with every account it
 * has rows of.
 */
export const usePreviousParts = (): typeof previousParts => {
  const revisions = useHeldHosts(revisionsOf, { enabled: false }).data;
  return useMemo(
    (): typeof previousParts => (key, shown) => previousParts(key, shown),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `previousParts` reads the accounts itself
    [revisions],
  );
};

/**
 * What `last` has of the servers `absent`, which gave nothing in `page`: a server that is late or
 * failing is out of date, not gone. Each account is stamped once: `page` may name one itself that
 * is late, and where that one has moved since, what its server was last read with is out.
 */
export const lastPartsOf = <R extends { host?: string }>(
  page: Pick<StampedPage<R>, "stamps">,
  last: StampedPage<R>,
  absent: readonly string[],
): { hosts: ReadonlySet<string>; rows: R[]; stamps: AnswerStamp[] } => {
  const stampedNow = ({ host, identityKey }: AnswerStamp): AnswerStamp | undefined =>
    page.stamps.find((stamp) => stamp.host === host && stamp.identityKey === identityKey);
  const stamps = last.stamps.filter(({ host }) => absent.includes(host));
  const moved = new Set(
    stamps
      .filter((stamp) => (stampedNow(stamp) ?? stamp).revision !== stamp.revision)
      .map(({ host }) => host),
  );
  const hosts = new Set(stamps.map(({ host }) => host).filter((host) => !moved.has(host)));
  return {
    hosts,
    rows: last.rows.filter(({ host }) => host !== undefined && hosts.has(host)),
    stamps: stamps.filter((stamp) => hosts.has(stamp.host) && stampedNow(stamp) === undefined),
  };
};

/**
 * `readParts` for a list whose query is all that holds it: of `asked`, the servers a page is of,
 * each that gave nothing keeps what this very list last had of it.
 */
export const readKeepingParts = async <
  R extends { host?: string; as?: string[] },
  P extends StampedPage<R>,
>(
  key: QueryKey,
  read: () => Promise<P>,
  asked: (page: P) => readonly { host: string }[],
): Promise<HeldPage<P>> => {
  const page = await readParts<R, P>(key, read);
  const absent = asked(page)
    .map(({ host }) => host)
    .filter((host) => !page.stamps.some((stamp) => stamp.host === host));
  const last = absent.length === 0 ? undefined : previousParts<P>(key);
  if (last === undefined) return page;
  const { rows, stamps } = lastPartsOf<R>(page, last, absent);
  return { ...page, rows: [...page.rows, ...rows], stamps: [...page.stamps, ...stamps] };
};

/** The latest answer held to the list `key` names, whatever the accounts were. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- as `previousParts`
const lastRead = <P>(key: QueryKey): P | undefined => {
  const [kind, , ...area] = key;
  const [latest] = queryClient
    .getQueryCache()
    .findAll({
      queryKey: [kind],
      predicate: ({ queryKey, state }) =>
        state.data !== undefined && JSON.stringify(queryKey.slice(2)) === JSON.stringify(area),
    })
    .toSorted((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the same list's own answer
  return latest?.state.data as P | undefined;
};

/**
 * Whether a key outside any PR is `host`'s: one of its own, or one that names no server while it
 * is the only one. The lists over every server are no one's: their rows are checked by account.
 */
export const keyIsOfHost = (
  key: readonly unknown[] | undefined,
  host: string | undefined,
): boolean => {
  if (key?.[0] === "hosts") return false;
  const named = key === undefined ? null : hostOfKey(key);
  return named === null ? soleHost()?.entry.host === host : named === host;
};

/** Whether an answer has something of `host`'s: its own, one of its PRs', or a list over them all. */
export const hasPartOfHost = (key: QueryKey, host: string): boolean => {
  const pr = keyPr(key);
  if (pr !== null) return hostOfPr(pr) === host;
  return key[0] === "hosts" || keyIsOfHost(key, host);
};

/** Reads again what waited for `hosts` to be reached (`recoverOnReconnect`), and nothing else. */
export const refetchReconnected = (hosts: readonly string[]): void => {
  if (hosts.length === 0) return;
  void queryClient.invalidateQueries({
    predicate: ({ meta, queryKey }) =>
      meta?.recoverOnReconnect === true && hosts.some((host) => hasPartOfHost(queryKey, host)),
  });
};
