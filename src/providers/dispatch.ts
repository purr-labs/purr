// Which provider serves a change, decided once, where a request (a route, a batch key, a launch
// or terminal argument) names it, and before any identity is chosen, a lease taken or a session
// opened. The answer is a `ChangeId`: GitHub's pull request on its host, or a change a
// registered local provider serves. Nothing about a request (its order, a live session, a
// header) moves the decision, and nothing falls back to GitHub: a locator a local provider would
// serve but does not is refused.
//
// The two kinds keep their own registries. GitHub's (sessions, bindings, the poller, identity,
// pending-review locks) stay keyed by its `PrRef` and never see a local change; the boundaries
// both kinds cross (wire refs and events, presence, UI state, stamps, undo, the move cache) take
// a `ChangeId` and key it with `changeKey`.

import type { PrRefPayload, ProviderCapabilities } from "@purr/api-types";
import { parsePrRef, type PrRef } from "@purr/github-refs";

import { normalizeHost } from "../account/hostProfile.ts";
import { GITHUB_PROVIDER, legacyKey, refFromLocator } from "./github/prKeys.ts";
import { githubWireRef } from "./github/wireKeys.ts";
import {
  isLocalProviderName,
  localLocator,
  locatorProvider,
  parseLocalLocator,
} from "./localLocator.ts";
import type { LocalSource } from "./operations.ts";

/** A GitHub pull request on the served host. */
export interface GitHubChangeId {
  readonly kind: "github";
  readonly provider: typeof GITHUB_PROVIDER;
  /** The served host, as `HostProfile.host`. */
  readonly host: string;
  readonly ref: PrRef;
}

/** A change a registered local provider serves, found by its `lookup`. */
export interface LocalChangeId {
  readonly kind: "local";
  /** The registered provider's name. */
  readonly provider: string;
  /** `<provider>:local:<name>#<number>`: what the wire names the change by. */
  readonly locator: string;
  readonly name: string;
  readonly number: number;
  /** What the change's rows show as its owner and repository: display only, never a key. */
  readonly display: { readonly owner: string; readonly repo: string };
}

export type ChangeId = GitHubChangeId | LocalChangeId;

/**
 * A change as the boundaries both kinds cross name it (events, stamps, the move cache): a local
 * change by its id, or a GitHub PR on the server's own host. Named by its kind, never inferred
 * from an owner, repo and number, so a local change is never named as GitHub's. Every
 * `ChangeId` is one.
 */
export type ChangeRef = LocalChangeId | { readonly kind: "github"; readonly ref: PrRef };

/** GitHub's PR `ref` as a `ChangeRef`: for GitHub's own registries, which hold only GitHub PRs. */
export const githubChangeRef = ({ owner, repo, number }: PrRef): ChangeRef => ({
  kind: "github",
  ref: { owner, repo, number },
});

/**
 * The key a boundary both kinds cross holds a change under: GitHub's legacy key (so its maps and
 * files are as they were), a local change's locator. The two never collide: a locator holds `:`,
 * a legacy key never does.
 */
export const changeKey = (id: ChangeRef): string =>
  id.kind === "github" ? legacyKey(id.ref) : id.locator;

/** A ref as the server sends it: its locator, and whether opening it needs a GitHub account. */
export type WireRef = PrRefPayload & {
  needsAccount: boolean;
  subjectsKey: string;
  webLinks: boolean;
};

/**
 * `id` as a ref payload. Every ref the server sends for a change goes out through here, so a
 * local change is always named by its own locator, never re-located as GitHub's.
 */
export const wireRef = (id: ChangeId): WireRef => {
  const wired = wireRefOrNull(id);
  // A change dispatch decided came from a locator, and the served host names its own PRs.
  if (wired === null) throw new Error("no locator names this PR on the served host");
  return wired;
};

/**
 * `id` as `wireRef` sends it, or null for a GitHub PR no locator names (a number past what a
 * locator carries): for a ref the server read from text rather than from a locator, such as the
 * launch target's.
 */
export const wireRefOrNull = (id: ChangeId): WireRef | null => {
  if (id.kind === "local") {
    const { owner, repo } = id.display;
    return {
      locator: id.locator,
      repoPath: `${owner}/${repo}`,
      repoName: repo,
      repoOwner: owner,
      number: id.number,
      needsAccount: false,
      subjectsKey: id.provider,
      webLinks: false,
    };
  }
  return githubWireRef(id.host, id.ref) ?? null;
};

