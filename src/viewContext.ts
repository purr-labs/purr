// Resolves a review scope to the persistent checklist ("view context") its
// records belong to. Parsing into a CommitRange loses whether a comparison
// moves with head, so this reads the Scope itself.

import { ALL_CONTEXT, formatContext, type Scope, type ViewContext } from "@purr/scope";
import { requireSince } from "./scope.ts";
import { endpointsOf, type ScopeSession } from "./scopeResolver.ts";

/**
 * A commit or range names its logical view — its first parent..commit, or
 * the range's from^..to — never the side the resolver diffs from, which can
 * be a replayed or virtual commit no checklist should be named after.
 */
export const viewContextOf = async (session: ScopeSession, scope: Scope): Promise<ViewContext> => {
  switch (scope.kind) {
    case "head":
      return ALL_CONTEXT;
    case "since": {
      const range = requireSince(
        session.pr.commits,
        session.head,
        scope.oid,
        session.base,
        session.reviewCommits,
      );
      return formatContext({ kind: "since", oid: range.from });
    }
    case "commit":
    case "range": {
      const { x, y } = await endpointsOf(session, scope);
      return formatContext({ kind: "pair", before: x, after: y });
    }
    default:
      return ALL_CONTEXT;
  }
};
