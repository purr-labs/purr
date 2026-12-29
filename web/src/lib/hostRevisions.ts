// What the page knows of each server purr is configured with, and of its accounts: the answer of
// `GET /api/hosts`, held by its query (`queries/hosts.ts`) and nowhere else. Everything here reads
// that query's data or, in `adoptHosts` alone, writes it from an answer.
//
// An account's revision is unique across servers and server processes, so whether an answer is
// still an account's is one `===`.

import { hashKey, replaceEqualDeep } from "@tanstack/react-query";
import type {
  AnswerStamp,
  ConnectivityPayload,
  HostAuthPayload,
  HostEntry,
  HostsPayload,
} from "@purr/api-types";

import { queryClient } from "../queryClient.ts";
import { heldHostsKey } from "../queries/keys.ts";

/** One server as the page holds it. */
export interface HeldHost {
  readonly entry: HostEntry;
  /** The number of the answer `entry` is from (`HostsPayload.seq`). */
  readonly seq: number;
  /** Its accounts as it last said them: they stand while it loads again. Null until it first does. */
  readonly auth: HostAuthPayload | null;
  /** Its connection as it last said it, kept as `auth` is. */
  readonly connectivity: ConnectivityPayload | null;
  /** Its default account's revision; null while not known yet. */
  readonly revision: string | null;
  /** The default account's revision before `revision`; null until it changes. */
  readonly previousRevision: string | null;
}

/** What the hosts query holds. */
export interface HeldHosts {
  /** Raised by every change, so of two of these the later one is known (`shareHosts`). */
  readonly version: number;
  /** The server process the numbers are of (`HostsPayload.bootId`): another one's say nothing here. */
  readonly process: string | null;
  /** The number of the answer the list of servers is from. */
  readonly seq: number;
  readonly hosts: readonly HeldHost[];
}

const NONE_HELD: HeldHosts = { version: 0, process: null, seq: -1, hosts: [] };

/** `heldHostsKey`'s hash, spelled here because the two modules import each other. */
const heldHostsHash = hashKey(["global", "hosts"]);

/** What is held of every server; undefined until the first answer. */
export const heldHosts = (): HeldHosts | undefined => {
  const data = queryClient.getQueryCache().get(heldHostsHash)?.state.data;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hosts query holds nothing else
  return data as HeldHosts | undefined;
};

const isHeldHosts = (data: unknown): data is HeldHosts =>
  typeof data === "object" && data !== null && "version" in data && "hosts" in data;

/**
 * The hosts query's `structuralSharing`: of two states of the servers the one that came later,
 * whichever is stored last; anything an observer selects from one is shared as usual.
 */
export const shareHosts = (stored: unknown, answered: unknown): unknown => {
  if (!isHeldHosts(answered)) return replaceEqualDeep(stored, answered);
  return isHeldHosts(stored) && stored.version >= answered.version ? stored : answered;
};

const heldHost = (host: string): HeldHost | undefined =>
  heldHosts()?.hosts.find((held) => held.entry.host === host);

/** The revision of `host`'s default account, which its routes answer as; null while not known. */
export const defaultRevisionOf = (host: string): string | null => heldHost(host)?.revision ?? null;

/** The revision `host`'s default account had before the present one; null until it changes. */
export const previousDefaultRevisionOf = (host: string): string | null =>
  heldHost(host)?.previousRevision ?? null;

/** The revision of one of `host`'s accounts; null when it isn't known, was never read as or is gone. */
export const revisionOf = (host: string, identityKey: string): string | null =>
  heldHost(host)?.auth?.identities.find((identity) => identity.identityKey === identityKey)
    ?.revision ?? null;

/** The only server held; null while none is, or when there are several. */
export const soleHost = (held: HeldHosts | undefined = heldHosts()): HeldHost | null =>
  held?.hosts.length === 1 ? (held.hosts[0] ?? null) : null;

/** Whether there are several servers listed, ready or not, so that what names none is of any. */
export const severalHosts = (held: HeldHosts | undefined = heldHosts()): boolean =>
  (held?.hosts.length ?? 0) > 1;

