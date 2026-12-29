// Which provider serves a change, decided once, where a request (a route, a batch key, a launch
// or terminal argument) names it, and before any identity is chosen, a lease taken or a session
// opened. The answer is a `ChangeId`: GitHub's pull request on its host, or a change a
// registered local provider serves. Nothing about a request (its order, a live session, a
// header) moves the decision, and nothing falls back to GitHub: a locator a local provider would
// serve but does not is refused.
//
// The two kinds keep their own registries. GitHub's (sessions, bindings, the poller, identity,
// pending-review locks) stay keyed by its `PrRef`, hold one host's PRs and never see a local
// change; what changes of either kind or of several hosts share (wire refs and events, ownership,
// presence, stamps, undo, the write lane, artifacts) takes a `ChangeRef` and keys it with
// `changeKey`.

import type { DemoScenarioPayload, PrRefPayload, ProviderCapabilities } from "@purr/api-types";
import type { PrRef } from "@purr/github-refs";

import { normalizeHost } from "../account/hostProfile.ts";
import {
  GITHUB_PROVIDER,
  legacyKey,
  locator as prLocator,
  refFromLocator,
} from "./github/prKeys.ts";
import { githubWireName } from "./github/wireKeys.ts";
import {
  isLocalProviderName,
  localLocator,
  locatorProvider,
  parseLocalLocator,
} from "./localLocator.ts";
import type { LocalSource } from "./operations.ts";
import type { DisposerScope } from "../cache.ts";
import type { InsightService } from "../dependencies/insight.ts";

/** A GitHub pull request on a served host. */
export interface GitHubChangeId {
  readonly kind: "github";
  readonly provider: typeof GITHUB_PROVIDER;
  /** Its host, as `HostProfile.host`. */
  readonly host: string;
  readonly ref: PrRef;
}

/**
 * A registered local provider's change as its locator names it, validated, whether or not the
 * provider serves it now: what all its records (its state, receipts and ownership) are keyed by.
 */
export interface LocalChangeAddress {
  readonly kind: "local";
  /** The registered provider's name. */
  readonly provider: string;
  /** `<provider>:local:<name>#<number>`: what the wire names the change by. */
  readonly locator: string;
  readonly name: string;
  readonly number: number;
}

/** A local change its provider serves: its address, and what its provider shows it as. */
export interface LocalChangeId extends LocalChangeAddress {
  /** What the change's rows show as its owner and repository: display only, never a key. */
  readonly display: { readonly owner: string; readonly repo: string };
}

export type ChangeId = GitHubChangeId | LocalChangeId;

/**
 * A change as what several kinds or hosts share names it (events, stamps, the move cache): a
 * local change by its id, or a GitHub PR with its host. Named by its kind, never inferred from an
 * owner, repo and number, so a local change is never named as GitHub's, nor one host's PR as
 * another's. Every `ChangeId` is one.
 */
export type ChangeRef =
  | LocalChangeId
  | { readonly kind: "github"; readonly host: string; readonly ref: PrRef };

/** A change as its records are keyed (`changeKey`): a `ChangeRef`, or a local change's address. */
export type ChangeKeyRef = ChangeRef | LocalChangeAddress;

/** The GitHub PR `ref` on `host`, as a `ChangeRef`: for GitHub's own registries, which hold bare refs. */
export const githubChangeRef = (host: string, { owner, repo, number }: PrRef): ChangeRef => ({
  kind: "github",
  host: normalizeHost(host),
  ref: { owner, repo, number },
});

/**
 * The key of one change among every host's and provider's, in memory only. Only `changeKey` makes
 * one, so a bare `legacyKey`, which names a PR on no particular host, does not fit where a change
 * is shared.
 */
export type ChangeKey = string & { readonly __brand: "ChangeKey" };

/**
 * The key what several kinds or hosts share holds a change under: `github:<host>:<legacyKey>`
 * for a GitHub PR (a number 0 included, which no locator names), its locator for a local change.
 * The two never collide: no local provider is named `github`. Never a file's name, a wire value or
 * a message's word for the change (`changeName`).
 */
export const changeKey = (id: ChangeKeyRef): ChangeKey => {
  const key =
    id.kind === "github" ? `${GITHUB_PROVIDER}:${id.host}:${legacyKey(id.ref)}` : id.locator;
  // oxlint-disable-next-line no-unsafe-type-assertion -- the one place a `ChangeKey` is made
  return key as ChangeKey;
};

