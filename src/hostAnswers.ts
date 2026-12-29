// What the routes this install answers ask of the hosts it serves. A request that names nothing,
// or changes of several hosts, is answered above them (`installRoutes.ts`): each host answers for
// its own part, through this one interface, and never sees another's.

import type {
  AnswerStamp,
  BrowsePrRow,
  BrowseSource,
  FinderScope,
  PrActivityPayload,
  PrStack,
  RecentPr,
  RemoteSearchState,
  SearchResultPr,
  WhitespaceMode,
} from "@purr/api-types";
import type { PrRef } from "@purr/github-refs";
import type { UsageIdentity } from "@purr/usage-wire";
import { isSameServer, normalizeHost } from "./account/hostProfile.ts";
import type { PrBrowseRequest } from "./browse.ts";
import type { Grace, ReadPart } from "./grace.ts";
import type { HostSlots } from "./hostSlots.ts";
import type { PrIdentities } from "./prIdentity.ts";
import type { PrTextHost } from "./prResolve.ts";
import { describePr, type ChangeDescription, type ChangeId } from "./providers/dispatch.ts";
import type { LocalChanges } from "./localChanges.ts";
import type { AskedPr } from "./providers/github/wireKeys.ts";

/** The identity a window's tab shows a PR as, as the window names it. */
export interface TabHint {
  readonly ref: PrRef;
  readonly identityKey: string;
}

/** What a list over the hosts asks each of its pull requests with, in the host's own spelling. */
export interface HostBrowseRequest extends Omit<PrBrowseRequest, "after"> {
  /**
   * The accounts of this host to ask, by their keys, each of which can act: everyone without it,
   * and nobody when it is empty, for a filter whose accounts that can act are other hosts'.
   */
  readonly identities?: readonly string[];
}

/** One host's part of such a list. */
export interface HostBrowse {
  /** As they go out, each with its host. */
  readonly rows: BrowsePrRow[];
  /** One per stored account; empty while the only one need not be named. */
  readonly sources: BrowseSource[];
  /** Whom the rows were read as, taken before each was asked: every row's accounts are here. */
  readonly stamps: AnswerStamp[];
  readonly total: number;
  readonly totalExact?: false;
  /** Where each account goes on, whatever their number. Absent: nothing more. */
  readonly cursor?: string;
  /** The host's state, as one account's: absent when none was to be asked. */
  readonly remote?: RemoteSearchState;
}

/** One host's part of a search: what its default account found, as it goes out. */
export interface HostSearch {
  readonly prs: readonly SearchResultPr[];
  readonly remote: RemoteSearchState;
  /** Empty when the host was late: nothing of it is here. */
  readonly stamps: readonly AnswerStamp[];
}

/** One host's part of the pull requests opened before, as they go out. */
export interface HostRecents {
  /** The open ones of the folder purr was started in, where that is this host's. */
  readonly cwd: readonly RecentPr[];
  /** Those saved on disk, the last used first. */
  readonly saved: readonly { readonly pr: RecentPr; readonly lastInteractionAt: string }[];
  readonly stamps: readonly AnswerStamp[];
}

/** Whom a host reads each of some PRs as. */
export interface HostReaders {
  /** By the locator each was asked by; without one whose account's key isn't known. */
  readonly as: Readonly<Record<string, string>>;
  /** Those whose account changed since: what was read of them is out, and asked for again. */
  readonly moved: ReadonlySet<string>;
  /** Each account they are read as once. */
  readonly stamps: readonly AnswerStamp[];
}

