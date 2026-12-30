import type {
  MarkChange,
  SameEditPlace,
  SameEditsPayload,
  SessionPayload,
  WhitespaceMode,
} from "@purr/api-types";
import type { WriteBinding } from "../api.ts";
import type { UiState } from "../store.ts";
import type { PendingReview } from "./pendingReview.ts";
import { viewResolutionOf } from "./scope.ts";
import { modeOf } from "./whitespaceMode.ts";

/** A mark whose edit may be in other places too, and what it is made on, taken when it is made. */
export interface EditSource {
  prKey: string;
  /** Whose review it is. */
  binding: WriteBinding;
  /** The view it is made in, and what that view showed: the server's own tokens for it. */
  scope: string;
  snapshotId: string;
  resolution: string;
  epoch: number;
  revs: { left: string; right: string };
  mode: WhitespaceMode;
  path: string;
  /** The lines marked; null for the whole file. */
  lines: readonly MarkChange[] | null;
  /** Whether the server has taken it: only then are its places looked for. */
  isMarked: boolean;
}

/**
 * The other places with the edit of `source`, as the server found them at one revision of the
 * review. It never changes: what no longer holds is taken away, and another one may come.
 */
export interface SameEditOffer {
  source: EditSource;
  revision: number;
  answer: SameEditsPayload;
}

/** All there is of it at one time. */
export interface SameEdits {
  /** The newest mark, until it is known whether its places make an offer. */
  newest: EditSource | null;
  /** The offer on screen. */
  offer: SameEditOffer | null;
}

/** Fewer places than this are marked by hand as fast as an offer is read. */
export const MIN_SAME_EDITS = 3;

/**
 * Whether what `source` was made on is still what the reader has on screen, as the same reviewer.
 * It is not in a stop of a walkthrough: the other places are no part of that one.
 */
export const isStillShown = (
  source: EditSource,
  state: Pick<UiState, "pr" | "scope" | "activeCommit" | "hideWhitespace" | "panels">,
  session: SessionPayload | undefined,
): boolean =>
  session !== undefined &&
  state.activeCommit === null &&
  state.panels.panels.find(({ id }) => id === state.panels.active)?.stop === undefined &&
  state.pr?.locator === source.prKey &&
  state.scope === source.scope &&
  modeOf(state) === source.mode &&
  (session.snapshotId ?? "unbound") === source.snapshotId &&
  viewResolutionOf(session, source.scope) === source.resolution &&
  session.stamp.epoch === source.epoch &&
  source.binding.current();

/**
 * The newest revision of the review that is known here; null while a write is out, as then
 * nobody can say what is reviewed.
 */
export const settledRevisionOf = (
  session: SessionPayload | undefined,
  pending: readonly PendingReview[],
): number | null =>
  pending.some(({ ack }) => ack === undefined)
    ? null
    : Math.max(session?.stamp.revision ?? 0, ...pending.map(({ ack }) => ack?.at ?? 0));

/** What `answer` offers for `source`; null for fewer than `least` places. */
export const offerOf = (
  source: EditSource,
  revision: number,
  answer: SameEditsPayload | undefined,
  least: number,
): SameEditOffer | null =>
  answer !== undefined &&
  // Found in other versions than the mark was made on: another edit may be in its lines.
  answer.revs.left === source.revs.left &&
  answer.revs.right === source.revs.right &&
  answer.same.length >= least
    ? { source, revision, answer }
    : null;

/** The marks that cover every changed line of `places`, on both sides. */
export const sameEditChanges = (places: readonly SameEditPlace[]): MarkChange[] =>
  places.flatMap(({ path, before, after }) => [
    ...(before ? [{ path, side: "LEFT" as const, ...before, on: true }] : []),
    ...(after ? [{ path, side: "RIGHT" as const, ...after, on: true }] : []),
  ]);

/** `places` by file, both in their order. */
export const placesByFile = (
  places: readonly SameEditPlace[],
): ReadonlyMap<string, readonly SameEditPlace[]> => {
  const byFile = new Map<string, SameEditPlace[]>();
  for (const place of places) {
    const file = byFile.get(place.path);
    if (file) file.push(place);
    else byFile.set(place.path, [place]);
  }
  return byFile;
};