/**
 * How errors and logs name a change to a person: `owner/repo#n` for a GitHub PR, without its
 * host, a local change by its locator.
 */
export const changeName = (id: ChangeKeyRef): string =>
  id.kind === "github" ? legacyKey(id.ref) : id.locator;

/** The locator of a change that is open here: what the wire and purr's files name it by. */
export const locatorOf = (id: ChangeKeyRef): string => {
  if (id.kind === "local") return id.locator;
  const locator = prLocator(id.host, id.ref);
  // GitHub opens no pull request that no locator can name.
  if (locator === undefined) throw new Error(`no locator names ${changeName(id)}`);
  return locator;
};

/**
 * The locator of the change `key` is the key of, or null for a pull request no locator names:
 * `changeKey` spells the change as its locator does.
 */
export const locatorOfKey = (key: ChangeKey): string | null =>
  refFromLocator(key) === null && parseLocalLocator(key) === null ? null : key;

/**
 * A ref as the server sends it for one change: its locator, whether opening it needs a GitHub
 * account, and what its provider offers on it.
 */
export type WireRef = PrRefPayload & {
  needsAccount: boolean;
  subjectsKey: string;
  webLinks: boolean;
  capabilities: ProviderCapabilities;
  providerName: string;
};

/** GitHub as the user reads it, where a ref names its change's provider. */
export const GITHUB_PROVIDER_NAME = "GitHub";

/**
 * Whether serving a change of `kind` needs a GitHub account: GitHub's PRs do, a registered local
 * provider's changes never do. The one owner of that answer: a change's description carries it
 * (`ChangeDescription`), and a request is classified by it before any local lookup finishes
 * (`classifiedNeedsAccount`).
 */
export const kindNeedsAccount = (kind: ChangeId["kind"]): boolean => kind === "github";

/**
 * How the server serves one change: whether it needs an account (`kindNeedsAccount`), what its
 * provider offers on it, and the provider's name. The one description every ref, session payload
 * and route gate of the change reads.
 */
export interface ChangeDescription {
  readonly needsAccount: boolean;
  readonly capabilities: ProviderCapabilities;
  /** The change's provider as the user reads it ("GitHub", "Demo"). */
  readonly providerName: string;
  /**
   * Whether purr has several servers, so that a PR's scopes say which one it is on. Absent for a
   * local change, which is on none and in no scope.
   */
  readonly several?: boolean;
}

/**
 * How a GitHub server that offers `capabilities` serves each of its PRs, ready or not, being one
 * of `several` or the only one.
 */
export const describePr = (
  capabilities: ProviderCapabilities,
  { several }: { several: boolean },
): ChangeDescription => ({
  needsAccount: kindNeedsAccount("github"),
  capabilities,
  providerName: GITHUB_PROVIDER_NAME,
  several,
});

/**
 * `id` as a ref payload, carrying how it is `served`: the server's one answer for what the change
 * offers, the one its session carries too, and its provider's name. Every ref the server sends for one change goes out
 * through here, so a local change is always named by its own locator, never re-located as
 * GitHub's.
 */
export const wireRef = (id: ChangeId, served: ChangeDescription): WireRef => {
  const wired = wireRefOrNull(id, served);
  // A change dispatch decided came from a locator, and the served host names its own PRs.
  if (wired === null) throw new Error("no locator names this PR on the served host");
  return wired;
};

/**
 * `id` as `wireRef` sends it, or null for a GitHub PR no locator names (a number past what a
 * locator carries): for a ref the server read from text rather than from a locator, such as the
 * launch target's.
 */
export const wireRefOrNull = (id: ChangeId, served: ChangeDescription): WireRef | null => {
  if (id.kind === "local") {
    const { owner, repo } = id.display;
    return {
      locator: id.locator,
      repoPath: `${owner}/${repo}`,
      repoName: repo,
      repoOwner: owner,
      number: id.number,
      needsAccount: served.needsAccount,
      subjectsKey: id.provider,
      webLinks: false,
      capabilities: served.capabilities,
      providerName: served.providerName,
    };
  }
  const wired = githubWireName(id.host, id.ref, { several: served.several === true });
  return wired === undefined
    ? null
    : {
        ...wired,
        needsAccount: served.needsAccount,
        capabilities: served.capabilities,
        providerName: served.providerName,
      };
};

