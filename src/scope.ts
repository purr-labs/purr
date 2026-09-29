import {
  HEAD_SCOPE,
  formatScope,
  isOid,
  parseScope,
  sameScope,
  type Scope,
  type CommitScope,
  type HeadScope,
  type RangeScope,
  type SinceScope,
} from "@purr/scope";
import * as git from "./git.ts";
import { resolveRange, resolveSince, type CommitRange } from "./range.ts";
import { sinceLookupFor, type SinceLookup } from "./sinceBaseline.ts";

export class BadRequest extends Error {}

export interface ScopeSession {
  dir: string;
  base: string;
  head: string;
  pr?: { commits: readonly { oid: string }[] };
  commits?: readonly { oid: string }[];
}

export interface ResolvedScopeOids {
  base: string;
  head: string;
}

export const requireCommit = (commits: readonly { oid: string }[], oid: string): string => {
  if (!commits.some((commit) => commit.oid === oid)) {
    throw new BadRequest("commit must name a commit of this pull request");
  }
  return oid;
};

export const requireRange = (
  commits: readonly { oid: string }[],
  from: unknown,
  to: unknown,
): CommitRange => {
  if (typeof from !== "string") throw new BadRequest("from must be a string");
  if (typeof to !== "string") throw new BadRequest("to must be a string");
  const range = resolveRange(commits, from, to);
  if (!range) throw new BadRequest("from and to must name commits of this pull request");
  return range;
};

export const requireSince = (
  commits: readonly { oid: string }[],
  head: string,
  oid: unknown,
  base?: string,
  lookup?: SinceLookup,
): CommitRange => {
  if (typeof oid !== "string") {
    throw new BadRequest("since must be a string");
  }
  const range = resolveSince(commits, head, oid, base, lookup?.candidates ?? []);
  if (!range) {
    throw new BadRequest(
      "since must name (or uniquely abbreviate) a commit or review commit of this pull request",
    );
  }
  return lookup ? { ...range, from: lookup.fromOf(range.from), reviewed: range.from } : range;
};

export const parseScopeCommitParam = (
  commits: readonly { oid: string }[],
  head: string,
  raw: string | null | undefined,
  base?: string,
  lookup?: SinceLookup,
): { commit?: string; range?: CommitRange } => {
  if (!raw || raw === HEAD_SCOPE) return {};
  const scope = parseScope(raw);
  if (!scope) {
    if (typeof raw === "string" && raw.startsWith("since:")) {
      throw new BadRequest("since scope must be since:<hex oid>");
    }
    if (typeof raw === "string" && raw.includes("..")) {
      throw new BadRequest("commit range must be two full 40-hex oids as from..to");
    }
    throw new BadRequest("commit must name a commit of this pull request");
  }
  switch (scope.kind) {
    case "head":
      return {};
    case "commit":
      return { commit: requireCommit(commits, scope.oid) };
    case "range":
      return { range: requireRange(commits, scope.from, scope.to) };
    case "since":
      return { range: requireSince(commits, head, scope.oid, base, lookup) };
    default:
      return {};
  }
};

export const parseCommitParam = (
  commits: readonly { oid: string }[],
  head: string,
  raw: string | null | undefined,
  base?: string,
  lookup?: SinceLookup,
): { commit?: string; range?: CommitRange } => {
  return parseScopeCommitParam(commits, head, raw, base, lookup);
};

/**
 * Single unified resolver that ALWAYS resolves a scope to 40-character hex commit OIDs.
 * Symbolic revisions (e.g. `<oid>^`) never escape this function.
 */
