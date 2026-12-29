// The routes this install answers whoever hosts the changes: its settings, tabs, storage and
// usage report, its windows' events and presence, and the lists that name changes of any host. A
// list is split by host, each host asked once for its own part (`HostAnswers`), and the parts put
// together here; a local change's part comes from `localChanges`. Nothing here reaches an account,
// session or client: what is made with them is not in reach, by the types of `InstallDeps`.

import {
  type GcResult,
  type ListedChange,
  type ListsActivityPayload,
  type ListsBrowsePayload,
  type ListsIdentityBody,
  type ListHost,
  type ListsIdentityPayload,
  type ListsRecentPayload,
  type ListsSearchPayload,
  type OpenPrResult,
  type PrActivityPayload,
  type PrIdentity,
  type PrResolveBody,
  type PrResolveResult,
  type PresenceBody,
  type ScopeResolveBody,
  type ScopeResolveResult,
  type StoragePayload,
  type StoragePolicy,
  type ThemePref,
  type TypedUnder,
  type UiStateGlobalResult,
  type UiStatePayload,
  type UiStateSessionResult,
  type UsagePayload,
  type WhitespaceModePayload,
  isHeaderSafeId,
  isThemePref,
} from "@purr/api-types";
import { canonicalPrRef, isOnOrigin, isUrlShaped, parseGithubLink } from "@purr/github-refs";
import { mermaidFrameHeaders } from "@purr/mermaid-frame";

import { normalizeHost } from "./account/hostProfile.ts";
import { PERMISSIONS_POLICY } from "./artifacts/frame.ts";
import { BROWSE_FANOUT_GRACE_MS } from "./browseMerged.ts";
import type { EventBroker } from "./events.ts";
import { createGrace, LATE_RETRY_MS } from "./grace.ts";
import {
  askEach,
  askGuarded,
  describeChangeOn,
  type HostReaders,
  type TabHint,
} from "./hostAnswers.ts";
import { readHostPart } from "./hostParts.ts";
import type { HostSlots } from "./hostSlots.ts";
import type { RouteHandler } from "./http.ts";
import { NotOwnerError } from "./ledger.ts";
import type { LocalChanges } from "./localChanges.ts";
import { asListsBrowseBody, asListsSearchBody, createLists } from "./mergedLists.ts";
import type { createMermaidFrameDocument } from "./mermaidFrameRoute.ts";
import { OwnedElsewhereError, OwnerBudgetError, type PrOwners } from "./prOwners.ts";
import {
  locatedPrText,
  parsePrText,
  prTextSubject,
  resolvePrText,
  wiredPrText,
  type PrTextHost,
} from "./prResolve.ts";
import {
  ChangeRefusedError,
  changeKey,
  LocalProviderError,
  resolveClassified,
  servedWithoutAccount,
  wireRef,
  wireRefOrNull,
  type ChangeDispatch,
  type ChangeId,
  type GitHubChangeId,
  type WireRef,
} from "./providers/dispatch.ts";
import type { OpenChanges } from "./ai/openChanges.ts";
import { refFromLegacyKey } from "./providers/github/prKeys.ts";
import type { AskedPr } from "./providers/github/wireKeys.ts";
import { LocalSessionStaleError } from "./providers/localSessions.ts";
import {
  isRecord,
  requireBoolean,
  requireNumber,
  requireString,
  requireStringArray,
} from "./routeReads.ts";
import { BadRequest } from "./scope.ts";
import { requestedScope, resolveScope } from "./scopes.ts";
import {
  HISTORY_POLICIES,
  isHistoryPolicy,
  loadPolicy,
  StorageDisabledError,
  type CleanUpOptions,
  type StorageJanitor,
} from "./storage.ts";
import * as uiStateStore from "./uiState.ts";
import { getUsagePayload, readReported, recordDisclosure, setOptOut } from "./usage.ts";
import { currentWhitespaceMode, isWhitespaceMode, setWhitespaceMode } from "./whitespaceMode.ts";

/**
 * A durable-UI-state patch body. Validation (shape, key names, size caps) lives
 * in src/uiState.ts so it is testable without HTTP; this maps its refusal to the
 * same 400 every other malformed body gets.
 */
export const asUiStatePatch = (body: unknown): uiStateStore.PatchCheck & { ok: true } => {
  const checked = uiStateStore.validatePatch(body);
  // Only a FATAL problem 400s — a non-object body, or one over the whole-patch
  // caps. Individual bad keys ride along in `checked.rejected` and are reported
  // to the client without costing their siblings (see `validatePatch`).
  if (!checked.ok) throw new BadRequest(checked.error);
  return checked;
};

const asWhitespaceModeBody = (body: unknown): WhitespaceModePayload => {
  if (!isRecord(body) || !isWhitespaceMode(body.mode)) {
    throw new BadRequest('mode must be "shown" or "hidden"');
  }
  return { mode: body.mode };
};

/** The `rejected` map for a response, omitted entirely when nothing was refused. */
export const rejectedKeys = (
  ...maps: readonly Record<string, string>[]
): { rejected?: Record<string, string> } => {
  const rejected: Record<string, string> = {};
  for (const map of maps) for (const [key, reason] of Object.entries(map)) rejected[key] = reason;
  return Object.keys(rejected).length === 0 ? {} : { rejected };
};

