// What the routes this install answers ask of the hosts it serves. A request that names nothing,
// or changes of several hosts, is answered above them (`installRoutes.ts`): each host answers for
// its own part, through this one interface, and never sees another's.

import type { PrActivityPayload, PrIdentitiesPayload, WhitespaceMode } from "@purr/api-types";
import type { PrRef } from "@purr/github-refs";
import type { UsageIdentity } from "@purr/usage-wire";
import { isSameServer, normalizeHost } from "./account/hostProfile.ts";
import type { HostSlots } from "./hostSlots.ts";
import type { PrTextHost } from "./prResolve.ts";
import { describePr, type ChangeDescription, type ChangeId } from "./providers/dispatch.ts";
import type { LocalChanges } from "./localChanges.ts";
import type { AskedPr } from "./providers/github/wireKeys.ts";

/** The identity a window's tab shows a PR as, as the window names it. */
export interface TabHint {
  readonly ref: PrRef;
  readonly identityKey: string;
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
  identity(asked: readonly AskedPr[]): Promise<PrIdentitiesPayload>;
  /**
   * After a presence update of `window`: its tabs' identities on this host become `hints` (one
   * that names no identity here counts for nothing), or stay as they are when `hints` is null.
   * Either way what no window shows any more is let go.
   */
  presence(window: string, hints: readonly TabHint[] | null): void;
  /** The whitespace mode went from `before` to `after`: the host's open PRs follow. */
  whitespaceModeChanged(before: WhitespaceMode, after: WhitespaceMode): void;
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
  }: { hosts: Pick<HostSlots, "descriptor">; localChanges: Pick<LocalChanges, "describe"> },
  id: ChangeId,
): ChangeDescription =>
  id.kind === "local"
    ? localChanges.describe(id)
    : describePr(hosts.descriptor(id.host).capabilities);