/**
 * The GitHub pull request `ref` on `host`: for what names a GitHub PR other than by a locator (a
 * launch target, a PR GitHub's own registries hold).
 */
export const githubChangeId = (host: string, ref: PrRef): GitHubChangeId => ({
  kind: "github",
  provider: GITHUB_PROVIDER,
  host: normalizeHost(host),
  ref: { owner: ref.owner, repo: ref.repo, number: ref.number },
});

/**
 * Change `number` of `change`'s provider and name, shown as `display`: for a change a local
 * provider's own operation published in `change`'s place (`DeclaredOutcome.replacedBy`), named
 * without asking the provider. Undefined when its parts name no locator.
 */
export const siblingChangeId = (
  change: LocalChangeAddress,
  number: number,
  display: LocalChangeId["display"],
): LocalChangeId | undefined => {
  const locator = localLocator({ provider: change.provider, name: change.name, number });
  if (locator === undefined) return undefined;
  return { kind: "local", provider: change.provider, name: change.name, number, locator, display };
};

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
 * Its changes are named only by locator: the retired owner/repo/number route shape is refused as
 * an outdated client (`parsePrPath`).
 */
export interface LocalProviderRegistration {
  /** The provider's name as the user reads it ("Demo"), in what it says; its registered name when none. */
  readonly label?: string;
  /** The provider's one column: every change's operations answer this same object. */
  readonly capabilities: ProviderCapabilities;
  /** Change `number` of `name`, or null when there is none. Reads only; changes nothing. */
  lookup(name: string, number: number): Promise<LocalChangeHandle | null>;
  /** The changes the provider offers to open, unasked (`LocalChangeOffer`). Reads only. */
  offers?(): Promise<readonly LocalChangeOffer[]>;
  /** The names of the operations the provider declares on its changes (`LocalSource.declared`). */
  readonly declares?: readonly string[];
  /**
   * Who acts in the provider's changes: what counts as "you" on its rows
   * (`AuthPayload.subjects`), before any of them is opened. None: nothing does.
   */
  readonly viewer?: string;
  /**
   * Where the package facts of the provider's changes come from, made once per server for its
   * `scope`: a provider whose packages no public source has (the demo's recorded sample) answers
   * them itself. None: the public sources, as for every other change.
   */
  readonly dependencyInsight?: (scope: DisposerScope) => InsightService;
}

/**
 * A change a local provider offers to open before anyone names it: listed on the landing page.
 * `tour`: the change comes with a guided tour. `scenario`: which of the demo's scenarios it is.
 */
export interface LocalChangeOffer {
  readonly name: string;
  readonly number: number;
  readonly title: string;
  readonly tour: boolean;
  /** The demo scenario the change belongs to, passed to the landing data as it is. */
  readonly scenario?: DemoScenarioPayload;
}

/** The registered local providers, by name. */
export type LocalProviders = ReadonlyMap<string, LocalProviderRegistration>;

/** Local provider `provider` as the user reads it: its label, else its registered name. */
export const providerLabel = (providers: LocalProviders, provider: string): string =>
  providers.get(provider)?.label ?? provider;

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

/** The refusal of change `locator`, which its registered `provider` does not serve. */
export const unservedChange = (provider: string, locator: string): ChangeRefusal => ({
  status: 404,
  code: "unserved-change",
  error: `${provider} serves no change ${locator}`,
});

/** A request naming a change this server does not serve: answered as its refusal. */
export class ChangeRefusedError extends Error {
  readonly refusal: ChangeRefusal;
  constructor(refusal: ChangeRefusal) {
    super(refusal.error);
    this.name = "ChangeRefusedError";
    this.refusal = refusal;
  }
}

/**
 * A change named by text, decided: served (`id`), or refused. A registered local provider's
 * change it does not serve is refused with its validated address (`unserved`), which a route
 * reading only the change's records may still serve (`ChangeRouteEntry.unserved`).
 */
export type Resolution =
  | { id: ChangeId }
  | { refused: ChangeRefusal; unserved?: LocalChangeAddress };

/**
 * A change named by text, decided without awaiting: GitHub's PR or a refusal at once, or a
 * registered local provider's change still to be looked up (`lookup`, which only that
 * provider's `lookup` makes asynchronous).
 */
export type Classified = Resolution | { lookup: () => Promise<Resolution> };

/**
 * A change named and decided without awaiting, as far as whether it needs an account depends on
 * it: a locator's classification (`Classified`) and a PR path's (`parsePrPath`) alike.
 */
