// The finder's scopes, each naming its server: how one is spelled, read and labelled. Only this
// module builds or reads the text; the page holds it as it was given. What a scope names only picks
// one of the configured servers, by its exact name. A server's own search and lists are asked with a
// scope that names none (`FinderScope`), for it knows of no other.

import {
  ALL_SCOPE,
  type FinderScope,
  type PrScopesPayload,
  type ScopePayload,
  type ScopeResolveBody,
  type ScopeResolveResult,
} from "@purr/api-types";
import { isValidRepoSegment, splitRepoName } from "@purr/github-refs";

import { isValidHost, normalizeHost } from "./account/hostProfile.ts";
import { BadRequest } from "./scope.ts";
import { untilAborted } from "./untilAborted.ts";

/** What a list is narrowed to: a repository or an owner on one server, or nothing. */
export type Scope =
  | { readonly kind: "all" }
  | {
      readonly kind: "repo";
      readonly host: string;
      readonly owner: string;
      readonly repo: string;
    }
  | { readonly kind: "owner"; readonly host: string; readonly owner: string };

/** The configured servers, as far as a scope asks of them (`HostSlots`). */
export interface ScopeHosts {
  only(): string | undefined;
  serves(host: string): boolean;
  settled(): Promise<void>;
}

/** `scope`'s one spelling: two are the same scope when their texts are equal. */
export const mintScope = (scope: Scope): string => {
  if (scope.kind === "all") return "all";
  const { kind, host, owner } = scope;
  const name = kind === "repo" ? `${owner}/${scope.repo}` : owner;
  return `${kind}:${normalizeHost(host)}/${name.toLowerCase()}`;
};

const NAMED = /^(repo|owner):([^/]+)\/([^/]+)(?:\/([^/]+))?$/;

/** The scope `text` spells, exactly as `mintScope` does; null for any other text. */
export const readScope = (text: string): Scope | null => {
  if (text === "all") return { kind: "all" };
  const [, kind, host = "", owner = "", repo] = NAMED.exec(text) ?? [];
  if (!isValidHost(host) || !isValidRepoSegment(owner)) return null;
  let scope: Scope;
  if (kind === "owner" && repo === undefined) scope = { kind, host, owner };
  else if (kind === "repo" && repo !== undefined && isValidRepoSegment(repo)) {
    scope = { kind, host, owner, repo };
  } else return null;
  return mintScope(scope) === text ? scope : null;
};

/** What a scope's payload says beside the scope, by the servers purr is configured with. */
export interface ScopeNames {
  /** Whether a label names its server. */
  readonly several: boolean;
  /** Whether the scope's server is none of them. */
  readonly unserved?: boolean;
}

/** How a scope on `host` is named, which may be of a server purr doesn't have now. */
export const scopeNames = (
  host: string,
  hosts: Pick<ScopeHosts, "only" | "serves">,
): ScopeNames => ({ several: host !== hosts.only(), unserved: !hosts.serves(host) });

/** `scope` as the page has it. */
export const scopePayload = (scope: Scope, names: ScopeNames): ScopePayload => {
  if (scope.kind === "all") return ALL_SCOPE;
  const { several, unserved = false } = names;
  const { host } = scope;
  const owner = scope.owner.toLowerCase();
  const labelled = (name: string): string => (several ? `${name} · ${normalizeHost(host)}` : name);
  if (scope.kind === "owner") {
    return {
      scope: mintScope(scope),
      kind: "owner",
      label: labelled(owner),
      wider: ALL_SCOPE,
      ...(unserved ? { unserved } : {}),
    };
  }
  const repoPath = `${owner}/${scope.repo.toLowerCase()}`;
  return {
    scope: mintScope(scope),
    kind: "repo",
    label: labelled(repoPath),
    wider: scopePayload({ kind: "owner", host, owner }, names),
    ...(unserved ? { unserved } : { repoPath }),
  };
};