/** Whether some server has two or more stored accounts, so that a PR has a choice of them. */
export const severalAccounts = (held: HeldHosts | undefined = heldHosts()): boolean =>
  held?.hosts.some(({ auth }) => (auth?.identities.length ?? 0) > 1) === true;

/**
 * The server of something that names `host`: the one it names, or the only one when it names none.
 * Null when that isn't listed or nothing says, which is never guessed.
 */
export const hostNamed = (
  host: string | undefined,
  held: HeldHosts | undefined = heldHosts(),
): HeldHost | null =>
  host === undefined
    ? soleHost(held)
    : (held?.hosts.find(({ entry }) => entry.host === host) ?? null);

/**
 * What the answers over several servers are found by: every server's name, phase and default
 * account. A cache-key part, not a check: `currentParts` is the check. Another account's change
 * leaves it as it is, and `dropMovedParts` has what was read as that account read again.
 */
export const hostsFingerprint = (held: HeldHosts | undefined = heldHosts()): string =>
  JSON.stringify(
    (held?.hosts ?? []).map(({ entry, revision }) => [entry.host, entry.state.phase, revision]),
  );

/**
 * `hostsFingerprint` for a list read as every account: it goes by all of their revisions, each
 * from when its account has loaded, for only then has it rows to give.
 */
export const accountsFingerprint = (held: HeldHosts | undefined = heldHosts()): string =>
  JSON.stringify(
    (held?.hosts ?? []).map(({ entry, revision, auth }) => [
      entry.host,
      entry.state.phase,
      revision,
      (auth?.identities ?? []).map((identity) => [
        identity.identityKey,
        identity.loading === true ? null : identity.revision,
      ]),
    ]),
  );

type RevisionListener = (host: string) => void | Promise<void>;
// oxlint-disable-next-line purr/no-adhoc-state -- signal: who resets a server's queries, no state
const revisionListeners = new Set<RevisionListener>();
// oxlint-disable-next-line purr/no-adhoc-state -- signal: who re-reads a server's revision, no state
const revisionObservers = new Set<(moved: readonly string[]) => void>();

/**
 * Tells `listener` which servers' default accounts changed, as they do and before those servers'
 * queries reset.
 */
export const subscribeAccountRevision = (
  listener: (moved: readonly string[]) => void,
): (() => void) => {
  revisionObservers.add(listener);
  return () => revisionObservers.delete(listener);
};

/**
 * Runs `listener` with a server whose default account changed, and has the answer that said so
 * wait for it. An account known for the first time is no change.
 */
export const onAccountRevisionChange = (listener: RevisionListener): (() => void) => {
  revisionListeners.add(listener);
  return () => {
    revisionListeners.delete(listener);
  };
};

/** A page of rows read as several accounts, with who they were read as. */
export interface StampedPage<R> {
  readonly rows: readonly R[];
  readonly stamps: readonly AnswerStamp[];
}

interface Part {
  readonly host?: string;
  readonly as?: readonly string[];
}

/**
 * Whether a stamp is still its account's. A server's default account may not be listed among its
 * accounts yet, or have no key, so its own revision counts too: a revision is one account's alone.
 */
const holdsStamp = ({ host, identityKey, revision }: AnswerStamp): boolean =>
  (identityKey !== null && revisionOf(host, identityKey) === revision) ||
  defaultRevisionOf(host) === revision;

/**
 * The rows whose accounts are all the ones they were read as, and the servers to ask again: those
 * an account has moved of, or a row was dropped for. A row merged from several accounts is dropped
 * with any one of them, for the merge kept one account's fields. A row that names no account goes
 * by its server's stamp; one on no server stays.
 */
