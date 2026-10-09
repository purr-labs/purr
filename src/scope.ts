import { resolveRange, resolveSince, type CommitRange } from "./range.ts";

export class BadRequest extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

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
  reviewCommits?: readonly string[],
): CommitRange => {
  if (typeof oid !== "string") {
    throw new BadRequest("since must be a string");
  }
  const range = resolveSince(commits, head, oid, base, reviewCommits ?? []);
  if (!range) {
    throw new BadRequest(
      "since must name (or uniquely abbreviate) a commit or review commit of this pull request",
    );
  }
  return range;
};