/** The GitHub pull request `ref` on `host`: for entries that name GitHub explicitly (a triple). */
export const githubChangeId = (host: string, ref: PrRef): GitHubChangeId => ({
  kind: "github",
  provider: GITHUB_PROVIDER,
  host: normalizeHost(host),
  ref: { owner: ref.owner, repo: ref.repo, number: ref.number },
});

/** One change a local provider serves, as its `lookup` answers it. */
export interface LocalChangeHandle {
  /** The owner and repository the change's rows show. */
  readonly display: { readonly owner: string; readonly repo: string };
  /**
   * Opens the change's source, bound to this one change: its operations (whose `capabilities`
   * is the registration's own column) and its fetch. Called once per session build, by the
   * server only.
   */
  open(): Promise<LocalSource>;
}

/**
 * A local provider, registered with the server before any request names its changes.
 *
 * Register one only where the client names changes by locator; the legacy routes (a triple, the
 * global asset proxy) reach GitHub only.
 */
export interface LocalProviderRegistration {
  /** A local provider serves its changes with no GitHub account. */
  readonly needsAccount: false;
  /** The provider's one column: every change's operations answer this same object. */
  readonly capabilities: ProviderCapabilities;
  /** Change `number` of `name`, or null when there is none. Reads only; changes nothing. */
  lookup(name: string, number: number): Promise<LocalChangeHandle | null>;
  /** The names of the operations the provider declares on its changes (`LocalSource.declared`). */
  readonly declares?: readonly string[];
  /**
   * Who acts in the provider's changes: what counts as "you" on its rows
   * (`AuthPayload.subjects`), before any of them is opened. None: nothing does.
   */
  readonly viewer?: string;
}

/** The registered local providers, by name. */
export type LocalProviders = ReadonlyMap<string, LocalProviderRegistration>;

/**
 * A failure raised by a local provider's own code (its lookup, its change's open or fetch), with
 * the provider's error as `cause`: answered as that error is, and never taken for GitHub's.
 */
export class LocalProviderError extends Error {
  readonly provider: string;
  override readonly cause: unknown;
  constructor(provider: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "LocalProviderError";
    this.provider = provider;
    this.cause = cause;
  }
}

/** `work`, its failure attributed once to `provider`. */
export const fromProvider = async <T>(provider: string, work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    throw error instanceof LocalProviderError ? error : new LocalProviderError(provider, error);
  }
};

/** Throws unless every registered name is a local provider's (`isLocalProviderName`). */
export const assertProviderNames = (providers: LocalProviders): void => {
  for (const name of providers.keys()) {
    if (!isLocalProviderName(name)) throw new Error(`invalid local provider name: ${name}`);
  }
};

/** Why a change named by a locator is not served here: answered over HTTP as it is. */
export interface ChangeRefusal {
  status: 400 | 404;
  code: "invalid-locator" | "unserved-host" | "unserved-change";
  error: string;
}

/** A request naming a change this server does not serve: answered as its refusal. */
export class ChangeRefusedError extends Error {
  readonly refusal: ChangeRefusal;
  constructor(refusal: ChangeRefusal) {
    super(refusal.error);
    this.name = "ChangeRefusedError";
    this.refusal = refusal;
  }
}

/** A dispatched change: its id, or why none is served. */
export type Resolution = { id: ChangeId } | { refused: ChangeRefusal };

/**
 * A change named by text, decided without awaiting: GitHub's PR or a refusal at once, or a
 * registered local provider's change still to be looked up (`lookup`, which only that
 * provider's `lookup` makes asynchronous).
 */
export type Classified = Resolution | { lookup: () => Promise<Resolution> };

/** `classified` resolved: its lookup awaited when it has one. */
export const resolveClassified = (classified: Classified): Resolution | Promise<Resolution> =>
  "lookup" in classified ? classified.lookup() : classified;