/** The most distinct keys ONE strip-wide request will serve — the tabs' activity
 * and their titles share it, for the same "the strip is user-driven, but nothing
 * stops a hand-edited query string" reasoning (see the activity route's own doc). The
 * client caps its restored strip at `MAX_RESTORED_TABS` (50), so a real strip
 * never reaches this. */
export const MAX_PR_KEYS = 64;

/**
 * The `?prs=<locator,locator,…>` of `GET /api/lists/activity`: each entry is a tab's locator, so a
 * response entry says the locator that was sent, with no parsing on the client.
 *
 * Deduplicated in request order and capped at `MAX_PR_KEYS`: entries past the cap are DROPPED
 * rather than 400'd (a hand-edited or buggy query string should still get an answer for the
 * strip's worth of tabs). Which change each locator names is the dispatcher's. A `,` never
 * appears in a locator, so it separates them.
 */
export const splitPrKeys = (raw: string | null): string[] => distinctKeys((raw ?? "").split(","));

/** `keys` deduplicated and capped, as `splitPrKeys`. */
const distinctKeys = (keys: readonly string[]): string[] =>
  [...new Set(keys.map((key) => key.trim()).filter((key) => key !== ""))].slice(0, MAX_PR_KEYS);

/**
 * PR references as text names them (`owner/repo#n`), each a PR on the host whose text it is. Text
 * from a PR body is the client's to find but the server's to read: the answer is keyed by the
 * reference as sent. One that names no PR is skipped.
 */
const prsOfTexts = (texts: readonly string[]): AskedPr[] =>
  distinctKeys(texts).flatMap((locator) => {
    const named = refFromLegacyKey(locator);
    // The PR as GitHub is asked for it: one canonical spelling, whatever case the text used.
    const ref = named && canonicalPrRef(named);
    return ref ? [{ locator, ref }] : [];
  });

/** `POST /api/lists/identity`'s body. */
const asListsIdentityBody = (body: unknown): ListsIdentityBody => {
  if (!isRecord(body)) throw new BadRequest("expected { prs, refs }");
  if (!Array.isArray(body.refs)) throw new BadRequest("refs must be a list");
  return {
    prs: requireStringArray(body.prs, "prs"),
    refs: body.refs.map((ref: unknown) => {
      if (!isRecord(ref)) throw new BadRequest("refs must be a list of { host, texts }");
      return {
        host: requireString(ref.host, "refs.host"),
        texts: requireStringArray(ref.texts, "refs.texts"),
      };
    }),
  };
};

interface OpenBody extends TypedUnder {
  ref: string;
}

/**
 * `PUT /api/presence`'s body: a window id, its update counter, its PR keys, and, once the window
 * has a choice, each tab's identity (`acting`: keys among `prs`, header-safe user ids).
 */
export const asPresenceBody = (body: unknown): PresenceBody => {
  if (!isRecord(body)) throw new BadRequest("expected { window, seq, prs }");
  const { window, seq, prs, acting } = body;
  if (typeof window !== "string" || window === "" || window.length > 100) {
    throw new BadRequest("window must be a non-empty string of at most 100 characters");
  }
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
    throw new BadRequest("seq must be a non-negative integer");
  }
  if (
    !Array.isArray(prs) ||
    prs.length > 200 ||
    !prs.every((pr): pr is string => typeof pr === "string" && pr.length <= 300)
  ) {
    throw new BadRequest("prs must be at most 200 strings");
  }
  if (acting === undefined) return { window, seq, prs };
  if (!isRecord(acting) || Array.isArray(acting)) {
    throw new BadRequest("acting must be an object of PR locators to identity keys");
  }
  const entries = Object.entries(acting);
  const shown = new Set(prs);
  const valid = entries.filter(
    (entry): entry is [string, string] => shown.has(entry[0]) && isHeaderSafeId(entry[1]),
  );
  if (entries.length > 200 || valid.length !== entries.length) {
    throw new BadRequest("acting must map at most 200 locators of prs to identity keys");
  }
  return { window, seq, prs, acting: Object.fromEntries(valid) };
};

const asOpenBody = (body: unknown): OpenBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { ref: requireString(body.ref, "ref"), ...asTypedUnder(body) };
};

/** The chip a PR's text was typed under (`TypedUnder`), if the body names one. */
const asTypedUnder = ({ scope }: Record<string, unknown>): TypedUnder => {
  if (scope === undefined) return {};
  if (typeof scope !== "string") throw new BadRequest("scope must be a string");
  return { scope };
};

/** `POST /api/prs/resolve`'s body: a text of at most 4096 characters. */
const asResolveBody = (body: unknown): PrResolveBody => {
  if (!isRecord(body) || typeof body.text !== "string") throw new BadRequest("expected { text }");
  if (body.text.length > 4096) throw new BadRequest("text must be at most 4096 characters");
  return { text: body.text, ...asTypedUnder(body) };
};

/** `POST /api/scopes/resolve`'s body: a text of at most 1024 characters. */
const asScopeResolveBody = (body: unknown): ScopeResolveBody => {
  if (!isRecord(body)) throw new BadRequest("expected { saved }");
  const saved = requireString(body.saved, "saved");
  if (saved.length > 1024) throw new BadRequest("saved must be at most 1024 characters");
  return { saved };
};

/** `idleDays`/`maxBytes` of `0` are the deliberate "never"/"unlimited" sentinels — never negative. */
const requireNonNegativeInteger = (value: unknown, field: string): number => {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number) || number < 0) {
    throw new BadRequest(`${field} must be a non-negative integer`);
  }
  return number;
};

