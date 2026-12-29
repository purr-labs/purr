// Base repository resolution and PR finder reproducing GitHub CLI (gh) v2.102.0 behavior.
//
// Sources in cli/cli v2.102.0:
// - GH_REPO override: pkg/cmdutil/repo_override.go:50-70, cli/go-gh/v2/pkg/repository/repository.go:125
// - SSH alias resolution: cli/go-gh/v2/pkg/ssh/ssh.go:34-95
// - Remote URL parsing: git/url.go:27-56, internal/ghrepo/repo.go:61-71
// - Remote sorting: context/remote.go:63-83
// - Base repo resolution: context/context.go:59-75, pkg/cmd/factory/remote_resolver.go:31-78
// - Finder current branch & refs/pull/N/head tracking: pkg/cmd/pr/shared/finder.go:110-145
// - Push target determination: pkg/cmd/pr/shared/find_refs_resolution.go:270-345
// - Finder query & default branch exclusion: pkg/cmd/pr/shared/finder.go:250-285

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { urlHostOf } from "@purr/github-refs";
import { isSameServer } from "./account/hostProfile.ts";
import type { GitRunner } from "./git.ts";
import { inDir } from "./git.ts";
import type { GitHub } from "./github.ts";
import { createCache, type DisposerScope } from "./cache.ts";

const execFileAsync = promisify(execFile);

export type SshRunner = (
  file: string,
  args: string[],
  options?: { maxBuffer?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export interface RepoResolver {
  sshHostOf: (alias: string) => Promise<string>;
}

export const resolveSshAlias = async (
  alias: string,
  runner: SshRunner = execFileAsync,
): Promise<string> => {
  // ssh would read it as an option; git refuses such a host too.
  if (alias.startsWith("-")) return alias;
  const { stdout } = await runner("ssh", ["-G", alias], {
    maxBuffer: 1024 * 1024,
  });
  for (const line of stdout.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] === "hostname" && parts[1]) {
      const resolved = parts[1].toLowerCase();
      // cli/go-gh/v2/pkg/ssh/ssh.go:41: ssh.github.com normalizes to github.com
      return resolved === "ssh.github.com" ? "github.com" : resolved;
    }
  }
  return alias;
};

/**
 * Creates a scoped SSH host alias resolver.
 * With no scope supplied, resolution is uncached (Contract 6).
 */
