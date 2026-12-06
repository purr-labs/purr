// Client-side PR-reference helpers. A PR is the server's: the client holds the refs it was given
// (`PrRefPayload`) and names, keys and compares a PR only by its opaque `locator`, never by a key
// it spells itself. Text naming a PR (a paste, a link, a legacy hash) becomes a ref through
// `POST /api/prs/resolve`.

import type { PrRefPayload } from "@purr/api-types";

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
}: PrRefPayload): PrRefPayload => ({ locator, repoPath, repoName, repoOwner, number });

/** A PR's page path on its host, for `useWebUrl`'s builder: `/<owner>/<repo>/pull/<n>`. */
export const prPagePath = ({ repoPath, number }: PrRefPayload): string =>
  `/${repoPath}/pull/${number}`;

/** `owner/repo#n`: how a PR is named to a person. Display only; never a key. */
export const prLabel = ({ repoPath, number }: PrRefPayload): string => `${repoPath}#${number}`;

/**
 * A repo's API path (`/api/repos/<owner>/<name>`) from its `owner/name` path, which is used whole:
 * the client never splits it. Each part is percent-encoded; the one separator stays.
 */
export const repoApiPath = (repoPath: string): string =>
  `/api/repos/${encodeURIComponent(repoPath).replace(/%2F/gi, "/")}`;

/** Whether `repoPath` is the PR's repo. Repo paths compare case-insensitively, as hosts do. */
export const isPrRepo = <T extends Pick<PrRefPayload, "repoPath">>(
  pr: T | null | undefined,
  repoPath: string,
): pr is T => pr != null && pr.repoPath.toLowerCase() === repoPath.toLowerCase();
