// Client-side PR-reference helpers. A PR is the server's: the client holds the refs it was given
// (`PrRefPayload`) and names, keys and compares a PR only by its opaque `locator`, never by a key
// it spells itself. Text naming a PR (a paste, a link, a legacy hash) becomes a ref through
// `POST /api/prs/resolve`.

import { prApiPath, type PrRefPayload } from "@purr/api-types";

/**
 * A PR tab: the locator the server wrote, and the PR's details once the server has said them. A
 * link opens its tab at once with the locator alone (the client never reads a locator); the
 * details arrive with the tab's session (`SessionPayload.ref`).
 */
export type PrTab = Pick<PrRefPayload, "locator"> & Partial<Omit<PrRefPayload, "locator">>;

/** Whether the server has said the tab's PR details yet. */
export const hasDetails = (tab: PrTab): tab is PrRefPayload =>
  tab.repoPath !== undefined &&
  tab.repoName !== undefined &&
  tab.repoOwner !== undefined &&
  tab.number !== undefined;

/**
 * The ref alone out of a value that carries one (a search hit, a dashboard row): the store keeps
 * a plain ref as a tab, never a whole row.
 */
export const refOf = ({
  locator,
  repoPath,
  repoName,
  repoOwner,
  number,
  needsAccount,
  subjectsKey,
  webLinks,
  capabilities,
  providerName,
}: PrRefPayload): PrRefPayload => ({
  locator,
  repoPath,
  repoName,
  repoOwner,
  number,
  ...(needsAccount === undefined ? {} : { needsAccount }),
  ...(subjectsKey === undefined ? {} : { subjectsKey }),
  ...(webLinks === undefined ? {} : { webLinks }),
  ...(capabilities === undefined ? {} : { capabilities }),
  ...(providerName === undefined ? {} : { providerName }),
});

/** A PR's page path on its host, for `useWebUrl`'s builder: `/<owner>/<repo>/pull/<n>`. */
export const prPagePath = ({ repoPath, number }: PrRefPayload): string =>
  `/${repoPath}/pull/${number}`;

/** What a tab whose PR details the server has not said yet is called, wherever it is named. */
export const PR_LOADING_LABEL = "Loading…";

/** `owner/repo#n`: how a PR is named to a person. Display only; never a key. */
export const prLabel = (tab: PrTab): string =>
  hasDetails(tab) ? `${tab.repoPath}#${tab.number}` : PR_LOADING_LABEL;

/** The PR named in a sentence ("Could not open …"): its label, or "the PR" until it is known. */
export const prMention = (tab: PrTab): string => (hasDetails(tab) ? prLabel(tab) : "the PR");

/** `repo#n`: a PR's short name, the repo's own name as the server sends it. Display only. */
export const prShortLabel = (tab: PrTab): string =>
  hasDetails(tab) ? `${tab.repoName}#${tab.number}` : PR_LOADING_LABEL;

/**
 * The scope a read runs under: either a specific change/PR (`{ kind: "pr", pr }`), or the
 * explicit global scope (`{ kind: "global" }`) reserved for global surfaces (browse, landing,
 * account management). Never nullable, so a PR-scoped read can never silently fall back
 * to a global route.
 */
export type ReadScope = { readonly kind: "global" } | { readonly kind: "pr"; readonly pr: PrTab };

export const GLOBAL_READ_SCOPE: ReadScope = { kind: "global" };

export const prReadScope = (pr: PrTab): ReadScope => ({ kind: "pr", pr });

/** The PR a scope reads as, with whatever ref fields the client holds for it; none for global. */
export const scopePr = (scope: ReadScope | undefined): PrTab | undefined =>
  scope?.kind === "pr" ? scope.pr : undefined;

export const sameReadScope = (a: ReadScope, b: ReadScope): boolean =>
  a.kind === "global" ? b.kind === "global" : b.kind === "pr" && a.pr.locator === b.pr.locator;

export const readScopeKey = (scope: ReadScope): string =>
  scope.kind === "global" ? "global" : scope.pr.locator;

/**
 * A repo's read API path: `/api/pr/<locator>/repo/<owner>/<name>` for a PR scope, or
 * `/api/repos/<owner>/<name>` only for `{ kind: "global" }`. A PR scope never falls back to a
 * global read. Each part is percent-encoded; the one separator stays.
 */
export const repoReadPath = (scope: ReadScope, repoPath: string): string => {
  const encoded = encodeURIComponent(repoPath).replace(/%2F/gi, "/");
  return scope.kind === "global"
    ? `/api/repos/${encoded}`
    : `${prApiPath(scope.pr)}/repo/${encoded}`;
};

/** Whether `repoPath` is the PR's repo. Repo paths compare case-insensitively, as hosts do. */
export const isPrRepo = <T extends Partial<Pick<PrRefPayload, "repoPath">>>(
  pr: T | null | undefined,
  repoPath: string,
): pr is T => pr?.repoPath !== undefined && pr.repoPath.toLowerCase() === repoPath.toLowerCase();

/** Reads optional `needsAccount` from any ref-like value without unsafe assertions. */
export const directNeedsAccount = (ref: object | null | undefined): boolean | undefined =>
  ref != null && "needsAccount" in ref && typeof ref.needsAccount === "boolean"
    ? ref.needsAccount
    : undefined;