export interface ChangeDispatch {
  /**
   * `locator` as `resolveLocator` decides it, with nothing awaited: GitHub's and refused
   * locators answer at once; a registered local provider's change is left to its `lookup`.
   */
  classifyLocator(locator: string): Classified;
  /** Text as `resolveText` decides it, with nothing awaited (as `classifyLocator`). */
  classifyText(text: string, options?: { currentRepo?: string | null }): Classified | null;
  /**
   * The change `locator` names: a GitHub locator on the served host, or a registered local
   * provider's change its `lookup` finds. Anything else is refused: an invalid locator, or one
   * naming a provider nobody registered (400 `invalid-locator`), another GitHub host (404
   * `unserved-host`), a registered provider's change it does not find (404 `unserved-change`).
   */
  resolveLocator(locator: string): Promise<Resolution>;
  /**
   * The change text names: a locator (as `resolveLocator`), else a GitHub pull request as
   * `parsePrRef` reads it on the served origin (with `currentRepo` for a bare number). Null for
   * text naming neither, which an entry may still resolve on GitHub (a branch name).
   */
  resolveText(text: string, options?: { currentRepo?: string | null }): Promise<Resolution | null>;
  /** The GitHub PR `ref` on the served host: for the entries that name GitHub (a triple). */
  github(ref: PrRef): GitHubChangeId;
  /** The registration serving `id`. */
  registrationOf(id: LocalChangeId): LocalProviderRegistration;
}

const refusal = (
  status: ChangeRefusal["status"],
  code: ChangeRefusal["code"],
  error: string,
): { refused: ChangeRefusal } => ({ refused: { status, code, error } });

/**
 * The server's one provider decision. `host` and `origin` are the served GitHub host's (read
 * only for what names GitHub, so a local change reads no account).
 */
export const createChangeDispatch = ({
  providers,
  host,
  origin,
}: {
  providers: LocalProviders;
  host: () => string;
  origin: () => string;
}): ChangeDispatch => {
  assertProviderNames(providers);

  const classifyLocator = (locator: string): Classified => {
    const provider = locatorProvider(locator);
    if (provider === GITHUB_PROVIDER) {
      const located = refFromLocator(locator);
      if (!located) return refusal(400, "invalid-locator", "invalid PR locator");
      const served = normalizeHost(host());
      if (located.host !== served) {
        return refusal(404, "unserved-host", `this purr serves ${served}, not ${located.host}`);
      }
      return { id: githubChangeId(served, located.ref) };
    }
    const registration = provider === null ? undefined : providers.get(provider);
    const parts = registration ? parseLocalLocator(locator) : null;
    const canonical = parts ? localLocator(parts) : undefined;
    if (!registration || !parts || canonical === undefined) {
      return refusal(400, "invalid-locator", "invalid PR locator");
    }
    return {
      lookup: async () => {
        // The handle's fields are the provider's code too (a getter may run), so they are read
        // inside the attribution, never after it.
        const found = await fromProvider(parts.provider, async () => {
          const handle = await registration.lookup(parts.name, parts.number);
          return handle ? { owner: handle.display.owner, repo: handle.display.repo } : null;
        });
        if (!found) {
          return refusal(404, "unserved-change", `${parts.provider} serves no change ${locator}`);
        }
        return {
          id: {
            kind: "local",
            provider: parts.provider,
            locator: canonical,
            name: parts.name,
            number: parts.number,
            display: found,
          },
        };
      },
    };
  };

  const classifyText = (
    input: string,
    options: { currentRepo?: string | null } = {},
  ): Classified | null => {
    const text = input.trim();
    if (locatorProvider(text) !== null) return classifyLocator(text);
    const ref = parsePrRef(text, {
      origin: origin(),
      ...(options.currentRepo === undefined ? {} : { currentRepo: options.currentRepo }),
    });
    return ref ? { id: githubChangeId(host(), ref) } : null;
  };

  return {
    classifyLocator,
    classifyText,
    resolveLocator: async (locator) => resolveClassified(classifyLocator(locator)),
    resolveText: async (text, options) => {
      const classified = classifyText(text, options);
      return classified === null ? null : resolveClassified(classified);
    },
    github: (ref) => githubChangeId(host(), ref),
    registrationOf: (id) => {
      const registration = providers.get(id.provider);
      if (!registration) throw new Error(`no local provider ${id.provider} is registered`);
      return registration;
    },
  };
};