export const createRepoResolver = (deps?: {
  scope?: DisposerScope;
  runner?: SshRunner;
}): RepoResolver => {
  const runner = deps?.runner ?? execFileAsync;
  if (!deps?.scope) {
    return {
      sshHostOf: async (alias: string): Promise<string> => {
        try {
          return await resolveSshAlias(alias, runner);
        } catch {
          return alias;
        }
      },
    };
  }

  const cache = createCache<string, string>(
    {
      name: "ssh-host",
      invalidation: { on: "never", why: "local SSH host alias configuration" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 100,
    },
    { scope: deps.scope },
    (k) => k,
  );

  return {
    sshHostOf: async (alias: string): Promise<string> => {
      const key = alias.toLowerCase();
      try {
        const answer = await cache.get(key, async () => {
          const resolved = await resolveSshAlias(alias, runner);
          return { kind: "ok", value: resolved };
        });
        return answer.value;
      } catch {
        return alias;
      }
    },
  };
};

/**
 * Default SSH host resolver without a scope: uncached per Contract 6.
 */
export const defaultSshHostOf = async (alias: string): Promise<string> => {
  try {
    return await resolveSshAlias(alias, execFileAsync);
  } catch {
    return alias;
  }
};

/**
 * `defaultSshHostOf`, its ssh ended when `signal` aborts: it then rejects with the signal's
 * reason, so that no alias is taken for a server's name.
 */
export const sshHostOfUntil =
  (signal: AbortSignal) =>
  async (alias: string): Promise<string> => {
    try {
      return await resolveSshAlias(alias, (file, args, options) =>
        execFileAsync(file, args, { ...options, signal }),
      );
    } catch {
      signal.throwIfAborted();
      return alias;
    }
  };

/** The schemes git itself fetches with. What a remote helper makes of any other is not known. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: git's own URL schemes
const GIT_SCHEMES: ReadonlySet<string> = new Set([
  "https",
  "http",
  "ssh",
  "git+ssh",
  "ssh+git",
  "git",
  "ftp",
  "ftps",
  "file",
]);

/** Whether `url` is one git itself fetches: a path and ssh's short form have no scheme. */
export const isGitUrl = (url: string): boolean => {
  const scheme = /^([^:/]+):\/\//.exec(url)?.[1];
  return scheme === undefined || GIT_SCHEMES.has(scheme.toLowerCase());
};

/**
 * Parses a remote URL or GH_REPO string into `{ host, owner, repo }`.
 * Reproduces git/url.go:27-56 and internal/ghrepo/repo.go:61-71.
 * Owner and repo preserve original case (find_refs_resolution.go:107),
 * while host is lowercased. A URL of a scheme git does not fetch with (`isGitUrl`) names no
 * repository, gh's own git+https aside. Only ssh schemes translate via sshHostOf (cli/go-gh pkg/ssh/ssh.go:28).
 */
export const parseRepoUrl = async (
  rawUrl: string,
  sshHostOf: (alias: string) => Promise<string>,
  fallbackHost = "github.com",
): Promise<{ host: string; owner: string; repo: string } | null> => {
  let urlStr = rawUrl.trim();
  if (!urlStr) return null;

  let isSsh = false;
  let host = "";
  let pathname = "";

  // 1. SCP-like syntax: [user@]host:owner/repo[.git]
  // git/url.go:27-40: !isPossibleProtocol(rawURL) && strings.ContainsRune(rawURL, ':') && !strings.ContainsRune(rawURL, '\\')
  const scpMatch = /^(?:([a-zA-Z0-9._-]+)@)?([a-zA-Z0-9._-]+):([^/\\].*)$/.exec(urlStr);
  if (scpMatch && !urlStr.includes("://")) {
    isSsh = true;
    host = scpMatch[2]!;
    pathname = scpMatch[3]!;
  } else if (urlStr.includes("://")) {
    // 2. Protocol URL: https://, ssh://, git://, git+ssh://, git+https://
    try {
      if (/^(?:git\+ssh|ssh\+git):\/\//.test(urlStr)) {
        urlStr = "ssh://" + urlStr.slice("git+ssh://".length);
      } else if (urlStr.startsWith("git+https://")) {
        urlStr = "https://" + urlStr.slice("git+https://".length);
      }
      if (!isGitUrl(urlStr)) return null;
      const parsed = new URL(urlStr);
      // Only ssh protocol goes through ssh alias translation (cli/go-gh pkg/ssh/ssh.go:28)
      isSsh = parsed.protocol === "ssh:";
      host = urlHostOf(parsed);
      pathname = parsed.pathname.replace(/^\/+/, "");
    } catch {
      return null;
    }
  } else {
    // 3. Bare [HOST/]OWNER/REPO without protocol or colons
    const parts = urlStr.split("/").filter(Boolean);
    if (parts.length === 2) {
      return {
        host: fallbackHost.toLowerCase(),
        owner: parts[0]!,
        repo: parts[1]!.replace(/\.git$/, ""),
      };
    }
    if (parts.length === 3) {
      return {
        host: parts[0]!.toLowerCase(),
        owner: parts[1]!,
        repo: parts[2]!.replace(/\.git$/, ""),
      };
    }
    return null;
  }

  if (isSsh) {
    const resolved = (await sshHostOf(host)).toLowerCase();
    host = resolved === "ssh.github.com" ? "github.com" : resolved;
  } else {
    host = host.toLowerCase();
  }

  pathname = pathname.replace(/\.git$/, "");
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length !== 2) return null;

  return {
    host,
    owner: parts[0]!,
    repo: parts[1]!,
  };
};