/** One host, as far as the routes of the install ask it: only of its own PRs and accounts. */
export interface HostAnswers extends PrTextHost {
  /**
   * A tab strip shows `refs`: each is open from now, or for longer. Nothing is said of the host's
   * other PRs: another window may show them, and one no request names any more stops being open
   * after a while.
   */
  noteOpen(refs: PrRef[]): void;
  /**
   * The activity of each PR `asked`, by its locator, as last observed: nothing is asked of the
   * host for it. `active` is the PR the reader looks at, null when it is none of this host's,
   * undefined when the request does not say.
   */
  activity(
    asked: readonly AskedPr[],
    active: PrRef | null | undefined,
  ): Record<string, PrActivityPayload>;
  /**
   * The tab identities of the PRs `asked`, keyed as each was asked for. A tab strip asks, so they
   * are noted as open too (`noteOpen`).
   */
  identity(asked: readonly AskedPr[]): Promise<PrIdentities<PrStack>>;
  /**
   * Whom the PRs `asked` are read as now, each by the account its tab is served by. Asked before
   * `activity` or `identity`, whose answer is stamped with it.
   */
  readAs(asked: readonly AskedPr[]): ReadPart<HostReaders>;
  /**
   * What the default account finds for `query` in `scope`, or, where nothing is typed, what is
   * offered before. Ends with the request's `grace` at the latest, as `loading`, or as signed out
   * where nobody is signed in. A newer `query` of the same scope, or `signal`, takes its turn.
   */
  search(
    query: string,
    scope: FinderScope,
    opts: { readonly grace: Grace; readonly signal: AbortSignal },
  ): Promise<ReadPart<HostSearch | null>>;
  /** The host's pull requests opened before. */
  recents(): Promise<ReadPart<HostRecents | null>>;
  /**
   * After a presence update of `window`: its tabs' identities on this host become `hints` (one
   * that names no identity here counts for nothing), or stay as they are when `hints` is null.
   * Either way what no window shows any more is let go.
   */
  presence(window: string, hints: readonly TabHint[] | null): void;
  /** The whitespace mode went from `before` to `after`: the host's open PRs follow. */
  whitespaceModeChanged(before: WhitespaceMode, after: WhitespaceMode): void;
  /**
   * One page of the host's pull requests: its first, which ends with the request's `grace` at the
   * latest, or the one `after` a cursor it gave, which waits for every account that has more.
   * Fails with `ListChangedError`, as it is asked or as it is put together, for a cursor none of
   * its accounts can go on from. `tagged` names the account also when the host has only one.
   */
  browse(
    request: HostBrowseRequest,
    opts: { readonly grace: Grace; readonly after?: string; readonly tagged: boolean },
  ): Promise<ReadPart<HostBrowse | null>>;
  /** How many accounts the host has, whether they can act or not. */
  accountCount(): number;
  /** Whether the account of this key is one of the host's that can act now. */
  canAct(identityKey: string): boolean;
  /** The host's accounts, as the usage report names them. */
  usageAccounts(): UsageIdentity[];
}

/**
 * The names of the hosts one server serves, normalized. One named twice is refused, in two
 * spellings too: a URL on it would be either's.
 */
export const servedHosts = (names: readonly string[]): ReadonlySet<string> => {
  const served = new Set<string>();
  for (const name of names.map(normalizeHost)) {
    const same = [...served].find((other) => isSameServer(name, other));
    if (same !== undefined) {
      throw new Error(`${name} is served twice${same === name ? "" : `, once as ${same}`}`);
    }
    served.add(name);
  }
  if (served.size === 0) throw new Error("no host is served");
  return served;
};

/**
 * What `ask` answers of `host`, as a list of one. A throw is logged as that `host` could not
 * `what`, and leaves the list empty.
 */
export const askGuarded = <A>(host: string, what: string, ask: () => A): A[] => {
  try {
    return [ask()];
  } catch (error) {
    console.error(`purr: %s could not ${what}`, host, error);
    return [];
  }
};

/** The hosts that are ready, of all that are served. */
type ReadyHosts<T> = Pick<HostSlots<T>, "only" | "ready">;

/**
 * What each host that is ready answers `ask`, in the hosts' order. One host's failure stays its
 * own: of several, a host that throws is logged as one that could not `what`, its answer is left
 * out, and every other host is asked all the same. The only host's failure is the caller's.
 */
export const askEach = <T extends HostAnswers, A>(
  hosts: ReadyHosts<T>,
  what: string,
  ask: (host: T) => A,
): A[] =>
  hosts.only() === undefined
    ? hosts.ready().flatMap((host) => askGuarded(host.host, what, () => ask(host)))
    : hosts.ready().map(ask);

/**
 * Runs `end` for every host that is ready as the server ends. Unlike `askEach`, the only host's
 * failure is logged too: the caller has more to end after it, the PRs' locks among it.
 */
export const endEach = <T extends HostAnswers>(
  hosts: ReadyHosts<T>,
  what: string,
  end: (host: T) => void,
): void => {
  for (const host of hosts.ready()) askGuarded(host.host, what, () => end(host));
};

/**
 * How `id` is served: whether it needs an account, the capabilities it is served (the one
 * answer every ref, session payload, route gate and narrowing reads), and its provider's name.
 * A local change is described by its provider's column (`LocalChanges.describe`); a PR, by its
 * host's descriptor, also while the host loads.
 */
export const describeChangeOn = (
  {
    hosts,
    localChanges,
  }: {
    hosts: Pick<HostSlots, "descriptor" | "only">;
    localChanges: Pick<LocalChanges, "describe">;
  },
  id: ChangeId,
): ChangeDescription =>
  id.kind === "local"
    ? localChanges.describe(id)
    : describePr(hosts.descriptor(id.host).capabilities, { several: hosts.only() === undefined });
