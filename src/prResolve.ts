// `POST /api/prs/resolve`: text naming a PR, read with the parsers that already read each form
// (`@purr/github-refs` for what the finder takes and the location hash's `pr` param, the launch
// target's resolution for a command-line argument), to a ref with its locator, or a reason.
//
// A URL is a PR only on the served host's origin, compared without fetching it; nothing here
// sends a request to a host the text names. Only a branch name reaches the network, as a lookup
// on the served host, the same one `purr <branch>` makes.

import type { PrResolveRefusal, PrResolveResult } from "@purr/api-types";
import { canonicalPrRef, isUrlShaped, parsePrParam, parsePrRef } from "@purr/github-refs";

import { notAPullRequestOn } from "./github.ts";
import { wireRef, type Resolution } from "./providers/dispatch.ts";
import { githubWireRef, refOfLocator } from "./providers/github/wireKeys.ts";
import { locatorProvider } from "./providers/localLocator.ts";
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
  /** The change a locator names (the server's dispatcher): GitHub's on this host, or a local one. */
  resolveLocator: (locator: string) => Promise<Resolution>;
}

const refused = (refusal: PrResolveRefusal, reason: string): PrResolveResult => ({
  ref: null,
  refusal,
  reason,
});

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
  // Only a PR a locator can name is found: every answered locator routes (`refFromLocator`).
  const found = (ref: PrRef): PrResolveResult => {
    const wired = githubWireRef(deps.host, ref);
    return wired === undefined
      ? refused("unresolved", `no pull request has the number ${ref.number}`)
      : { ref: wired };
  };

  // Locator-shaped text is the dispatcher's, before anything reads it as GitHub's: a local
  // change's locator never reaches a GitHub argument lookup.
  if (locatorProvider(text) !== null) {
    const resolution = await deps.resolveLocator(text);
    if ("refused" in resolution) {
      const { code, error } = resolution.refused;
      return refused(code === "unserved-host" ? "not-on-host" : "unresolved", error);
    }
    return { ref: wireRef(resolution.id) };
  }

  const fromHash = hashPr(text, deps.host);
  if (fromHash) return found(fromHash);
  if (fromHash === null) return refused("unresolved", "the location names no pull request");

  const parsed = parsePrRef(text, { origin: deps.origin });
  if (parsed) return found(parsed);
  if (isUrlShaped(text)) return refused("not-on-host", notAPullRequestOn(deps.origin));
  if (/^#?\d+$/.test(text)) {
    // Only a bare number needs the server's repo, so only it reads it.
    const scoped = parsePrRef(text, { currentRepo: await deps.currentRepo() });
    if (scoped) return found(scoped);
    return refused(
      "needs-repo",
      `a bare number needs a repo — run purr inside a clone of it, or paste owner/repo#${text.replace(/\D/g, "")} or the PR URL`,
    );
  }
  try {
    return found(await deps.resolveArgument(text));
  } catch (error) {
    return refused("unresolved", error instanceof Error ? error.message : String(error));
  }
};