export const currentParts = <R extends Part>(
  rows: readonly R[],
  stamps: readonly AnswerStamp[],
): { rows: R[]; stale: string[] } => {
  const stale = new Set<string>();
  const current = new Map<string, Map<string | null, boolean>>();
  for (const stamp of stamps) {
    const { host, identityKey } = stamp;
    const holds = holdsStamp(stamp);
    if (!holds) stale.add(host);
    const accounts = current.get(host) ?? new Map<string | null, boolean>();
    current.set(host, accounts.set(identityKey, holds));
  }
  const kept = rows.filter(({ host, as }) => {
    if (host === undefined) return true;
    const accounts = current.get(host);
    const readAs = as === undefined || as.length === 0 ? [...(accounts?.keys() ?? [])] : as;
    const holds = readAs.length > 0 && readAs.every((key) => accounts?.get(key) === true);
    if (!holds) stale.add(host);
    return holds;
  });
  return { rows: kept, stale: [...stale] };
};

const isStampedPage = (data: unknown): data is StampedPage<Part> =>
  typeof data === "object" &&
  data !== null &&
  "rows" in data &&
  Array.isArray(data.rows) &&
  "stamps" in data &&
  Array.isArray(data.stamps);

/** `page` with the rows that still hold: the very same page when all do. */
export const keptParts = <P extends StampedPage<Part>>(page: P): P => {
  const { rows } = currentParts(page.rows, page.stamps);
  return rows.length === page.rows.length ? page : { ...page, rows };
};

/** Whether an account moved that `page` was read as, so that its rows, or its cursors, are no more. */
export const hasMovedPart = ({ rows, stamps }: StampedPage<Part>): boolean =>
  currentParts(rows, stamps).stale.length > 0;

/**
 * Drops the rows of accounts that moved from every page the cache holds, shown or not, and has
 * each page that lost some read again: at once where it is shown, else as it next is. One whose
 * key moved too is shown no more, for its view asks for the new key's.
 */
const dropMovedParts = (): void => {
  const fingerprint = hostsFingerprint();
  for (const query of queryClient.getQueryCache().findAll({ queryKey: ["hosts"] })) {
    const page = query.state.data;
    if (!isStampedPage(page)) continue;
    const kept = keptParts(page);
    if (kept === page) continue;
    queryClient.setQueryData(query.queryKey, kept, { updatedAt: query.state.dataUpdatedAt });
    const refetchType = query.queryKey[1] === fingerprint ? "active" : "none";
    // A read under way is checked as it arrives, and may be the one that told of the change.
    void queryClient.invalidateQueries(
      { queryKey: query.queryKey, exact: true, refetchType },
      { cancelRefetch: false },
    );
  }
};

/**
 * Holds `next`, then does what follows from what moved. Answers go through `adoptHosts`, which
 * decides what of them is taken.
 */
export const holdHosts = async (next: Omit<HeldHosts, "version">): Promise<void> => {
  const held = heldHosts() ?? NONE_HELD;
  const hosts = replaceEqualDeep(held.hosts, next.hosts);
  const sameList = hosts === held.hosts && next.seq === held.seq && next.process === held.process;
  if (sameList && held !== NONE_HELD) return;
  queryClient.setQueryData<HeldHosts>(heldHostsKey, {
    ...next,
    hosts,
    version: held.version + 1,
  });
  dropMovedParts();
  const moved = held.hosts.filter(
    ({ entry, revision }) => revision !== null && defaultRevisionOf(entry.host) !== revision,
  );
  if (moved.length === 0) return;
  const movedHosts = moved.map(({ entry }) => entry.host);
  for (const observer of revisionObservers) observer(movedHosts);
  for (const host of movedHosts) {
    for (const listener of revisionListeners) await listener(host);
  }
};

/**
 * The server processes the page has met (`HostsPayload.bootId`), each later than those before it:
 * the last is the live one, and the others are gone.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: a restart is known before any answer of the new process, and an answer names a process, not whether it is gone
const processes: string[] = [];

export const resetProcessesForTests = (): void => {
  processes.length = 0;
};

/** The process a read of the servers goes to, as it is sent; null before any was met. */
export const askedNow = (): string | null => processes.at(-1) ?? null;

/** The event stream opens on `bootId`: whatever answered before, that is the live process. */
export const processAnnounced = (bootId: string): void => {
  if (processes.at(-1) === bootId) return;
  const known = processes.indexOf(bootId);
  if (known !== -1) processes.splice(known, 1);
  processes.push(bootId);
};