/**
 * `history` is OPTIONAL on the wire and validated against the four literals:
 * a client that only means to change a threshold (or one written before this
 * field existed) leaves the current value alone rather than resetting it to a
 * default it never asked for.
 */
const asStoragePolicyBody = (body: unknown, current: StoragePolicy): StoragePolicy => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  if (body.history !== undefined && !isHistoryPolicy(body.history)) {
    throw new BadRequest(`history must be one of ${HISTORY_POLICIES.join(", ")}`);
  }
  return {
    idleDays: requireNonNegativeInteger(body.idleDays, "idleDays"),
    maxBytes: requireNonNegativeInteger(body.maxBytes, "maxBytes"),
    history: body.history === undefined ? current.history : body.history,
  };
};

/**
 * `dryRun` is REQUIRED, not defaulted: an empty POST must not run a real cleanup, so every caller
 * says which one it means. A cleanup that removes something also has to say which clones: with no
 * selection it is refused, for "none given" must never come to mean "all of them".
 */
const asCleanUpBody = (body: unknown): CleanUpOptions => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const dryRun = requireBoolean(body.dryRun, "dryRun");
  if (dryRun && body.ids === undefined) return { dryRun };
  return { dryRun, ids: requireStringArray(body.ids, "ids") };
};

const asUsageBody = (body: unknown): { optOut: boolean } => {
  if (!isRecord(body) || Array.isArray(body)) throw new BadRequest("expected an object body");
  return { optOut: requireBoolean(body.optOut, "optOut") };
};

const asUsageNoticeBody = (body: unknown): { optOut?: boolean } => {
  if (body === undefined || body === null || body === "") return {};
  if (!isRecord(body) || Array.isArray(body)) throw new BadRequest("expected an object body");
  if (body.optOut !== undefined) {
    return { optOut: requireBoolean(body.optOut, "optOut") };
  }
  return {};
};

/** A route's own inputs naming changes: what it reads, through its own validation. */
interface ChangeInputs {
  /** Whether the inputs are in the body (read before routing, so they are classified too). */
  body?: true;
  /** The texts naming changes, from the route's own parsers; throws as the route would. */
  texts: (url: URL, body: unknown) => string[];
}

/**
 * The global routes that name changes, and the inputs each reads. A PR route names its change
 * by its path; every other route names none, and is never answered without the account.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: the change-naming inputs of each route
export const CHANGE_INPUTS: Readonly<Record<string, ChangeInputs>> = {
  "POST /api/pr/open": { body: true, texts: (_url, body) => [asOpenBody(body).ref] },
  "POST /api/prs/resolve": {
    body: true,
    texts: (_url, body) => [prTextSubject(asResolveBody(body).text).subject],
  },
  "PUT /api/presence": {
    body: true,
    texts: (_url, body) => {
      const { prs, acting } = asPresenceBody(body);
      return prs.concat(Object.keys(acting ?? {}));
    },
  },
};

/**
 * What the install's routes are made with: what every host shares, the hosts as the routes may
 * ask them, and what the server was started with.
 */
export interface InstallDeps {
  readonly hosts: HostSlots;
  readonly dispatch: Pick<ChangeDispatch, "classifyLocator" | "resolveLocator">;
  readonly localChanges: Pick<LocalChanges, "describe" | "activity" | "identity">;
  readonly owners: Pick<PrOwners, "connect" | "lease" | "windowLive">;
  readonly events: Pick<EventBroker, "isClosed" | "handleConnection">;
  readonly storage: Pick<StorageJanitor, "payload" | "setPolicy" | "cleanUp"> | undefined;
  /** Told the tabs a window saves. */
  readonly openChanges: Pick<OpenChanges, "listed">;
  readonly mermaidFrame: ReturnType<typeof createMermaidFrameDocument>;
  readonly shell: "desktop" | undefined;
  readonly onThemeChange: ((theme: ThemePref) => void) | undefined;
  /** How long an answer over several hosts waits for the others once one has answered well. */
  readonly graceMs?: number;
}

