// `POST /api/prs/resolve`: text naming a PR, read with the parsers that already read each form
// (`@purr/github-refs` for what the finder takes and the location hash's `pr` param, the launch
// target's resolution for a command-line argument), to a ref with its locator, or a reason.
//
// A URL is a PR only on the served host's origin, compared without fetching it; nothing here
// sends a request to a host the text names. Only a branch name reaches the network, as a lookup
// on the served host, the same one `purr <branch>` makes.

import type { PrResolveRefusal, PrResolveResult } from "@purr/api-types";
import {
  canonicalPrRef,
  isBareNumber,
  isUrlShaped,
  parsePrParam,
  parsePrRef,
} from "@purr/github-refs";

import { notAPullRequestOn } from "./github.ts";
import { refOfLocator, wireRef, type WireOf } from "./providers/github/wireKeys.ts";
import type { PrRef } from "./sessions.ts";

export interface PrResolveDeps {
  /** The served host, as `HostProfile.host`. */
  host: string;
  /** The served host's web origin: the only origin whose PR URLs name a PR. */
  origin: string;
  /**
   * The server's repo (`owner/name`), what a bare number scopes to; null outside a clone. Read
   * only for a bare number.
   */
  currentRepo: () => Promise<string | null>;
  /** A command-line argument's PR (`resolveLaunchTarget`): throws why when there is none. */
  resolveArgument: (text: string) => Promise<PrRef>;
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
  deps: Pick<PrResolveDeps, "origin" | "currentRepo">,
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
  host: string,
  ref: PrRef,
): { ref: WireOf<PrRef> } | { reason: string } => {
  const wired = wireRef(host, ref);
  return wired === undefined
    ? { reason: `no pull request has the number ${ref.number}` }
    : { ref: wired };
};

/**
 * The `pr` param of a location hash: a locator on the served host (`#pr=<locator>&…`), or the
 * legacy `owner/repo/N`; null when it names neither, undefined for text that is no such hash.
 */
const hashPr = (text: string, host: string): PrRef | null | undefined => {
  if (!text.startsWith("#")) return undefined;
  const params = new URLSearchParams(text.slice(1));
  const value = params.get("pr");
  if (value === null) return undefined;
  const located = refOfLocator(host, value);
  if (located !== null) return located;
  const pr = parsePrParam(value);
  return pr && canonicalPrRef(pr);
};

/**
 * The PR `input` names, or why none. Reasons never repeat a link (it can carry credentials).
 */
export const resolvePrText = async (
  input: string,
  deps: PrResolveDeps,
): Promise<PrResolveResult> => {
  const text = input.trim();
  if (!text) return refused("empty", "nothing to resolve");
  const found = (ref: PrRef): PrResolveResult => {
    const wired = wiredPrText(deps.host, ref);
    return "ref" in wired ? wired : refused("unresolved", wired.reason);
  };

  const fromHash = hashPr(text, deps.host);
  if (fromHash) return found(fromHash);
  if (fromHash === null) return refused("unresolved", "the location names no pull request");

  const read = await parsePrText(text, deps);
  if (read !== undefined)
    return "ref" in read ? found(read.ref) : refused(read.refusal, read.reason);
  try {
    return found(await deps.resolveArgument(text));
  } catch (error) {
    return refused("unresolved", error instanceof Error ? error.message : String(error));
  }
};