/**
 * Compares two repositories case-insensitively, matching internal/ghrepo/repo.go:78-83 (ghrepo.IsSame).
 */
export const isSameRepo = (
  a: { owner: string; repo: string; host?: string },
  b: { owner: string; repo: string; host?: string },
): boolean =>
  a.owner.toLowerCase() === b.owner.toLowerCase() &&
  a.repo.toLowerCase() === b.repo.toLowerCase() &&
  (a.host === undefined || b.host === undefined || a.host.toLowerCase() === b.host.toLowerCase());

/**
 * Computes remote precedence score matching context/remote.go:63-74.
 * upstream: 3 > github: 2 > origin: 1 > others: 0
 */
const remoteSortScore = (name: string): number => {
  switch (name.toLowerCase()) {
    case "upstream":
      return 3;
    case "github":
      return 2;
    case "origin":
      return 1;
    default:
      return 0;
  }
};

interface ParsedRemote {
  name: string;
  url: string;
  host: string;
  owner: string;
  repo: string;
  resolved?: string;
}

export class ForeignHostError extends Error {
  readonly host: string;
  constructor(host: string) {
    super(`Set GH_HOST=${host} to use purr with GitHub Enterprise`);
    this.name = "ForeignHostError";
    this.host = host;
  }
}

export interface ResolveBaseRepoDeps {
  git: Pick<GitRunner, "tryRun">;
  env: NodeJS.ProcessEnv;
  host: string;
  sshHostOf: (alias: string) => Promise<string>;
  onForeignHost?: (host: string) => void;
}

/**
 * Resolves the base repository reproducing gh v2.102.0:
 * 1. GH_REPO env variable (must be valid format and match host, never falls through to remotes)
 * 2. remote.<r>.gh-resolved on host-filtered remotes ("base" marks that remote; "owner/repo" names the repository)
 * 3. Remotes in upstream > github > origin > others order matching host
 */
