// Where the code an AI conversation points at is shown: in the diff on screen while that is still
// the view the conversation is about, else in the file as it was.
import type { AiPlace, AiView, SessionPayload } from "@purr/api-types";
import { isPrRev } from "@purr/scope";

import type { JumpDestination } from "../reviewNavigation.ts";
import { filesInScope } from "./files.ts";
import { HEAD_SCOPE, scopeResolutionOf, type SessionWithRanges } from "./scope.ts";

/** The server's token for what `scope` shows in `session`; "" while its view is not loaded. */
export const viewResolutionOf = (session: SessionPayload, scope: string): string =>
  scope === HEAD_SCOPE ? session.identities.head : scopeResolutionOf(session, scope);

/** Whether the view a conversation is about has moved on since; false while that is not known. */
export const isOlderView = (session: SessionPayload, { scope, resolution }: AiView): boolean => {
  const current = viewResolutionOf(session, scope ?? HEAD_SCOPE);
  return current !== "" && current !== resolution;
};

/** How to get to `place`, named in a conversation about `view`; null when purr cannot show it. */
export const destinationOf = (
  place: AiPlace,
  view: AiView,
  session: SessionWithRanges,
  scope: string,
): JumpDestination | null => {
  const { path, side, line, rev } = place;
  if (viewResolutionOf(session, scope) === view.resolution) {
    const file = filesInScope(session, scope).find(
      (candidate) => (side === "LEFT" ? candidate.oldPath : candidate.path) === path,
    );
    if (file !== undefined) {
      const target = { kind: "line", side, line } as const;
      return { kind: "diff", path: file.path, target, widenContext: true };
    }
  }
  return isPrRev(session, rev, session.sinceRevs) ? { kind: "blob", path, rev, line } : null;
};