export type AccountClassified =
  | { readonly lookup: unknown }
  | { readonly id: { readonly kind: ChangeId["kind"] } }
  | { readonly refused: unknown };

/**
 * Whether serving `classified`'s change needs a GitHub account (`kindNeedsAccount`): a registered
 * local provider's change still to be looked up never does, so even its lookup's failure is
 * answered without the account; GitHub's PR does, and so does a refusal of anything else named.
 */
export const classifiedNeedsAccount = (classified: AccountClassified): boolean => {
  if ("lookup" in classified) return false;
  return "id" in classified ? kindNeedsAccount(classified.id.kind) : true;
};

/** `classified` resolved: its lookup awaited when it has one. */
export const resolveClassified = (classified: Classified): Resolution | Promise<Resolution> =>
  "lookup" in classified ? classified.lookup() : classified;

/** Whether `text` names a change served without an account (`classifiedNeedsAccount`). */
export const servedWithoutAccount = (
  dispatch: Pick<ChangeDispatch, "classifyLocator">,
  text: string,
): boolean => !classifiedNeedsAccount(dispatch.classifyLocator(text.trim()));

export interface ChangeDispatch {
  /**
   * `locator` as `resolveLocator` decides it, with nothing awaited: GitHub's and refused
   * locators answer at once; a registered local provider's change is left to its `lookup`.
   */
  classifyLocator(locator: string): Classified;
  /**
   * The change `locator` names: a GitHub locator on a served host, or a registered local
   * provider's change its `lookup` finds. Anything else is refused: an invalid locator, or one
   * naming a provider nobody registered (400 `invalid-locator`), another GitHub host (404
   * `unserved-host`), a registered provider's change it does not find (404 `unserved-change`).
   */
  resolveLocator(locator: string): Promise<Resolution>;
  /** The registration serving `id`. */
  registrationOf(id: LocalChangeId): LocalProviderRegistration;
}

const refusal = (
  status: ChangeRefusal["status"],
  code: ChangeRefusal["code"],
  error: string,
): { refused: ChangeRefusal } => ({ refused: { status, code, error } });

/** The names of the hosts served, as they are now. */
export interface ServedHosts {
  names(): readonly string[];
  serves(host: string): boolean;
}

/** The hosts of a fixed set of names. */
const servedOf = (hosts: ReadonlySet<string>): ServedHosts => {
  // oxlint-disable-next-line purr/no-adhoc-state -- constant: the names of the hosts served
  const served = new Set([...hosts].map(normalizeHost));
  return { names: () => [...served], serves: (host) => served.has(host) };
};

/**
 * The server's one provider decision. `hosts` are the names of those served, a set or the server's
 * own, asked at each use: a PR of any other is refused, and none stands for one that is not named.
 */
export const createChangeDispatch = ({
  providers,
  hosts,
}: {
  providers: LocalProviders;
  hosts: ReadonlySet<string> | ServedHosts;
}): ChangeDispatch => {
  assertProviderNames(providers);
  const served = "serves" in hosts ? hosts : servedOf(hosts);

  const classifyLocator = (locator: string): Classified => {
    const provider = locatorProvider(locator);
    if (provider === GITHUB_PROVIDER) {
      const located = refFromLocator(locator);
      if (!located) return refusal(400, "invalid-locator", "invalid PR locator");
      if (!served.serves(located.host)) {
        const all = new Intl.ListFormat("en").format(served.names());
        return refusal(404, "unserved-host", `this purr serves ${all}, not ${located.host}`);
      }
      return { id: githubChangeId(located.host, located.ref) };
    }
    const registration = provider === null ? undefined : providers.get(provider);
    const parts = registration ? parseLocalLocator(locator) : null;
    if (!registration || !parts) {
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
        const address: LocalChangeAddress = {
          kind: "local",
          provider: parts.provider,
          locator,
          name: parts.name,
          number: parts.number,
        };
        if (!found) return { refused: unservedChange(parts.provider, locator), unserved: address };
        return { id: { ...address, display: found } };
      },
    };
  };

  return {
    classifyLocator,
    resolveLocator: async (locator) => resolveClassified(classifyLocator(locator)),
    registrationOf: (id) => {
      const registration = providers.get(id.provider);
      if (!registration) throw new Error(`no local provider ${id.provider} is registered`);
      return registration;
    },
  };
};