export const resolveBaseRepo = async (
  deps: ResolveBaseRepoDeps,
  cwd: string,
): Promise<{ owner: string; repo: string } | null> => {
  // 1. GH_REPO override (cli/cli pkg/cmdutil/repo_override.go:50-70, cli/go-gh pkg/repository/repository.go:125)
  if (deps.env.GH_REPO !== undefined && deps.env.GH_REPO !== "") {
    const rawVal = deps.env.GH_REPO;
    const ghRepoEnv = rawVal.trim();
    if (!ghRepoEnv) {
      throw new Error(`expected the "[HOST/]OWNER/REPO" format, got "${rawVal}"`);
    }

    const parsed = await parseRepoUrl(ghRepoEnv, deps.sshHostOf, deps.host);
    if (!parsed) {
      throw new Error(`expected the "[HOST/]OWNER/REPO" format, got "${rawVal}"`);
    }

    if (!isSameServer(parsed.host, deps.host)) {
      throw new Error(`GH_REPO host "${parsed.host}" does not match account host "${deps.host}"`);
    }

    return { owner: parsed.owner, repo: parsed.repo };
  }

  // 2. Ensure inside a git repository
  const gitDir = await deps.git.tryRun(inDir(cwd, ["rev-parse", "--git-dir"]));
  if (gitDir === null) return null;

  // 3. Read remote resolution config: remote.<name>.gh-resolved (git/client.go:154-166)
  const resolvedOutput = await deps.git.tryRun(
    inDir(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
  );
  const resolvedMap = new Map<string, string>();
  if (resolvedOutput) {
    for (const line of resolvedOutput.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const spaceIdx = trimmed.indexOf(" ");
      if (spaceIdx === -1) continue;
      const key = trimmed.slice(0, spaceIdx);
      const val = trimmed.slice(spaceIdx + 1).trim();
      const match = /^remote\.(.*)\.gh-resolved$/.exec(key);
      if (match?.[1]) {
        resolvedMap.set(match[1], val);
      }
    }
  }

  // 4. Read git remotes: git remote -v
  const remoteOutput = await deps.git.tryRun(inDir(cwd, ["remote", "-v"]));
  const remotesRaw = new Map<string, { fetchUrl?: string; pushUrl?: string }>();
  if (remoteOutput) {
    for (const line of remoteOutput.split("\n")) {
      const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
      if (!match?.[1] || !match[2] || !match[3]) continue;
      const name = match[1];
      const url = match[2];
      const type = match[3];
      const entry = remotesRaw.get(name) ?? {};
      if (type === "fetch") entry.fetchUrl = url;
      else if (type === "push") entry.pushUrl = url;
      remotesRaw.set(name, entry);
    }
  }

  // 5. Parse and filter remotes by host (context/remote.go:107-124)
  // Fall back to push URL when fetch URL fails to parse or match host (context/remote.go:111-114)
  const remotes: ParsedRemote[] = [];
  const foreignHosts = new Set<string>();
  for (const [name, urls] of remotesRaw.entries()) {
    let parsed: { host: string; owner: string; repo: string } | null = null;
    let usedUrl = "";

    if (urls.fetchUrl) {
      const p = await parseRepoUrl(urls.fetchUrl, deps.sshHostOf, deps.host);
      if (p) {
        if (isSameServer(p.host, deps.host)) {
          parsed = p;
          usedUrl = urls.fetchUrl;
        } else {
          foreignHosts.add(p.host);
        }
      }
    }

    if (!parsed && urls.pushUrl) {
      const p = await parseRepoUrl(urls.pushUrl, deps.sshHostOf, deps.host);
      if (p) {
        if (isSameServer(p.host, deps.host)) {
          parsed = p;
          usedUrl = urls.pushUrl;
        } else {
          foreignHosts.add(p.host);
        }
      }
    }

    if (!parsed) continue;

    remotes.push({
      name,
      url: usedUrl,
      host: parsed.host,
      owner: parsed.owner,
      repo: parsed.repo,
      resolved: resolvedMap.get(name),
    });
  }

  // Sort remotes by score descending, preserving config order for ties (context/remote.go:78-83)
  const sortedRemotes = remotes.toSorted(
    (a, b) => remoteSortScore(b.name) - remoteSortScore(a.name),
  );

  // 6. Check gh-resolved entries ONLY on host-filtered remotes (context/context.go:59-75)
  for (const r of sortedRemotes) {
    if (r.resolved === "base") {
      return { owner: r.owner, repo: r.repo };
    }
    if (r.resolved && r.resolved !== "") {
      const parsed = await parseRepoUrl(r.resolved, deps.sshHostOf, deps.host);
      if (parsed) return { owner: parsed.owner, repo: parsed.repo };
    }
  }

  // 7. If no resolution was set, choose the first remote in precedence order
  if (sortedRemotes.length > 0) {
    const top = sortedRemotes[0]!;
    return { owner: top.owner, repo: top.repo };
  }

  if (foreignHosts.size === 1) {
    const [foreignHost] = foreignHosts;
    if (foreignHost) {
      deps.onForeignHost?.(foreignHost);
    }
  }

  return null;
};

/* ------------------------------------------------ findPullRequest */

export const PULL_REQUEST_FOR_BRANCH_QUERY = `
query PullRequestForBranch($owner: String!, $repo: String!, $headRefName: String!, $states: [PullRequestState!]) {
  repository(owner: $owner, name: $repo) {
    pullRequests(headRefName: $headRefName, states: $states, first: 30, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        number
        state
        baseRefName
        headRefName
        isCrossRepository
        headRepositoryOwner {
          login
        }
      }
    }
    defaultBranchRef {
      name
    }
  }
}
`;

interface PullRequestForBranchNode {
  number: number;
  state: string;
  baseRefName: string;
  headRefName: string;
  isCrossRepository: boolean;
  headRepositoryOwner?: {
    login: string;
  };
}

interface PullRequestForBranchData {
  repository?: {
    pullRequests?: {
      nodes?: PullRequestForBranchNode[];
    } | null;
    defaultBranchRef?: {
      name: string;
    } | null;
  } | null;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Resolves the qualified head ref string for a selector or current branch,
 * matching pkg/cmd/pr/shared/find_refs_resolution.go:270-345.
 */
export const resolveQualifiedHeadRef = async (
  git: GitRunner,
  selector: { kind: "current" } | { kind: "branch"; owner?: string; branch: string },
  base: { owner: string; repo: string; host?: string },
  sshHostOf: (alias: string) => Promise<string> = defaultSshHostOf,
): Promise<{ qualifiedHeadRef: string; unqualifiedHeadRef: string; prNumber?: number } | null> => {
  if (selector.kind === "current") {
    const branchOut = await git.tryRun(["symbolic-ref", "--quiet", "HEAD"]);
    if (!branchOut) return null;
    const currentBranch = branchOut.trim().replace(/^refs\/heads\//, "");

    const configOut = await git.tryRun([
      "config",
      "--get-regexp",
      `^branch\\.${escapeRegExp(currentBranch)}\\.(remote|merge|pushremote|gh-merge-base)$`,
    ]);

    let remoteNameOrUrl: string | undefined;
    let pushRemoteNameOrUrl: string | undefined;
    let mergeRef: string | undefined;

    if (configOut) {
      for (const line of configOut.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 2) continue;
        const key = parts[0]!;
        const val = parts[1]!;
        if (key.endsWith(".remote")) remoteNameOrUrl = val;
        else if (key.endsWith(".pushremote")) pushRemoteNameOrUrl = val;
        else if (key.endsWith(".merge")) mergeRef = val;
      }
    }

    const prHeadRE = /^refs\/pull\/(\d+)\/head$/;
    const match = prHeadRE.exec(mergeRef || "");
    if (match?.[1]) {
      return {
        qualifiedHeadRef: currentBranch,
        unqualifiedHeadRef: currentBranch,
        prNumber: parseInt(match[1], 10),
      };
    }

    let pushTargetRemote: string | undefined;
    let pushTargetBranch = currentBranch;

    const pushRev = await git.tryRun([
      "rev-parse",
      "--symbolic-full-name",
      `${currentBranch}@{push}`,
    ]);
    if (pushRev && pushRev.trim().startsWith("refs/remotes/")) {
      const rest = pushRev.trim().slice("refs/remotes/".length);
      const slashIdx = rest.indexOf("/");
      if (slashIdx !== -1) {
        pushTargetRemote = rest.slice(0, slashIdx);
        pushTargetBranch = rest.slice(slashIdx + 1);
      }
    }

    if (!pushTargetRemote) {
      const pushDefault = (await git.tryRun(["config", "push.default"]))?.trim() || "simple";
      if (pushDefault === "upstream" || pushDefault === "tracking") {
        if (mergeRef && mergeRef.startsWith("refs/heads/")) {
          pushTargetBranch = mergeRef.slice("refs/heads/".length);
        }
      }

      pushTargetRemote =
        pushRemoteNameOrUrl ||
        (await git.tryRun(["config", "remote.pushDefault"]))?.trim() ||
        remoteNameOrUrl;
    }

    let headRepo: { host: string; owner: string; repo: string } | null = null;
    if (pushTargetRemote) {
      if (pushTargetRemote.includes(":")) {
        // Remote is a URL (git/client.go:715-725 parseRemoteURLOrName)
        headRepo = await parseRepoUrl(pushTargetRemote, sshHostOf, base.host);
      } else {
        // Remote is a name: find in host-filtered remotes
        const remoteOutput = await git.tryRun(["remote", "-v"]);
        if (remoteOutput) {
          for (const line of remoteOutput.split("\n")) {
            const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
            if (m?.[1] === pushTargetRemote && m[2]) {
              const p = await parseRepoUrl(m[2], sshHostOf, base.host);
              if (p) {
                headRepo = p;
                break;
              }
            }
          }
        }
      }
    }

    let qualifiedHeadRef = pushTargetBranch;
    if (headRepo && !isSameRepo(headRepo, base)) {
      // Qualify head with owner, preserving original case (find_refs_resolution.go:107)
      qualifiedHeadRef = `${headRepo.owner}:${pushTargetBranch}`;
    }

    return {
      qualifiedHeadRef,
      unqualifiedHeadRef: pushTargetBranch,
    };
  }

  // kind: "branch"
  if (selector.branch.includes(":") || (selector.owner && selector.owner.includes(":"))) {
    const full = selector.owner ? `${selector.owner}:${selector.branch}` : selector.branch;
    throw new Error(`invalid qualified head ref format '${full}'`);
  }

  const qualifiedHeadRef = selector.owner
    ? `${selector.owner}:${selector.branch}`
    : selector.branch;

  return {
    qualifiedHeadRef,
    unqualifiedHeadRef: selector.branch,
  };
};

/**
 * Finds a pull request reproducing gh's finder (pkg/cmd/pr/shared/finder.go):
 * - selector "current": parses checked-out branch, checks refs/pull/N/head tracking,
 *   otherwise determines default push target (fork qualification).
 * - selector "branch": optional owner qualification (owner:branch).
 * - queries repository.pullRequests(headRefName, orderBy: CREATED_AT DESC).
 * - state preference: prefers OPEN PRs, else most recent closed/merged.
 * - default-branch exclusion: excludes closed/merged PRs when head is default branch.
 */
export const findPullRequest = async (
  deps: {
    git: GitRunner;
    github: Pick<GitHub, "graphql">;
    sshHostOf?: (alias: string) => Promise<string>;
  },
  selector: { kind: "current" } | { kind: "branch"; owner?: string; branch: string },
  base: { owner: string; repo: string },
): Promise<{ number: number } | null> => {
  const sshHost = deps.sshHostOf ?? defaultSshHostOf;

  const resolvedRef = await resolveQualifiedHeadRef(deps.git, selector, base, sshHost);
  if (!resolvedRef) return null;

  if (resolvedRef.prNumber !== undefined) {
    return { number: resolvedRef.prNumber };
  }

  const { qualifiedHeadRef, unqualifiedHeadRef } = resolvedRef;

  // GraphQL query: PullRequestForBranch (pkg/cmd/pr/shared/finder.go:250-270)
  const res = await deps.github.graphql<PullRequestForBranchData>(PULL_REQUEST_FOR_BRANCH_QUERY, {
    owner: base.owner,
    repo: base.repo,
    headRefName: unqualifiedHeadRef,
  });

  const nodes = res.data?.repository?.pullRequests?.nodes ?? [];
  const defaultBranchName = res.data?.repository?.defaultBranchRef?.name ?? "";

  // Stable sort: OPEN first, preserving CREATED_AT DESC (pkg/cmd/pr/shared/finder.go:272-275)
  const sorted = nodes.toSorted((a, b) => {
    if (a.state === "OPEN" && b.state !== "OPEN") return -1;
    if (a.state !== "OPEN" && b.state === "OPEN") return 1;
    return 0;
  });

  // Match PRs (pkg/cmd/pr/shared/finder.go:277-285)
  for (const pr of sorted) {
    const headLabel = pr.isCrossRepository
      ? `${pr.headRepositoryOwner?.login}:${pr.headRefName}`
      : pr.headRefName;

    // Default branch exclusion:
    // When the head is the default branch, do not show closed or merged PRs
    const isNotClosedOrMergedWhenHeadIsDefault =
      pr.state === "OPEN" || defaultBranchName !== qualifiedHeadRef;

    if (headLabel === qualifiedHeadRef && isNotClosedOrMergedWhenHeadIsDefault) {
      return { number: pr.number };
    }
  }

  return null;
};
