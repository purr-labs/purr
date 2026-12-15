// What the server's answers send in place of a PR's parts or an identity id, spelled out for tests
// (not built with the server's own formatters, so a test pins the spelling too).

/**
 * `value` (a PR ref, or an event naming one) as it goes out: its owner and repo give way to its
 * locator (case-folded), `repoPath`, `repoName` and `repoOwner` (all as the provider spells them); every other
 * field stays, that opening it needs a GitHub account, and that GitHub's subjects say who "you"
 * are on it.
 */
export const located = <T extends { owner: string; repo: string; number: number }>(
  value: T,
  host = "github.com",
): Omit<T, "owner" | "repo"> & {
  locator: string;
  repoPath: string;
  repoName: string;
  repoOwner: string;
  needsAccount: true;
  subjectsKey: "github";
  webLinks: true;
} => {
  const { owner, repo, ...rest } = value;
  const repoPath = `${owner}/${repo}`;
  return {
    ...rest,
    locator: `github:${host}:${repoPath.toLowerCase()}#${value.number}`,
    repoPath,
    repoName: repo,
    repoOwner: owner,
    needsAccount: true,
    subjectsKey: "github",
    webLinks: true,
  };
};

/** `value` (anything naming an identity by `userId`) as it goes out: by its identity key. */
export const keyed = <T extends { userId: string }>(
  value: T,
  host = "github.com",
): Omit<T, "userId"> & { identityKey: string } => {
  const { userId, ...rest } = value;
  return { ...rest, identityKey: `github:${host}:${encodeURIComponent(userId)}` };
};
