// What the server's answers send in place of a PR's parts or an identity id, spelled out for tests
// (not built with the server's own formatters, so a test pins the spelling too).

import type { PrScopesPayload } from "@purr/api-types";

/** The scopes of a PR of `owner/repo` on `host`, purr's only server, spelled out. */
export const scopesOf = (owner: string, repo: string, host = "github.com"): PrScopesPayload => {
  const name = owner.toLowerCase();
  const repoPath = `${name}/${repo.toLowerCase()}`;
  const ofOwner = {
    scope: `owner:${host}/${name}`,
    kind: "owner",
    label: name,
    wider: { scope: "all", kind: "all", label: "Everywhere" },
  } as const;
  return {
    repo: {
      scope: `repo:${host}/${repoPath}`,
      kind: "repo",
      label: repoPath,
      wider: ofOwner,
      repoPath,
    },
    owner: ofOwner,
  };
};

/**
 * `value` (a PR ref, or an event naming one) as it goes out: its owner and repo give way to its
 * locator (case-folded), `repoPath`, `repoName` and `repoOwner` (all as the provider spells them) and its scopes; every other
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
  scopes: PrScopesPayload;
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
    scopes: scopesOf(owner, repo, host),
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
