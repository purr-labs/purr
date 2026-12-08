// Client-side PR-reference helpers. A PR is the server's: the client holds the refs it was given
// (`PrRefPayload`) and names, keys and compares a PR only by its opaque `locator`, never by a key
// it spells itself. Text naming a PR (a paste, a link, a legacy hash) becomes a ref through
// `POST /api/prs/resolve`.

import type { PrRefPayload } from "@purr/api-types";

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
}: PrRefPayload): PrRefPayload => ({
  locator,
  repoPath,
  repoName,
  repoOwner,
  number,
  ...(needsAccount === undefined ? {} : { needsAccount }),
  ...(subjectsKey === undefined ? {} : { subjectsKey }),
  ...(webLinks === undefined ? {} : { webLinks }),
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
 * A repo's API path (`/api/repos/<owner>/<name>`) from its `owner/name` path, which is used whole:
 * the client never splits it. Each part is percent-encoded; the one separator stays.
 */
export const repoApiPath = (repoPath: string): string =>
  `/api/repos/${encodeURIComponent(repoPath).replace(/%2F/gi, "/")}`;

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