/** The scopes a PR of `owner/repo` on `host` is in. Undefined for a name no scope can have. */
export const prScopes = (
  host: string,
  { owner, repo }: { readonly owner: string; readonly repo: string },
  names: ScopeNames,
): PrScopesPayload | undefined =>
  isValidRepoSegment(owner) && isValidRepoSegment(repo)
    ? {
        repo: scopePayload({ kind: "repo", host, owner, repo }, names),
        owner: scopePayload({ kind: "owner", host, owner }, names),
      }
    : undefined;

/** The scope of `owner/repo` on `host`, or null for a name no scope can have. */
export const namedRepoScope = (
  host: string,
  nameWithOwner: string,
  names: ScopeNames,
): ScopePayload | null => {
  const parts = splitRepoName(nameWithOwner);
  return parts === null ? null : (prScopes(host, parts, names)?.repo ?? null);
};

/**
 * A scope on one server, spelled as the GitHub qualifier itself (`repo:owner/name`, `user:owner`)
 * or `all`: what a server's own lists are asked with, and their cache key. The page's scopes name
 * their server too.
 */
export const formatScopeParam = (scope: FinderScope): string => {
  if (scope.kind === "repo") return `repo:${scope.owner}/${scope.repo}`;
  return scope.kind === "owner" ? `user:${scope.owner}` : "all";
};

/** The scope `formatScopeParam` spells so, in any case; null for any other text. */
export const parseScopeParam = (raw: string): FinderScope | null => {
  const value = raw.trim().toLowerCase();
  if (value === "all") return { kind: "global" };
  const repo = /^repo:([^/\s]+)\/([^/\s]+)$/.exec(value);
  if (repo?.[1] && repo[2] && isValidRepoSegment(repo[1]) && isValidRepoSegment(repo[2])) {
    return { kind: "repo", owner: repo[1], repo: repo[2] };
  }
  const owner = /^user:([^/\s]+)$/.exec(value);
  if (owner?.[1] && isValidRepoSegment(owner[1])) return { kind: "owner", owner: owner[1] };
  return null;
};

/** A scope names a server purr isn't configured with. */
export class UnservedHostError extends Error {
  readonly code = "unserved-host";
  readonly host: string;
  constructor(host: string) {
    super(`purr serves no server ${host}`);
    this.host = host;
  }
}

const unreadable = (): BadRequest =>
  new BadRequest("purr can't read this scope", "unreadable-scope");

/**
 * What a request's `scope` names. Refused when it is unreadable or of a server purr isn't
 * configured with: never taken for everything.
 */
export const requestedScope = (raw: string, hosts: Pick<ScopeHosts, "serves">): Scope => {
  const scope = readScope(raw);
  if (scope === null) throw unreadable();
  if (scope.kind !== "all" && !hosts.serves(scope.host)) throw new UnservedHostError(scope.host);
  return scope;
};

/** `scope` as the search of the server it is on reads it. */
export const finderScopeOf = (scope: Scope): FinderScope => {
  if (scope.kind === "all") return { kind: "global" };
  const { host: _host, ...rest } = scope;
  return rest;
};

/**
 * What a remembered scope stands for now. Whether purr has one server or several is only known
 * once no more are looked for, so that is waited for: a name without a server is not read as the
 * first one's, and a label says which server when it should.
 */
export const resolveScope = async (
  { saved }: ScopeResolveBody,
  hosts: ScopeHosts,
  signal: AbortSignal,
): Promise<ScopeResolveResult> => {
  await untilAborted(hosts.settled(), signal);
  const only = hosts.only();
  const scope = readScope(saved);
  if (scope !== null) {
    // One of a server purr doesn't have now is kept: it may be back at the next start. Its label
    // says which server that is.
    return scope.kind === "all" ? ALL_SCOPE : scopePayload(scope, scopeNames(scope.host, hosts));
  }
  // As scopes were saved before they named their server.
  const older = parseScopeParam(saved);
  if (older === null) throw unreadable();
  if (older.kind === "global" || only === undefined) return { dropped: true };
  return scopePayload({ ...older, host: only }, { several: false });
};