export const createInstallRoutes = ({
  hosts,
  dispatch,
  localChanges,
  owners,
  events,
  storage,
  openChanges,
  mermaidFrame,
  shell,
  onThemeChange,
  graceMs = BROWSE_FANOUT_GRACE_MS,
}: InstallDeps): Readonly<Record<string, RouteHandler>> => {
  /** `id`'s ref as the server sends it, carrying how it is served (`describeChangeOn`). */
  const wire = (id: ChangeId): WireRef =>
    wireRef(id, describeChangeOn({ hosts, localChanges }, id));
  /** `wire`, or null for a PR no locator names (`wireRefOrNull`). */
  const wireOrNull = (id: ChangeId): WireRef | null =>
    wireRefOrNull(id, describeChangeOn({ hosts, localChanges }, id));
  /**
   * A local tab's part of a tab batch (the tabs' activity and their titles), or undefined
   * when its change can't be read now: another purr owns it, its provider fails, or its session is
   * being let go or can't be rebuilt. The batch still answers every other tab. The tab keeps its
   * saved identity, but shows no activity dot until a later poll answers it; its own requests
   * name the failure once it is opened. Any other failure (outside a provider's own code, which
   * `fromProvider` names as the provider's) is a bug: logged, and the tab left out all the same.
   */
  const batchPart = async <T>(locator: string, read: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (error) {
      const expected =
        error instanceof LocalProviderError ||
        error instanceof OwnedElsewhereError ||
        error instanceof OwnerBudgetError ||
        error instanceof LocalSessionStaleError ||
        error instanceof NotOwnerError;
      // The locator is the request's: an argument, quoted, never part of the format string.
      if (!expected) {
        console.error("purr: %s was left out of a tab batch", JSON.stringify(locator), error);
      }
      return undefined;
    }
  };
  /**
   * The tabs a request names, dispatched locator by locator, in request order: hosts' PRs and local changes. A
   * locator that does not parse is a 400 (a client bug); one this server does not serve (another
   * host, a change its provider does not find) is left out, as an inaccessible PR is, and so is
   * one whose provider fails to look it up (`batchPart`).
   */
  const dispatchedPrKeys = async (
    keys: readonly string[],
  ): Promise<{ key: string; id: ChangeId }[]> => {
    // Classified key by key at once, as locators only (text spellings are `refs`'); only local
    // providers' lookups are awaited, together.
    const classified = distinctKeys(keys).map((key) => ({
      key,
      named: dispatch.classifyLocator(key),
    }));
    const answered = await Promise.all(
      classified.map(async ({ key, named }) => ({
        key,
        resolution: await batchPart(key, async () => resolveClassified(named)),
      })),
    );
    const dispatched: { key: string; id: ChangeId }[] = [];
    for (const { key, resolution } of answered) {
      if (resolution === undefined) continue;
      if ("refused" in resolution) {
        if (resolution.refused.status === 400) throw new BadRequest("invalid PR locator in prs");
        continue;
      }
      dispatched.push({ key, id: resolution.id });
    }
    return dispatched;
  };
  /**
   * Each of `items` with the name of the host its PR is on, the hosts in the order `items` first
   * names them.
   */
  const byHost = <T>(items: readonly (readonly [GitHubChangeId, T])[]): Map<string, T[]> => {
    const parts = new Map<string, T[]>();
    for (const [{ host }, item] of items) parts.set(host, [...(parts.get(host) ?? []), item]);
    return parts;
  };
  /** The hosts' PRs among dispatched keys, each host with its own, as its registries key them. */
  const askedByHost = (
    dispatched: readonly { key: string; id: ChangeId }[],
  ): Map<string, AskedPr[]> =>
    byHost(
      dispatched.flatMap(({ key, id }) =>
        id.kind === "github" ? [[id, { locator: key, ref: id.ref }] as const] : [],
      ),
    );
  /**
   * What a host `said` of the dispatched `prs`, its own, each with its ref (`wire`): the ref too is
   * the host's part of a batch, for the host describes the PR.
   */
  const withRefs = <T extends object>(
    prs: readonly { key: string; id: ChangeId }[],
    said: Readonly<Record<string, T>>,
  ): Record<string, T & { ref: WireRef }> =>
    Object.fromEntries(
      prs.flatMap(({ key, id }) => {
        const answer = id.kind === "github" ? said[key] : undefined;
        return answer ? [[key, { ...answer, ref: wire(id) }] as const] : [];
      }),
    );
  /** Waits until the only host is ready. With several, none is waited for: those ready answer. */
  const onlyReady = async (signal: AbortSignal): Promise<void> => {
    const only = hosts.only();
    if (only !== undefined) await hosts.whenReady(only, signal);
  };
  /**
   * The host `text`, which holds no locator, is read on: the only one, or, with several, the one
   * whose web origin its URL is on. Undefined when it says none of them. The host is waited for
   * only by what text its descriptor can't read: a bare number, a branch's name. Refused when the
   * chip it was typed under is of a host purr doesn't serve: it would name another host's PR.
   */
  const hostOfText = (
    text: string,
    { scope }: TypedUnder,
    signal: AbortSignal,
  ): PrTextHost | undefined => {
    if (scope !== undefined) requestedScope(scope, hosts);
    const on = (name: string): PrTextHost => {
      const { host, webOrigin } = hosts.descriptor(name);
      const target = async () => (await hosts.whenReady(name, signal)).openTarget();
      return {
        host,
        openTarget: () =>
          webOrigin === null
            ? target()
            : {
                origin: webOrigin,
                currentRepo: async () => await (await target()).currentRepo(),
                resolveArgument: async (argument) =>
                  await (await target()).resolveArgument(argument),
              },
      };
    };
    const only = hosts.only();
    if (only !== undefined) return on(only);
    if (!isUrlShaped(text)) return undefined;
    const named = hosts.names().find((name) => {
      const { webOrigin } = hosts.descriptor(name);
      return webOrigin !== null && isOnOrigin(text.trim(), webOrigin);
    });
    return named === undefined ? undefined : on(named);
  };
  /**
   * What Settings → Privacy shows: the heartbeat's payload, with the accounts of every host that
   * is ready.
   */
  const usagePayload = async (signal: AbortSignal): Promise<UsagePayload> => {
    await onlyReady(signal);
    const ready = hosts.ready();
    const accounts =
      ready.length === 0
        ? []
        : readReported(
            ready,
            (host) => host.usageAccounts(),
            ({ host }) => host,
            hosts.names().length,
          );
    return getUsagePayload(process.env, accounts);
  };

  /**
   * The identities each window last named for its tabs on a host that is not ready, by host and
   * window: the host is told once it is, of the windows still there.
   */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: presence updates a loading host has yet to hear
  const unheard = new Map<string, Map<string, readonly TabHint[]>>();
  const keepForLater = (host: string, window: string, hints: readonly TabHint[]): void => {
    const windows = unheard.get(host) ?? new Map<string, readonly TabHint[]>();
    unheard.set(host, windows);
    for (const known of windows.keys()) if (!owners.windowLive(known)) windows.delete(known);
    // Of two windows naming one PR the last to change its hints counts, not the last to repeat
    // them (`SessionBindings.noteRemembered`).
    if (JSON.stringify(windows.get(window)) === JSON.stringify(hints)) return;
    windows.delete(window);
    windows.set(window, hints);
  };
  hosts.onChange((host) => {
    const state = hosts.phaseOf(host);
    if (state.phase !== "ready") return;
    const windows = [...(unheard.get(host) ?? [])];
    unheard.delete(host);
    for (const [window, hints] of windows) {
      if (!owners.windowLive(window)) continue;
      askGuarded(host, "follow what a window shows", () => state.engine.presence(window, hints));
    }
  });

  const lists = createLists({ hosts, graceMs });

  /**
   * What was last observed on the tabs `url` names (`prs`), in the order it names them, and what
   * each host said. Every host is told which of its PRs are open, also of none, and which one the
   * reader looks at (`active`).
   *
   * One request for every open tab instead of one per tab. It keeps an already-tracked PR hot,
   * exactly like any other PR-scoped request's `touch` would, but asks its host nothing and never
   * seeds a PR that isn't tracked yet: one the poller has never observed answers with the same
   * empty snapshot an untracked PR gets from `checks()`, as the tab's own session queries are what
   * start tracking. The tab strip is user-driven, but nothing stops a hand-edited query string (or
   * a client bug) from repeating a key or asking for far more than any real strip holds: a
   * repeated key costs one `poller.activity()` call, and `MAX_PR_KEYS` bounds the request.
   */
  const tabActivity = async (url: URL, signal: AbortSignal): Promise<ListsActivityPayload> => {
    // `prs` and `active` are dispatched apart: a host's poller watches only its own PRs, and
    // a local change answers from its own session.
    const prs = await dispatchedPrKeys(splitPrKeys(url.searchParams.get("prs")));
    const asked = askedByHost(prs);
    if (asked.size > 0) await onlyReady(signal);
    askEach(hosts, "note its open tabs", (host) =>
      host.noteOpen((asked.get(host.host) ?? []).map(({ ref }) => ref)),
    );
    const saysActive = url.searchParams.has("active");
    let activePr: GitHubChangeId | null = null;
    if (saysActive) {
      const rawActive = url.searchParams.get("active")?.trim();
      // A local change whose provider fails is no host's PR either.
      const active = rawActive
        ? ((await batchPart(rawActive, () => dispatch.resolveLocator(rawActive))) ?? null)
        : null;
      if (rawActive && active !== null && "refused" in active && active.refused.status === 400) {
        throw new BadRequest("invalid active PR locator");
      }
      // A local change (or one not served here) is no PR a host's poller hurries.
      if (active && "id" in active && active.id.kind === "github") activePr = active.id;
    }
    if (activePr !== null) await onlyReady(signal);
    const reads = await Promise.all(
      hosts.names().map((name) => {
        const own = asked.get(name) ?? [];
        const onHost = activePr?.host === name ? activePr.ref : null;
        return readHostPart(hosts, name, {
          failure: "could not say what happened on its tabs",
          signal,
          ask: async (host) => {
            const readers = host.readAs(own);
            const said = withRefs(prs, host.activity(own, saysActive ? onHost : undefined));
            return () => ({ readers: readers(), said });
          },
        });
      }),
    );
    // A local provider may take a while: what the hosts gave is put together after it.
    const local = new Map(
      await Promise.all(
        prs.map(async ({ key, id }) => {
          const entry =
            id.kind === "local" ? await batchPart(key, () => localChanges.activity(id)) : undefined;
          return [key, entry] as const;
        }),
      ),
    );
    const parts = reads.map((part) => part());
    const observed: Record<string, PrActivityPayload> = Object.assign(
      {},
      ...parts.map(({ answer }) => answer?.said),
    );
    const readers = parts.flatMap(({ answer }) => answer?.readers ?? []);
    return {
      activity: prs.flatMap(({ key, id }) => {
        const entry = id.kind === "github" ? observed[key] : local.get(key);
        if (entry === undefined || hasMoved(key, readers)) return [];
        return id.kind === "github"
          ? [{ ...listed(key, id, readers), activity: entry }]
          : [{ locator: key, activity: entry }];
      }),
      hosts: parts.flatMap(({ said, answer }) =>
        asked.has(said.host) ? [saidOf(said, answer?.readers)] : [],
      ),
      stamps: readers.flatMap(({ stamps }) => stamps),
    };
  };

  /** Whether the account of `locator`'s tab changed since it was read: what was read is out. */
  const hasMoved = (locator: string, readers: readonly HostReaders[]): boolean =>
    readers.some(({ moved }) => moved.has(locator));

  /** What a host `said`, asked again soon while the account of a tab of it has changed. */
  const saidOf = (said: ListHost, readers: HostReaders | undefined): ListHost =>
    readers === undefined || readers.moved.size === 0
      ? said
      : { ...said, status: "loading", retryAfterMs: LATE_RETRY_MS };

  /** A tab of a host in an answer over several: its server, and the account it was read as. */
  const listed = (
    locator: string,
    { host }: GitHubChangeId,
    readers: readonly HostReaders[],
  ): ListedChange => {
    const account = readers.flatMap(({ as }) => as[locator] ?? []);
    return { locator, host, ...(account.length === 0 ? {} : { as: account }) };
  };

  /**
   * The titles of the tabs `prs`, and which of `refs`, read from a PR's text, name a pull request:
   * each host answers for its own in one batch, and a local change from its provider. A text names
   * no server, so it is looked up on the one of the PR it stands in; one of a server purr doesn't
   * have is not known.
   */
  const tabIdentities = async (
    { prs: keys, refs }: ListsIdentityBody,
    signal: AbortSignal,
  ): Promise<ListsIdentityPayload> => {
    const prs = await dispatchedPrKeys(keys);
    const tabs = askedByHost(prs);
    const texts = new Map(
      hosts.names().map((name) => {
        const own = refs.filter(({ host }) => normalizeHost(host) === name);
        return [name, prsOfTexts(own.flatMap((ref) => ref.texts))] as const;
      }),
    );
    const names = hosts
      .names()
      .filter((name) => tabs.has(name) || (texts.get(name) ?? []).length > 0);
    const locals = Promise.all(
      prs.map(async ({ key, id }) => {
        if (id.kind !== "local") return [];
        const identity = await batchPart(key, () => localChanges.identity(id));
        return identity === undefined ? [] : [{ locator: key, identity }];
      }),
    );
    if (names.length > 0) await onlyReady(signal);
    const grace = createGrace(graceMs);
    const reads = await Promise.all(
      names.map((name) =>
        readHostPart(hosts, name, {
          failure: "answered no tab titles",
          signal,
          grace,
          ask: async (host) => {
            const asked = [...(tabs.get(name) ?? []), ...(texts.get(name) ?? [])];
            const readers = host.readAs(asked);
            const { identities, remote } = await host.identity(asked);
            if (remote.status === "ok") grace.answered();
            return () => ({
              titled: withRefs(prs, identities),
              known: identities,
              remote,
              readers: readers(),
            });
          },
        }),
      ),
    );
    const ofLocals = (await locals).flat();
    const parts = reads.map((part) => part());
    const answers = parts.flatMap(({ answer }) => answer ?? []);
    const readers = answers.map((answer) => answer.readers);
    const titled: Record<string, PrIdentity> = Object.assign(
      {},
      ...answers.map((answer) => answer.titled),
    );
    return {
      identities: [
        ...prs.flatMap(({ key, id }) => {
          const identity = id.kind === "github" ? titled[key] : undefined;
          return identity === undefined || id.kind !== "github" || hasMoved(key, readers)
            ? []
            : [{ ...listed(key, id, readers), identity }];
        }),
        ...ofLocals,
      ],
      refs: parts.flatMap(({ said: { host }, answer }) => {
        // A title purr saved itself names no pull request of a host that can't be asked.
        if (answer?.remote.status !== "ok") return [];
        return (texts.get(host) ?? []).flatMap(({ locator: text }) => {
          const as = answer.readers.as[text];
          if (answer.known[text] === undefined || answer.readers.moved.has(text)) return [];
          return [{ host, text, ...(as === undefined ? {} : { as: [as] }) }];
        });
      }),
      hosts: parts.map(({ said, answer }) =>
        answer === undefined ? said : { ...saidOf(said, answer.readers), remote: answer.remote },
      ),
      stamps: readers.flatMap(({ stamps }) => stamps),
    };
  };

  return {
    /** The Mermaid render frame's document, under its own policy (`@purr/mermaid-frame`). */
    "GET /api/mermaid-frame": async (_url, _body, _signal, _req, res): Promise<void> => {
      const frame = await mermaidFrame();
      if (frame === null) {
        const hint = 'the diagram renderer isn\'t built: run "bun run build:web"\n';
        res.writeHead(503, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": String(Buffer.byteLength(hint)),
          "x-content-type-options": "nosniff",
        });
        res.end(hint);
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        ...mermaidFrameHeaders(frame.csp, PERMISSIONS_POLICY),
      });
      res.end(frame.html);
    },

    /**
     * Server-Sent Events stream for push notifications (e.g. progressive move detection).
     */
    "GET /api/events": (url, _body, _signal, req, res): void => {
      // A window names itself, so its stream holds the leases on the PRs it
      // shows (`PUT /api/presence`) for as long as it is open, and a minute
      // after (review-revision spec §2.5).
      const window = url.searchParams.get("window");
      const disconnect =
        window && window.length <= 100 && !events.isClosed ? owners.connect(window) : undefined;
      events.handleConnection(req, res, disconnect);
    },

    /** The PRs a window shows a tab for: the PRs it leases (spec §2.5). */
    "PUT /api/presence": async (_url, body): Promise<{ ok: true }> => {
      const presence = asPresenceBody(body);
      const { window, seq } = presence;
      // The wire names changes by locator and identities by key; ownership leases a change under
      // its `changeKey`, once for the changes of every host and the local ones. A locator this
      // purr does not serve is none of this purr's.
      const resolved = await Promise.all(
        presence.prs.map(async (value) => {
          const resolution = await dispatch.resolveLocator(value);
          return { value, id: "id" in resolution ? resolution.id : null };
        }),
      );
      const idOf = new Map<string, ChangeId>();
      for (const { value, id } of resolved) if (id) idOf.set(value, id);
      const prs = [...new Set([...idOf.values()].map(changeKey))];
      // Only hosts' PRs have identities: a local change's hint is dropped.
      const hints = byHost(
        Object.entries(presence.acting ?? {}).flatMap(([value, identityKey]) => {
          const id = idOf.get(value);
          return id?.kind === "github" ? [[id, { ref: id.ref, identityKey }] as const] : [];
        }),
      );
      const accepted = owners.lease(window, seq, prs);
      // Its tab identities replace the window's hints only with a lease accepted (an older
      // update changes nothing), on every host: one whose PRs the update names none of has none
      // left. An update naming no identity clears them all; one whose identities all name
      // registered local changes says nothing of any host, so the window's hints stand.
      const actingKeys = Object.keys(presence.acting ?? {});
      const replaced =
        accepted &&
        (actingKeys.length === 0 ||
          !actingKeys.every((key) => servedWithoutAccount(dispatch, key)));
      askEach(hosts, "follow what a window shows", (host) =>
        host.presence(window, replaced ? (hints.get(host.host) ?? []) : null),
      );
      if (replaced) {
        for (const host of hosts.names()) {
          if (hosts.phaseOf(host).phase !== "ready") {
            keepForLater(host, window, hints.get(host) ?? []);
          }
        }
      }
      return { ok: true };
    },

    /**
     * Durable UI state, read ONCE at web-app boot (before the store
     * initialises, so the app never paints defaults and then snaps) and
     * patched by the two PUTs below. See src/uiState.ts.
     */
    "GET /api/ui-state": (): UiStatePayload => {
      const instance = uiStateStore.instanceKey(shell);
      return uiStateStore.buckets(uiStateStore.load(instance), instance, hosts);
    },

    /** What a remembered chip stands for now (`resolveScope`). */
    "POST /api/scopes/resolve": async (_url, body, signal): Promise<ScopeResolveResult> =>
      await resolveScope(asScopeResolveBody(body), hosts, signal),

    /** The pull requests of every server the scope is on (`createLists`). It only reads. */
    "POST /api/lists/browse": async (_url, body, signal): Promise<ListsBrowsePayload> =>
      await lists.browse(asListsBrowseBody(body), signal),

    /** What the finder ranks beside the tabs. A search typed past is given up on every server. */
    "POST /api/lists/search": async (_url, body, signal): Promise<ListsSearchPayload> =>
      await lists.search(asListsSearchBody(body), signal),

    "GET /api/lists/recent": async (_url, _body, signal): Promise<ListsRecentPayload> =>
      await lists.recents(signal),

    /** The tab indicator's feed (`tabActivity`). */
    "GET /api/lists/activity": async (url, _body, signal): Promise<ListsActivityPayload> =>
      await tabActivity(url, signal),

    /**
     * Every named tab's at-a-glance identity — title, author, state, branches — in ONE
     * budget-gated GraphQL call per server (design `2026-09-03-tab-identity-design.md` §3). The
     * tab strip's boot batch: without it, a restored tab that was never activated this launch has
     * no way to learn its own title short of building its session, which is three `gh` subprocesses
     * and (cold) a bare clone.
     *
     * Deliberately NOT a PR-scoped route (`parsePrPath`), so it never reaches `openTracked`: no
     * session, no clone, no `poller.touch`. The strip must paint whatever purr already has, so an
     * offline/rate-limited/refused server answers with saved titles and a `remote.status` that
     * says why (`src/prIdentity.ts`).
     */
    "POST /api/lists/identity": async (_url, body, signal): Promise<ListsIdentityPayload> =>
      await tabIdentities(asListsIdentityBody(body), signal),

    "GET /api/whitespace-mode": (): WhitespaceModePayload => ({ mode: currentWhitespaceMode() }),

    "PUT /api/whitespace-mode": async (_url, body): Promise<WhitespaceModePayload> => {
      const { mode } = asWhitespaceModeBody(body);
      const before = currentWhitespaceMode();
      await setWhitespaceMode(mode);
      const after = currentWhitespaceMode();
      // Every host hears of it now: the mode is set, so a request sent again changes nothing.
      if (before !== after) {
        askEach(hosts, "follow the whitespace mode", (host) =>
          host.whitespaceModeChanged(before, after),
        );
      }
      return { mode: after };
    },

    "PUT /api/ui-state/global": (_url, body): UiStateGlobalResult => {
      const state = uiStateStore.load(uiStateStore.instanceKey(shell));
      const checked = asUiStatePatch(body);
      const result = uiStateStore.patchGlobal(state, checked.patch);
      uiStateStore.save(state);
      if (
        "theme" in checked.patch &&
        !("theme" in result.rejected) &&
        isThemePref(result.bucket.theme)
      ) {
        onThemeChange?.(result.bucket.theme);
      }
      return { global: result.bucket, ...rejectedKeys(checked.rejected, result.rejected) };
    },

    /**
     * THIS instance's session — the open-tab strip. Scoped server-side by working
     * directory, or one fixed key for the desktop app (see `instanceKey`), so
     * two purr instances running at once keep their own strips instead of
     * overwriting each other's, while still sharing the display prefs in `global`.
     */
    "PUT /api/ui-state/session": async (_url, body): Promise<UiStateSessionResult> => {
      const instance = uiStateStore.instanceKey(shell);
      const state = uiStateStore.load(instance);
      const checked = asUiStatePatch(body);
      // Before the file is written: until a window says so, the tabs are those it has.
      const marked =
        "tabs" in checked.patch
          ? openChanges.listed(uiStateStore.tabLocators(checked.patch))
          : undefined;
      const result = uiStateStore.patchSession(state, instance, checked.patch);
      uiStateStore.save(state);
      // Before it is answered: a purr that is killed after leaves none to be deleted too early.
      await marked;
      return { session: result.bucket, ...rejectedKeys(checked.rejected, result.rejected) };
    },

    /**
     * Resolves free text to a canonical PR ref — parse only, NO session
     * build. The session builds when the client's own `GET …/session`
     * arrives (`openTracked`), off this response's critical path: a cold
     * auto-clone takes tens of seconds and used to hold the selector (and
     * its response) hostage for all of it. A build failure surfaces on that
     * GET, which is exactly what the client's session-error escape watches.
     */
    "POST /api/pr/open": async (_url, body, signal): Promise<OpenPrResult> => {
      const { ref: text, ...under } = asOpenBody(body);
      const located = await locatedPrText(text.trim(), (locator) =>
        dispatch.resolveLocator(locator),
      );
      if (located !== undefined && "refused" in located) {
        throw new ChangeRefusedError(located.refused);
      }
      if (located !== undefined) return { ref: wire(located.id) };
      // Bare numbers scope to gh's resolved base repo (upstream in a fork). A URL opens only when
      // it is on a served host's web origin, and an `/issues/N` link opens as PR N: GitHub
      // serves a PR at its issue URL too, and a comment link the reader clicks is one the server
      // confirmed a PR. Of the refusals, only a bare number's is named: "cannot parse: 42" sent
      // users chasing the wrong problem.
      const on = hostOfText(text, under, signal);
      if (on === undefined) throw new BadRequest(`cannot parse PR reference: ${text}`);
      const target = await on.openTarget();
      const issue = parseGithubLink(text.trim(), target.origin);
      const read =
        issue?.kind === "issue"
          ? { ref: { owner: issue.owner, repo: issue.repo, number: issue.number } }
          : await parsePrText(text, target);
      if (read === undefined || !("ref" in read)) {
        throw new BadRequest(
          read?.refusal === "needs-repo" ? read.reason : `cannot parse PR reference: ${text}`,
        );
      }
      const wired = wiredPrText(wireOrNull, on.host, read.ref);
      if (!("ref" in wired)) throw new BadRequest(wired.reason);
      return { ref: wired.ref };
    },

    /**
     * Text naming a PR (pasted text, a PR URL, a legacy `#pr=owner/repo/N` hash, a command-line
     * argument) to a ref with its locator, or why none (`src/prResolve.ts`). Parse only, like
     * `POST /api/pr/open`: no session is built.
     */
    "POST /api/prs/resolve": async (_url, body, signal): Promise<PrResolveResult> => {
      const { text, ...under } = asResolveBody(body);
      return resolvePrText(text, {
        hostOf: (named) => hostOfText(named, under, signal),
        resolveLocator: (locator) => dispatch.resolveLocator(locator),
        wire: wireOrNull,
      });
    },

    /** Settings → Storage's data source (design §5), and `purr list`'s cache line. */
    "GET /api/storage": async (): Promise<StoragePayload> => {
      if (!storage) throw new StorageDisabledError();
      const { repos, ...rest } = await storage.payload();
      return {
        ...rest,
        repos: repos.map((row) => ({ ...row, canDownload: hosts.serves(row.host) })),
      };
    },

    "PUT /api/storage/policy": async (_url, body): Promise<StoragePolicy> => {
      if (!storage) throw new StorageDisabledError();
      return storage.setPolicy(asStoragePolicyBody(body, loadPolicy()));
    },

    /**
     * `dryRun` runs the SAME plan the real cleanup would, without touching the
     * filesystem — Settings' "Clean up now" calls this first and shows the
     * plan, then calls again with the ids it showed (design §3/§5).
     */
    "POST /api/storage/cleanup": async (_url, body): Promise<GcResult> => {
      if (!storage) throw new StorageDisabledError();
      return await storage.cleanUp(asCleanUpBody(body));
    },

    /** Usage telemetry state and prospective payload (Settings → Privacy, first-run dialog). */
    "GET /api/usage": async (_url, _body, signal): Promise<UsagePayload> =>
      await usagePayload(signal),

    "PUT /api/usage": async (_url, body, signal): Promise<UsagePayload> => {
      const { optOut } = asUsageBody(body);
      const res = await setOptOut(optOut, process.env);
      if (!res) throw new Error("failed to update usage settings");
      return await usagePayload(signal);
    },

    /**
     * Records disclosure on dialog dismissal. With { optOut: true } ("Don't send"),
     * both records disclosure and opts out in one call.
     */
    "POST /api/usage/notice": async (_url, body, signal): Promise<UsagePayload> => {
      const options = asUsageNoticeBody(body);
      const ok = await recordDisclosure("gui", process.env, true, options);
      if (!ok) throw new Error("failed to record usage notice disclosure");
      return await usagePayload(signal);
    },
  };
};
