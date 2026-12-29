// The routes this install answers whoever hosts the changes: its settings, tabs, storage and
// usage report, its windows' events and presence, and the lists that name changes of any host. A
// list is split by host, each host asked once for its own part (`HostAnswers`), and the parts put
// together here; a local change's part comes from `localChanges`. Nothing here reaches an account,
// session or client: what is made with them is not in reach, by the types of `InstallDeps`.

import {
  type GcResult,
  type OpenPrResult,
  type PrActivityPayload,
  type PrIdentitiesPayload,
  type PrIdentity,
  type PrResolveBody,
  type PrResolveResult,
  type PresenceBody,
  type RemoteSearchState,
  type StoragePayload,
  type StoragePolicy,
  type ThemePref,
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

import { PERMISSIONS_POLICY } from "./artifacts/frame.ts";
import type { EventBroker } from "./events.ts";
import { askEach, askGuarded, describeChangeOn, type TabHint } from "./hostAnswers.ts";
import { HostFailedError, type HostSlots } from "./hostSlots.ts";
import type { RouteHandler } from "./http.ts";
import { NotOwnerError } from "./ledger.ts";
import type { LocalChanges } from "./localChanges.ts";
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
import {
  HISTORY_POLICIES,
  isHistoryPolicy,
  loadPolicy,
  StorageDisabledError,
  type CleanUpOptions,
  type GcOptions,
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

/** The most distinct keys ONE strip-wide `?prs=` request will serve —
 * `GET /api/activity` and `GET /api/prs/identity` share it, since they share
 * the parser and the same "the strip is user-driven, but nothing stops a
 * hand-edited query string" reasoning (see the activity route's own doc). The
 * client caps its restored strip at `MAX_RESTORED_TABS` (50), so a real strip
 * never reaches this. */
export const MAX_PR_KEYS = 64;

/**
 * The `?prs=<locator,locator,…>` convention both strip-wide routes take
 * (`GET /api/activity`, `GET /api/prs/identity`): each entry is a tab's locator, so a response
 * entry is keyed by the locator that was sent, with no parsing on the client.
 *
 * Deduplicated in request order and capped at `MAX_PR_KEYS`: entries past the cap are DROPPED
 * rather than 400'd (a hand-edited or buggy query string should still get an answer for the
 * strip's worth of tabs). Which change each locator names is the dispatcher's. A `,` never
 * appears in a locator, so it separates them.
 */
export const splitPrKeys = (raw: string | null): string[] => {
  if (!raw) return [];
  const seen = new Set<string>();
  for (const rawKey of raw.split(",")) {
    const key = rawKey.trim();
    if (!key || seen.has(key)) continue;
    if (seen.size >= MAX_PR_KEYS) break;
    seen.add(key);
  }
  return [...seen];
};

/**
 * `?refs=`: PR references as text names them (`owner/repo#n`, comma-separated), each a PR on the
 * only host served. Text from a PR body is the client's to find but the server's to read: the answer
 * is keyed by the reference as sent. One that names no PR is skipped.
 */
export const parseTextRefs = (raw: string | null): AskedPr[] => {
  if (!raw) return [];
  const parsed: AskedPr[] = [];
  const seen = new Set<string>();
  for (const rawRef of raw.split(",")) {
    const value = rawRef.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    if (seen.size > MAX_PR_KEYS) break;
    const named = refFromLegacyKey(value);
    // The PR as GitHub is asked for it: one canonical spelling, whatever case the text used.
    const ref = named && canonicalPrRef(named);
    if (ref) parsed.push({ locator: value, ref });
  }
  return parsed;
};

interface OpenBody {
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
  return { ref: requireString(body.ref, "ref") };
};

/** `POST /api/prs/resolve`'s body: `{ text }`, at most 4096 characters. */
const asResolveBody = (body: unknown): PrResolveBody => {
  if (!isRecord(body) || typeof body.text !== "string") throw new BadRequest("expected { text }");
  if (body.text.length > 4096) throw new BadRequest("text must be at most 4096 characters");
  return { text: body.text };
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

interface GcBody {
  dryRun: boolean;
  idleDays?: number;
  maxBytes?: number;
  all?: boolean;
  repos?: string[];
}

/**
 * `dryRun` is REQUIRED, not defaulted: a missing body (an empty POST) used
 * to fall back to `dryRun ?? false` — a bare `POST /api/storage/gc` with no
 * body silently ran a REAL apply. Forcing every caller to say which one
 * they meant makes that impossible; `SettingsStorage.tsx` and `purr gc`'s
 * HTTP-shaped calls (there are none today, but any future one) must send
 * `{ dryRun: true }` or `{ dryRun: false }` explicitly.
 */
const asGcBody = (body: unknown): GcBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const result: GcBody = { dryRun: requireBoolean(body.dryRun, "dryRun") };
  if (body.idleDays !== undefined) {
    result.idleDays = requireNonNegativeInteger(body.idleDays, "idleDays");
  }
  if (body.maxBytes !== undefined) {
    result.maxBytes = requireNonNegativeInteger(body.maxBytes, "maxBytes");
  }
  if (body.all !== undefined) result.all = requireBoolean(body.all, "all");
  if (body.repos !== undefined) result.repos = requireStringArray(body.repos, "repos");
  return result;
};

/**
 * As for `asGcBody`, `dryRun` is required. A cleanup that removes something also has to say which
 * clones: with no selection it is refused, for "none given" must never come to mean "all of them".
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

/** `url`'s `param`, when present: one text. */
const paramOf = (url: URL, param: string): string[] => {
  const value = url.searchParams.get(param);
  return value ? [value] : [];
};

/**
 * The global routes that name changes, and the inputs each reads. A PR route names its change
 * by its path; every other route names none, and is never answered without the account.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: the change-naming inputs of each route
export const CHANGE_INPUTS: Readonly<Record<string, ChangeInputs>> = {
  "GET /api/activity": {
    texts: (url) => [...splitPrKeys(url.searchParams.get("prs")), ...paramOf(url, "active")],
  },
  "GET /api/prs/identity": {
    texts: (url) => [
      ...splitPrKeys(url.searchParams.get("prs")),
      ...splitPrKeys(url.searchParams.get("refs")),
    ],
  },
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

/** Throws when a route is in both tables: a request is answered by the install or by one host. */
export const joinRoutes = (
  installRoutes: Readonly<Record<string, RouteHandler>>,
  hostRoutes: Readonly<Record<string, RouteHandler>>,
): ReadonlyMap<string, RouteHandler> => {
  const joined = new Map(Object.entries(installRoutes));
  for (const [key, handler] of Object.entries(hostRoutes)) {
    if (joined.has(key)) throw new Error(`${key} is both an install route and a host route`);
    joined.set(key, handler);
  }
  return joined;
};

/**
 * What several hosts say of their own PRs, as one answer. One host's is given as it is. `remote`
 * is one host's own: the first that isn't `ok`, in the order given; with all `ok`, the one with
 * the fewest requests left, so a client that slows down when few are left does so in time.
 */
const joinIdentities = (answers: readonly PrIdentitiesPayload[]): PrIdentitiesPayload => {
  const [first] = answers;
  if (first !== undefined && answers.length === 1) return first;
  const left = ({ remaining }: RemoteSearchState): number => remaining ?? Infinity;
  const remotes = answers.map(({ remote }) => remote);
  const remote =
    remotes.find(({ status }) => status !== "ok") ??
    remotes.reduce((least, next) => (left(next) < left(least) ? next : least));
  const inaccessible = answers.flatMap((answer) => answer.inaccessible ?? []);
  // The earliest any names; null only when every one said there is none.
  const [earliest] = answers.flatMap(({ nextAttemptAt }) => nextAttemptAt ?? []).toSorted();
  const settled = answers.every(({ nextAttemptAt }) => nextAttemptAt === null);
  return {
    identities: Object.assign({}, ...answers.map(({ identities }) => identities)),
    remote,
    ...(inaccessible.length > 0 ? { inaccessible } : {}),
    ...(earliest !== undefined || settled ? { nextAttemptAt: earliest ?? null } : {}),
  };
};

/**
 * How soon the tabs of a host that failed are asked for again. A client tries a failed request
 * again by itself, and an answer only when the answer says: one with a failed part must. As long
 * as a host waits after its own first failed read (`toTierAttemptRecord`), not a failed request's
 * few seconds, which would go on for as long as the host fails.
 */
const FAILED_HOST_RETRY_MS = 30_000;
/** As `FAILED_HOST_RETRY_MS`, for a host that is still loading: its tabs wait for it to be ready. */
const LOADING_HOST_RETRY_MS = 2000;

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
  readonly storage: Pick<StorageJanitor, "payload" | "setPolicy" | "cleanUp" | "gc"> | undefined;
  /** Told the tabs a window saves. */
  readonly openChanges: Pick<OpenChanges, "listed">;
  readonly mermaidFrame: ReturnType<typeof createMermaidFrameDocument>;
  readonly shell: "desktop" | undefined;
  readonly onThemeChange: ((theme: ThemePref) => void) | undefined;
  readonly now: () => number;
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
  now,
}: InstallDeps): Readonly<Record<string, RouteHandler>> => {
  /** `id`'s ref as the server sends it, carrying how it is served (`describeChangeOn`). */
  const wire = (id: ChangeId): WireRef =>
    wireRef(id, describeChangeOn({ hosts, localChanges }, id));
  /** `wire`, or null for a PR no locator names (`wireRefOrNull`). */
  const wireOrNull = (id: ChangeId): WireRef | null =>
    wireRefOrNull(id, describeChangeOn({ hosts, localChanges }, id));
  /**
   * A local tab's part of a tab batch (`GET /api/activity`, `GET /api/prs/identity`), or undefined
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
   * `?prs=` dispatched locator by locator, in request order: hosts' PRs and local changes. A
   * locator that does not parse is a 400 (a client bug); one this server does not serve (another
   * host, a change its provider does not find) is left out, as an inaccessible PR is, and so is
   * one whose provider fails to look it up (`batchPart`).
   */
  const dispatchedPrKeys = async (raw: string | null): Promise<{ key: string; id: ChangeId }[]> => {
    // Classified key by key at once, as locators only (text spellings are `?refs=`'s); only local
    // providers' lookups are awaited, together.
    const classified = splitPrKeys(raw).map((key) => ({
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
  /** What a host that can't say its tab identities now answers in their place. */
  const unanswered = (retryMs: number): PrIdentitiesPayload => ({
    identities: {},
    remote: { status: "error", remaining: null },
    nextAttemptAt: new Date(now() + retryMs).toISOString(),
  });
  /**
   * The tab identities of the PRs `asked` of each host, those of `prs` with their refs. One host
   * that fails, or one of several that is still loading, is that host's own `remote`, to be asked
   * again soon, and the others answer all the same; when every one fails, so does the request.
   */
  const identitiesOnHosts = async (
    asked: ReadonlyMap<string, readonly AskedPr[]>,
    prs: readonly { key: string; id: ChangeId }[],
    signal: AbortSignal,
  ): Promise<PrIdentitiesPayload> => {
    await onlyReady(signal);
    const names = [...asked.keys()];
    const parts = await Promise.allSettled(
      [...asked].map(async ([host, own]) => {
        if (hosts.phaseOf(host).phase === "loading") return unanswered(LOADING_HOST_RETRY_MS);
        const answer = await (await hosts.whenReady(host, signal)).identity(own);
        const { identities } = answer;
        return { ...answer, identities: { ...identities, ...withRefs(prs, identities) } };
      }),
    );
    const failed = parts.filter((part) => part.status === "rejected");
    if (failed.length === parts.length) throw failed[0]?.reason;
    const answers = parts.map((part, at): PrIdentitiesPayload => {
      if (part.status === "fulfilled") return part.value;
      // That a host could not be started was logged as it failed, and a window that went away is
      // no host's failure.
      if (!signal.aborted && !(part.reason instanceof HostFailedError)) {
        console.error("purr: %s answered no tab identities", names[at], part.reason);
      }
      return unanswered(FAILED_HOST_RETRY_MS);
    });
    return joinIdentities(answers);
  };
  /**
   * The host `text`, which holds no locator, is read on: the only one, or, with several, the one
   * whose web origin its URL is on. Undefined when it says none of them. The host is waited for
   * only by what text its descriptor can't read: a bare number, a branch's name.
   */
  const hostOfText = (text: string, signal: AbortSignal): PrTextHost | undefined => {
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
      return uiStateStore.buckets(uiStateStore.load(instance), instance);
    },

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
     * The tab indicator's aggregated feed: one request for every open tab
     * instead of one per tab, keyed by each tab's own `owner/repo#number`
     * string (the same `prTabKey` the web client already computes for
     * `?prs=<key,key,…>`). See `Poller.activity`'s doc for what reading this
     * costs: it keeps an already-tracked key hot, exactly like any other
     * PR-scoped request's `touch` would, but spends no `gh` call of its own
     * and never seeds a ref that isn't tracked yet — a key that doesn't
     * parse as `owner/repo#number` is a 400 (a client bug), but a
     * well-formed key the poller has simply never observed answers with the
     * same empty snapshot an untracked ref gets from `checks()`, not an
     * error: the tab's own session queries are what actually start tracking.
     * Capped and deduplicated at `MAX_PR_KEYS` by the shared `parsePrKeys`:
     * the tab strip is user-driven, but nothing stops a hand-edited `?prs=`
     * (or a client bug) from repeating a key or asking for far more than any
     * real tab strip would ever hold — the cap keeps one request bounded, and
     * deduping means a repeated key costs one `poller.activity()` call, not N.
     */
    "GET /api/activity": async (url, _body, signal): Promise<Record<string, PrActivityPayload>> => {
      // `prs` and `active` are dispatched apart: a host's poller watches only its own PRs, and
      // a local change answers from its own session. Every host is told, also of none.
      const prs = await dispatchedPrKeys(url.searchParams.get("prs"));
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
      const parts = askEach(hosts, "say what happened on its tabs", (host) => {
        const onHost = activePr?.host === host.host ? activePr.ref : null;
        const said = host.activity(asked.get(host.host) ?? [], saysActive ? onHost : undefined);
        return withRefs(prs, said);
      });
      const observed: Record<string, PrActivityPayload> = Object.assign({}, ...parts);
      const entries = await Promise.all(
        prs.map(async ({ key, id }) => {
          const activity: PrActivityPayload | undefined =
            id.kind === "github"
              ? observed[key]
              : await batchPart(key, () => localChanges.activity(id));
          return activity === undefined ? null : ([key, activity] as const);
        }),
      );
      return Object.fromEntries(entries.filter((entry) => entry !== null));
    },

    /**
     * Every named tab's at-a-glance identity — title, author, state,
     * branches — in ONE budget-gated GraphQL call (design
     * `2026-09-03-tab-identity-design.md` §3). The tab strip's boot batch:
     * without it, a restored tab that was never activated this launch has no
     * way to learn its own title short of building its session, which is
     * three `gh` subprocesses and (cold) a bare clone.
     *
     * Deliberately NOT a PR-scoped route (`parsePrPath`), so it never reaches
     * `openTracked`: no session, no clone, no `poller.touch`. Same `?prs=`
     * parser, dedupe and cap as `GET /api/activity` above. Never throws for a
     * remote failure — the strip must paint whatever purr already has, so an
     * offline/rate-limited/refused call answers 200 with saved titles and a
     * `remote.status` that says why (`src/prIdentity.ts`).
     */
    "GET /api/prs/identity": async (url, _body, signal): Promise<PrIdentitiesPayload> => {
      // Each host answers its own PRs in one batch, the only one text references too (several
      // leave them unanswered); a local change answers from its provider.
      const prs = await dispatchedPrKeys(url.searchParams.get("prs"));
      const asked = askedByHost(prs);
      const only = hosts.only();
      const texts = only === undefined ? [] : parseTextRefs(url.searchParams.get("refs"));
      if (only !== undefined && texts.length > 0) {
        asked.set(only, [...(asked.get(only) ?? []), ...texts]);
      }
      const locals = await Promise.all(
        prs.map(async ({ key, id }) =>
          id.kind === "local"
            ? ([key, await batchPart(key, () => localChanges.identity(id))] as const)
            : null,
        ),
      );
      const localIdentities: Record<string, PrIdentity> = {};
      for (const entry of locals) if (entry?.[1]) localIdentities[entry[0]] = entry[1];
      if (asked.size === 0) {
        // Local changes only: nothing of any host's is read.
        return { identities: localIdentities, remote: { status: "ok", remaining: null } };
      }
      const answered = await identitiesOnHosts(asked, prs, signal);
      return { ...answered, identities: { ...answered.identities, ...localIdentities } };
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
      const { ref: text } = asOpenBody(body);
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
      const on = hostOfText(text, signal);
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
      const { text } = asResolveBody(body);
      return resolvePrText(text, {
        hostOf: (named) => hostOfText(named, signal),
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

    /** The cleanup of a page that doesn't know ids: it confirms by name. */
    "POST /api/storage/gc": async (_url, body): Promise<GcResult> => {
      if (!storage) throw new StorageDisabledError();
      const gcOptions: GcOptions = asGcBody(body);
      return storage.gc(gcOptions);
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
