import { canonicalWebOrigin, urlHostOf, urlInput, writtenAuthority } from "@purr/github-refs";
import { hostProfile, normalizeHost, isValidHost } from "./hostProfile.ts";

/**
 * The GitHub host purr acts against, chosen once at startup (spec §4.1):
 * `GH_HOST`, else the host of a host-qualified `GH_REPO`, else the host of an
 * explicit PR URL on the command line, else `github.com`. Two inputs naming
 * different hosts is an error naming both — never a silent choice, since the
 * losing input's repository names would be read on the wrong host. A
 * malformed `GH_HOST` or `GH_REPO` is an error too, for the same reason.
 * Hosts keep their port (`ghe.example:8443` is its own destination).
 *
 * Two inputs name the same host when their web origins agree canonically
 * (`ghe.example:443` and `ghe.example`) and so do the API endpoints each
 * spelling selects: `github.com:443` and `acme.ghe.com:443` select a
 * GHES-style API, not github.com's or the tenant's, so they still conflict
 * with `github.com` and `acme.ghe.com`. The first input's spelling is kept,
 * since accounts and storage are keyed by it. A host with no valid web origin
 * (an out-of-range port) is refused.
 */
export const selectHost = (input: {
  env: { GH_HOST?: string; GH_REPO?: string };
  prUrl?: string;
}): { host: string } | { error: string } => {
  const named: { source: string; host: string }[] = [];

  const ghHost = input.env.GH_HOST?.trim();
  if (ghHost) {
    if (ghHost.includes("/")) {
      return { error: `GH_HOST must be a hostname (e.g. ghe.example), not a URL: "${ghHost}"` };
    }
    if (!isValidHost(ghHost)) {
      return { error: `GH_HOST: invalid host "${ghHost}"` };
    }
    named.push({ source: "GH_HOST", host: normalizeHost(ghHost) });
  }

  const ghRepo = input.env.GH_REPO?.trim();
  if (ghRepo) {
    const repoHost = ghRepoHost(ghRepo);
    if (repoHost === undefined) {
      return {
        error: `GH_REPO: expected "[HOST/]OWNER/REPO" or a repository URL, got "${ghRepo}"`,
      };
    }
    if (repoHost !== null) named.push({ source: "GH_REPO", host: repoHost });
  }

  if (input.prUrl !== undefined) {
    // Classified by the one URL rule: ordinary text (a number, `o/r#1`, a branch) names no
    // host; a URL must be usable and name a host purr can use, never fall back to github.com.
    const link = urlInput(input.prUrl);
    if (link.kind === "unusable") {
      return { error: "the PR URL given is not usable: pass an http(s) link without credentials" };
    }
    if (link.kind === "web") {
      const host = writtenAuthority(input.prUrl);
      if (host === null || !isValidHost(host)) {
        return { error: "the PR URL given names a host purr cannot use" };
      }
      named.push({ source: "the PR URL", host: normalizeHost(host) });
    }
  }

  const endpoints = new Map<string, string>();
  for (const { source, host } of named) {
    const key = endpointKey(host);
    if (key === null) return { error: `${source}: "${host}" is not a valid web address` };
    endpoints.set(host, key);
  }

  const first = named[0];
  if (first === undefined) return { host: "github.com" };
  const conflict = named.find((entry) => endpoints.get(entry.host) !== endpoints.get(first.host));
  if (conflict !== undefined) {
    return {
      error: `${first.source} names ${first.host} but ${conflict.source} names ${conflict.host}; purr can use one GitHub host at a time.`,
    };
  }
  return { host: first.host };
};

/** A URL in one spelling (default port dropped, host lowercased). */
const canonicalUrl = (value: string | null): string | null =>
  value === null ? null : new URL(value).href;

/**
 * What a host spelling selects, canonically: its web origin and its API
 * endpoints, each URL in one spelling (default port dropped). Null when the
 * host has no valid web origin.
 */
const endpointKey = (host: string): string | null => {
  const profile = hostProfile(host);
  const origin = canonicalWebOrigin(profile.web);
  if (origin === null) return null;
  return JSON.stringify([
    origin,
    canonicalUrl(profile.rest),
    canonicalUrl(profile.graphql),
    canonicalUrl(profile.uploads),
  ]);
};

/**
 * The host a `GH_REPO` value names, in the forms gh accepts
 * (`ghrepo.FromFullNameWithHost`): `OWNER/REPO` (null: no host), `HOST/OWNER/REPO`,
 * or a git URL (`https://…`, `ssh://…`, `git@host:owner/repo`). Undefined when malformed.
 */
const ghRepoHost = (value: string): string | null | undefined => {
  const scp = /^[^@/\s]+@([^:/\s]+):[^/\s]+\/[^/\s]+$/.exec(value);
  if (scp?.[1]) return isValidHost(scp[1]) ? normalizeHost(scp[1]) : undefined;
  if (value.includes("://")) {
    try {
      const url = new URL(value);
      const segments = url.pathname.split("/").filter(Boolean);
      // An ssh port (`ssh://git@host:22/…`) is git's, not the API's: keep only the hostname.
      const host = urlHostOf(url);
      return host && segments.length === 2 && isValidHost(host) ? normalizeHost(host) : undefined;
    } catch {
      return undefined;
    }
  }
  const parts = value.split("/");
  if (parts.some((part) => part === "")) return undefined;
  if (parts.length === 2) return null;
  if (parts.length === 3 && parts[0])
    return isValidHost(parts[0]) ? normalizeHost(parts[0]) : undefined;
  return undefined;
};
