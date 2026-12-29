// `POST /api/prs/resolve`: text naming a PR, read with the parsers that already read each form
// (`@purr/github-refs` for what the finder takes and the location hash's `pr` param, the launch
// target's resolution for a command-line argument), to a ref with its locator, or a reason.
//
// A locator and a URL say which host they are on; any other text is read on the only host served,
// and refused when there are several. A URL is a PR only on a served host's origin, compared
// without fetching it; nothing here sends a request to a host the text names. Only a branch name
// reaches the network, as a lookup on the host served, the same one `purr <branch>` makes.

import type { PrResolveRefusal, PrResolveResult } from "@purr/api-types";
import {
  canonicalPrRef,
  isBareNumber,
  isUrlShaped,
  parsePrParam,
  parsePrRef,
} from "@purr/github-refs";

import { notAPullRequestOn } from "./github.ts";
import {
  githubChangeId,
  type ChangeId,
  type Resolution,
  type WireRef,
} from "./providers/dispatch.ts";
import { locatorProvider } from "./providers/localLocator.ts";
import type { PrRef } from "./sessions.ts";

/** What reading text that names a PR only within one host takes from that host. */
export interface OpenTarget {
  /** The host's web origin, the only origin whose PR URLs name a PR of it. */
  readonly origin: string;
  /**
   * The server's repo on the host (`owner/name`), what a bare number scopes to; null outside a
   * clone. Read only for a bare number.
   */
  currentRepo(): Promise<string | null>;
  /** A command-line argument's PR (`resolveLaunchTarget`): throws why when there is none. */
  resolveArgument(text: string): Promise<PrRef>;
}

/** The host text naming a PR other than by its locator is read on. */
export interface PrTextHost {
  /** As `HostProfile.host`. */
  readonly host: string;
  /** Read only for text naming a PR on the host. */
  openTarget(): OpenTarget | Promise<OpenTarget>;
}

export interface PrResolveDeps {
  /** The host `text`, which holds no locator, is read on; undefined when it doesn't say which. */
  hostOf: (text: string) => PrTextHost | undefined;
  /** The change a locator names (the server's dispatcher): a served host's PR, or a local one. */
  resolveLocator: (locator: string) => Promise<Resolution>;
  /** The server's ref for a change (`wireRefOrNull` with its capabilities); null when none names it. */
  wire: (id: ChangeId) => WireRef | null;
}

const refused = (refusal: PrResolveRefusal, reason: string): PrResolveResult => ({
  ref: null,
  refusal,
  reason,
});

/** What the forms every PR text input takes read `text` as (`parsePrText`). */
export type PrTextRead =
  | { ref: PrRef }
  | { refusal: Extract<PrResolveRefusal, "not-on-host" | "needs-repo">; reason: string };

/**
 * The PR `text` names in the forms every PR text input takes: `owner/repo#N`, a PR URL on the
 * served host's origin, or a bare number scoped to the server's repo. A link on another origin
 * and a bare number outside a clone are refused with why; undefined for text of no such form,
 * which each input answers in its own way. Only a bare number reads the server's repo.
 */
export const parsePrText = async (
  text: string,
  deps: Pick<OpenTarget, "origin" | "currentRepo">,
): Promise<PrTextRead | undefined> => {
  const parsed = parsePrRef(text, { origin: deps.origin });
  if (parsed) return { ref: parsed };
  if (isUrlShaped(text)) return { refusal: "not-on-host", reason: notAPullRequestOn(deps.origin) };
  if (!isBareNumber(text)) return undefined;
  const scoped = parsePrRef(text, { currentRepo: await deps.currentRepo() });
  if (scoped) return { ref: scoped };
  return {
    refusal: "needs-repo",
    reason: `a bare number needs a repo — run purr inside a clone of it, or paste owner/repo#${text.replace(/\D/g, "")} or the PR URL`,
  };
};

/**
 * `ref` as a PR text input answers it, with its locator, or why it cannot be: only a PR a
 * locator can name is answered, so every answered locator routes (`refFromLocator`).
 */
export const wiredPrText = (
  wire: PrResolveDeps["wire"],
  host: string,
  ref: PrRef,
): { ref: WireRef } | { reason: string } => {
  const wired = wire(githubChangeId(host, ref));
  return wired === null
    ? { reason: `no pull request has the number ${ref.number}` }
    : { ref: wired };
};

/**
 * What `input` names a change by, as `resolvePrText` reads it: a location hash's decoded `pr`
 * param (`#pr=<locator>&…`, or the legacy `owner/repo/N`; `fromHash`), or the trimmed text
 * itself. The server classifies a resolve's change from this too, so a local change named either
 * way is answered without the account.
 */
export const prTextSubject = (input: string): { subject: string; fromHash: boolean } => {
  const text = input.trim();
  const param = text.startsWith("#") ? new URLSearchParams(text.slice(1)).get("pr") : null;
  return param === null ? { subject: text, fromHash: false } : { subject: param, fromHash: true };
};

/**
 * The change locator-shaped `text` names, as the dispatcher resolves it (`resolveLocator`), or
 * why none; undefined for text of no locator's shape. A locator is the dispatcher's, before
 * anything reads it as GitHub's: a local change's needs no repository lookup or account.
 */
export const locatedPrText = async (
  text: string,
  resolveLocator: PrResolveDeps["resolveLocator"],
): Promise<Resolution | undefined> =>
  locatorProvider(text) === null ? undefined : resolveLocator(text);

/**
 * The PR `input` names, or why none. Reasons never repeat a link (it can carry credentials).
 */
export const resolvePrText = async (
  input: string,
  deps: PrResolveDeps,
): Promise<PrResolveResult> => {
  const text = input.trim();
  if (!text) return refused("empty", "nothing to resolve");

  // A local change's locator never reaches a GitHub argument lookup. A location hash's `pr` is a
  // locator first, whichever provider it names; only then the legacy `owner/repo/N`.
  const { subject, fromHash } = prTextSubject(text);
  const located = await locatedPrText(subject, deps.resolveLocator);
  if (located !== undefined && "refused" in located) {
    const { code, error } = located.refused;
    return refused(code === "unserved-host" ? "not-on-host" : "unresolved", error);
  }
  if (located !== undefined) {
    const wired = deps.wire(located.id);
    return wired === null ? refused("unresolved", "no locator names this change") : { ref: wired };
  }
  const on = deps.hostOf(text);
  if (on === undefined) {
    return isUrlShaped(text)
      ? refused("not-on-host", "the PR URL given is on no server this purr serves")
      : refused("unresolved", "purr serves several servers: paste the PR's URL to say which");
  }
  const found = (ref: PrRef): PrResolveResult => {
    const wired = wiredPrText(deps.wire, on.host, ref);
    return "ref" in wired ? wired : refused("unresolved", wired.reason);
  };
  if (fromHash) {
    const param = parsePrParam(subject);
    const legacy = param && canonicalPrRef(param);
    if (legacy) return found(legacy);
    return refused("unresolved", "the location names no pull request");
  }

  const target = await on.openTarget();
  const read = await parsePrText(text, target);
  if (read !== undefined)
    return "ref" in read ? found(read.ref) : refused(read.refusal, read.reason);
  try {
    return found(await target.resolveArgument(text));
  } catch (error) {
    return refused("unresolved", error instanceof Error ? error.message : String(error));
  }
};
