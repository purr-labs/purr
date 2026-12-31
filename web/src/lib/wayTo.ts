// Where a place that a walkthrough names leads: to rows of a stop, or to the file itself. All that
// opens such a place asks here, so that nobody ends up in a stop whose lines are others.
import type { Side, WalkPlace, WalkStop, Walkthrough, WhitespaceMode } from "@purr/api-types";

import { fileInScope, filesInScope } from "./files.ts";
import type { SessionWithRanges } from "./scope.ts";
import { ownerOf, stopById } from "./walkPath.ts";

export const sideOf = ({ side }: WalkPlace): Side => (side === "before" ? "LEFT" : "RIGHT");

/** Why lines have no row to go to. The first is said only when it is known. */
export type WhyNoRow = "unchanged" | "notShown";

interface InStop {
  readonly kind: "stop";
  readonly stop: WalkStop;
  readonly path: string;
}

export type Way =
  /** The stop has changed lines of it, and the filter shows them. */
  | InStop
  /** A stop has them, and the filter hides the file. */
  | { readonly kind: "hidden"; readonly path: string }
  /** No changed line of it is in any stop. `near` is the stop asked from, with others of the file. */
  | { readonly kind: "none"; readonly why: WhyNoRow; readonly near: InStop | null };

export interface WayInputs {
  readonly walk: Walkthrough;
  readonly scope: string;
  readonly session: SessionWithRanges | undefined;
  readonly ws: WhitespaceMode;
  readonly isShown: (path: string) => boolean;
}

/** The names now of the files that have the one of `place` on its side: several can be copies. */
export const pathsAt = (
  { session, scope }: Pick<WayInputs, "session" | "scope">,
  { side, path }: WalkPlace,
): string[] => {
  if (session === undefined) return [];
  if (side === "after") return fileInScope(session, scope, path) === null ? [] : [path];
  return filesInScope(session, scope).flatMap((file) => (file.oldPath === path ? [file.path] : []));
};

/**
 * The way to `place` for who is in the stop `from`, which wins only where it has one of its lines.
 * Lines decide, not the file: one that is only renamed has no row for any of them.
 */
export const wayTo = (inputs: WayInputs, place: WalkPlace, from: string): Way => {
  const { walk, ws, isShown } = inputs;
  const side = sideOf(place);
  const paths = pathsAt(inputs, place);
  let first: Omit<InStop, "kind"> | null = null;
  let own: Omit<InStop, "kind"> | null = null;
  for (const path of paths) {
    const owns = ownerOf(walk, path);
    for (let line = place.from; line <= place.to && own === null; line++) {
      const stop = owns(side, line);
      if (stop === null) continue;
      first ??= { stop, path };
      if (stop.id === from) own = { stop, path };
    }
  }
  const to = own ?? first;
  if (to !== null) {
    return isShown(to.path) ? { kind: "stop", ...to } : { kind: "hidden", path: to.path };
  }
  const stop = stopById(walk, from);
  const file = stop?.files.find(
    ({ path, lines }) => paths.includes(path) && lines.before.length + lines.after.length > 0,
  );
  return {
    kind: "none",
    // A change that hidden whitespace takes out looks like none here.
    why: ws === "hidden" && paths.length > 0 ? "notShown" : "unchanged",
    near: stop && file && isShown(file.path) ? { kind: "stop", stop, path: file.path } : null,
  };
};