export const resolveScopeOids = (
  session: ScopeSession,
  scope?: string | Scope | { commit?: string; range?: CommitRange } | null,
): ResolvedScopeOids => {
  const commits = session.pr?.commits ?? session.commits ?? [];

  let rawBase: string;
  let rawHead: string;

  if (scope === null || scope === undefined || scope === "" || scope === HEAD_SCOPE) {
    rawHead = session.head;
    rawBase = session.base;
  } else if (typeof scope === "object" && "kind" in scope) {
    switch (scope.kind) {
      case "head":
        rawHead = session.head;
        rawBase = session.base;
        break;
      case "commit": {
        rawHead = requireCommit(commits, scope.oid);
        const parents = git.commitParents(rawHead, session.dir);
        rawBase = parents[0] ?? git.EMPTY_TREE_SHA;
        break;
      }
      case "range": {
        const range = requireRange(commits, scope.from, scope.to);
        rawHead = range.to;
        if (range.exclusiveFrom) {
          rawBase = range.from;
        } else {
          const parents = git.commitParents(range.from, session.dir);
          rawBase = parents[0] ?? git.EMPTY_TREE_SHA;
        }
        break;
      }
      case "since": {
        const range = requireSince(
          commits,
          session.head,
          scope.oid,
          session.base,
          sinceLookupFor(session),
        );
        rawHead = range.to;
        rawBase = range.from;
        break;
      }
    }
  } else if (typeof scope === "string") {
    const parsed = parseScope(scope);
    if (!parsed) {
      if (scope.startsWith("since:")) {
        throw new BadRequest("since scope must be since:<hex oid>");
      }
      if (scope.includes("..")) {
        throw new BadRequest("commit range must be two full 40-hex oids as from..to");
      }
      throw new BadRequest("commit must name a commit of this pull request");
    }
    return resolveScopeOids(session, parsed);
  } else if (typeof scope === "object") {
    // Legacy { commit?: string; range?: CommitRange }
    if (scope.commit) {
      rawHead = requireCommit(commits, scope.commit);
      const parents = git.commitParents(rawHead, session.dir);
      rawBase = parents[0] ?? git.EMPTY_TREE_SHA;
    } else if (scope.range) {
      rawHead = scope.range.to;
      if (scope.range.exclusiveFrom) {
        rawBase = scope.range.from;
      } else {
        const parents = git.commitParents(scope.range.from, session.dir);
        rawBase = parents[0] ?? git.EMPTY_TREE_SHA;
      }
    } else {
      rawHead = session.head;
      rawBase = session.base;
    }
  } else {
    rawHead = session.head;
    rawBase = session.base;
  }

  // Ensure rawHead is a 40-character hex commit OID
  let finalHead: string;
  if (isOid(rawHead)) {
    finalHead = rawHead;
  } else {
    const resolved = session.dir
      ? (git
          .gitOrNull(...git.inDir(session.dir, ["rev-parse", "--verify", `${rawHead}^{commit}`]))
          ?.trim() ??
        git.gitOrNull(...git.inDir(session.dir, ["rev-parse", "--verify", rawHead]))?.trim())
      : null;
    if (resolved && isOid(resolved)) {
      finalHead = resolved;
    } else if (rawHead === session.head) {
      finalHead = rawHead;
    } else {
      throw new BadRequest(`Unable to resolve head revision for scope: ${rawHead}`);
    }
  }

  // Ensure rawBase is a 40-character hex commit OID
  let finalBase: string;
  if (isOid(rawBase)) {
    finalBase = rawBase;
  } else {
    const resolved = session.dir
      ? (git
          .gitOrNull(...git.inDir(session.dir, ["rev-parse", "--verify", `${rawBase}^{commit}`]))
          ?.trim() ??
        git.gitOrNull(...git.inDir(session.dir, ["rev-parse", "--verify", rawBase]))?.trim())
      : null;
    if (resolved && isOid(resolved)) {
      finalBase = resolved;
    } else if (rawBase === session.base) {
      finalBase = rawBase;
    } else {
      throw new BadRequest(`Unable to resolve base revision for scope: ${rawBase}`);
    }
  }

  return {
    base: finalBase,
    head: finalHead,
  };
};

export {
  HEAD_SCOPE,
  formatScope,
  isOid,
  parseScope,
  sameScope,
  type Scope,
  type CommitScope,
  type HeadScope,
  type RangeScope,
  type SinceScope,
};