/**
 * Whether an answer of `bootId` to a read that went to `asked` is the live process's. One not met
 * yet came after the process that was live as it was asked, so it is live now, unless another one
 * was met meanwhile: then nothing says which is the later. It is taken for gone, as whatever else it
 * answers on the connection it left open would be, until the event stream says which is live.
 */
const isLive = (bootId: string, asked: string | null): boolean => {
  const live = askedNow();
  if (bootId === live) return true;
  if (processes.includes(bootId)) return false;
  if (asked === live) processes.push(bootId);
  else processes.unshift(bootId);
  return asked === live;
};

/** `entry` as held from now on; what a server that isn't ready doesn't say stays as it was. */
const heldFrom = (entry: HostEntry, seq: number, prior: HeldHost | undefined): HeldHost => {
  const ready = entry.state.phase === "ready" ? entry.state : null;
  const known = prior?.revision ?? null;
  const revision = ready?.auth.revision ?? known;
  return {
    entry,
    seq,
    auth: ready?.auth ?? prior?.auth ?? null,
    connectivity: ready?.connectivity ?? prior?.connectivity ?? null,
    revision,
    previousRevision:
      known !== null && known !== revision ? known : (prior?.previousRevision ?? null),
  };
};

/**
 * Takes an answer about the servers, resolving once everything a changed account resets is reset.
 * The only writer of what the page holds of them. Of two answers of one server process the one with
 * the higher number is the later, server by server, and an earlier one changes nothing; nor does
 * any of a process that is gone. `only` names the server a `GET /api/hosts/<host>` answer is
 * about, which says nothing of the others. `asked` is `askedNow()` from when the read was sent.
 *
 * Whether the answer is of the live process, still so once all is reset: whatever else one says that
 * isn't, is not to be taken either.
 */
export const adoptHosts = async (
  answer: HostsPayload,
  { only, asked = askedNow() }: { only?: string; asked?: string | null } = {},
): Promise<boolean> => {
  if (!isLive(answer.bootId, asked)) return false;
  await holdAnswer(answer, only);
  return answer.bootId === askedNow();
};

/** Holds what is later than held of an answer of the live process (`adoptHosts`). */
const holdAnswer = (answer: HostsPayload, only: string | undefined): Promise<void> => {
  const held = heldHosts() ?? NONE_HELD;
  const process = answer.bootId;
  // Another process counts from the start again.
  const { hosts, seq } =
    process === held.process
      ? held
      : { hosts: held.hosts.map((host) => ({ ...host, seq: -1 })), seq: -1 };
  const taken = (entry: HostEntry): HeldHost => {
    const prior = hosts.find((host) => host.entry.host === entry.host);
    return prior !== undefined && answer.seq < prior.seq
      ? prior
      : heldFrom(entry, answer.seq, prior);
  };
  // Which servers there are, only a list says, and only one that isn't older than the held one.
  if (only === undefined && answer.seq >= seq) {
    return holdHosts({ process, seq: answer.seq, hosts: answer.hosts.map(taken) });
  }
  // Before any list, an answer about one server doesn't say that there is no other.
  if (held === NONE_HELD) return Promise.resolve();
  const said = new Map(answer.hosts.map((entry) => [entry.host, entry]));
  return holdHosts({
    process,
    seq,
    hosts: hosts.map((host) => {
      const entry = said.get(host.entry.host);
      return entry === undefined ? host : taken(entry);
    }),
  });
};

/**
 * Takes `revision` from an answer of `host`'s own as its default account's, when none is known
 * yet: a server that was still loading when it was last read. Resets nothing. Whether it was taken.
 */
export const learnRevision = (host: string, revision: string): boolean => {
  const held = heldHosts();
  if (held === undefined || heldHost(host)?.revision !== null) return false;
  const hosts = held.hosts.map((known) =>
    known.entry.host === host ? { ...known, revision } : known,
  );
  void holdHosts({ ...held, hosts });
  return true;
};
