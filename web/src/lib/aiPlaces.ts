// Where the code an AI conversation points at is shown: in the diff on screen while that is still
// the view the conversation is about, else in the file as it was.
import type { AiAskedPlace, AiAskSubject, AiPlace, AiView, SessionPayload } from "@purr/api-types";
import { isPrRev, parseScope } from "@purr/scope";
import { z } from "zod";

import type { JumpDestination } from "../reviewNavigation.ts";
import { fileInScope, fileInScopeBefore } from "./files.ts";
import { HEAD_SCOPE, scopeResolutionOf, type SessionWithRanges } from "./scope.ts";

/** The server's token for what `scope` shows in `session`; "" while its view is not loaded. */
export const viewResolutionOf = (session: SessionPayload, scope: string): string =>
  scope === HEAD_SCOPE ? session.identities.head : scopeResolutionOf(session, scope);

/**
 * Whether the view a conversation is about is still what its scope shows: `older` once it moved on
 * or its commit left the change, `unknown` while a range's view is not loaded.
 */
export const viewStateOf = (
  session: SessionPayload,
  { scope, resolution }: AiView,
): "same" | "older" | "unknown" => {
  const current = viewResolutionOf(session, scope ?? HEAD_SCOPE);
  if (current !== "") return current === resolution ? "same" : "older";
  return parseScope(scope)?.kind === "commit" ? "older" : "unknown";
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
    const file = (side === "LEFT" ? fileInScopeBefore : fileInScope)(session, scope, path);
    if (file !== null) {
      const target = { kind: "line", side, line } as const;
      return { kind: "diff", path: file.path, target, widenContext: true };
    }
  }
  return isPrRev(session, rev, session.sinceRevs) ? { kind: "blob", path, rev, line } : null;
};

const lines = z.object({ from: z.number(), to: z.number() });

const askSubject = z.object({
  places: z.array(
    z.object({
      path: z.string(),
      left: lines.optional(),
      right: lines.optional(),
      revs: z.object({ left: z.string(), right: z.string() }).optional(),
    }),
  ),
  from: z.literal("hunk").optional(),
});

/** What a question is about, from what the server says it is; no places for the whole change. */
export const askSubjectOf = (subject: unknown): AiAskSubject => {
  const { places = [], from } = askSubject.safeParse(subject).data ?? {};
  return { places, ...(from ? { from } : {}) };
};
export const askedPlacesOf = (subject: unknown): AiAskedPlace[] => askSubjectOf(subject).places;

/** The lines of a place that are shown for all of it: those after the change, if there are any. */
export const shownLinesOf = ({
  left,
  right,
}: AiAskedPlace): { side: "LEFT" | "RIGHT"; from: number; to: number } | null => {
  if (right) return { side: "RIGHT", ...right };
  return left ? { side: "LEFT", ...left } : null;
};

/** `src/retry.ts:40-52` in its two parts: the folder can be cut, the rest says which lines. */
export const placeName = (place: AiAskedPlace): { folder: string; lines: string } => {
  const at = place.path.lastIndexOf("/") + 1;
  const shown = shownLinesOf(place);
  const range =
    shown === null
      ? ""
      : `:${String(shown.from)}${shown.to === shown.from ? "" : `-${String(shown.to)}`}`;
  return {
    folder: place.path.slice(0, at),
    lines: `${place.path.slice(at)}${range}${shown?.side === "LEFT" ? " (before the change)" : ""}`,
  };
};

/** To the first line of `place` in what `scope` shows. */
export const jumpToAsked = (place: AiAskedPlace, scope: string): JumpDestination | null => {
  const shown = shownLinesOf(place);
  if (shown === null) return null;
  const target = { kind: "line", side: shown.side, line: shown.from } as const;
  return { kind: "diff", path: place.path, scope, target, widenContext: true };
};
