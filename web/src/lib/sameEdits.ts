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

/** What a mark is made on, taken when it is made: its answer may find the reader elsewhere. */
export interface EditSource {
  prKey: string;
  /** Whose review it is. */
  binding: WriteBinding;
  /** The view it is made in, and what that view showed: the server's own tokens for it. */
  scope: string;
  snapshotId: string;
  resolution: string;
  revs: { left: string; right: string };
  mode: WhitespaceMode;
  path: string;
  /** The lines marked; null for the whole file. */
  lines: readonly MarkChange[] | null;
}

/** A mark that landed, whose edit may be in other places too. */
export interface MarkedEdit extends EditSource {
  /** The review's revision after it. */
  at: number;
  epoch: number;
  /** Whether its places are on offer: they stay so while any is left. */
  isOffered: boolean;
}

/**
 * The other places with the edit of `marked`, as the server found them at one revision of the
 * review. It never changes: what no longer holds is taken away, and another one may come.
 */
export interface SameEditOffer {
  marked: MarkedEdit;
  revision: number;
  answer: SameEditsPayload;
}

/** Fewer places than this are marked by hand as fast as an offer is read. */
export const MIN_SAME_EDITS = 3;

/** Whether what `marked` was made on is still what the reader has on screen, as the same reviewer. */
export const isStillShown = (
  marked: MarkedEdit,
  state: Pick<UiState, "pr" | "scope" | "activeCommit" | "hideWhitespace">,
  session: SessionPayload | undefined,
): boolean =>
  session !== undefined &&
  state.activeCommit === null &&
  state.pr?.locator === marked.prKey &&
  state.scope === marked.scope &&
  modeOf(state) === marked.mode &&
  (session.snapshotId ?? "unbound") === marked.snapshotId &&
  viewResolutionOf(session, marked.scope) === marked.resolution &&
  session.stamp.epoch === marked.epoch &&
  marked.binding.current();

/** The newest revision of the review that is known here: what is offered was found at that one. */
export const reviewRevisionOf = (
  session: SessionPayload | undefined,
  pending: readonly PendingReview[],
  marks: readonly MarkedEdit[],
): number =>
  Math.max(
    session?.stamp.revision ?? 0,
    ...pending.map(({ ack }) => ack?.at ?? 0),
    ...marks.map(({ at }) => at),
  );

/**
 * The offer to show for `marks`, newest first, by what the server answered for each: a newer
 * mark's before an older one's, and none while a newer one's answer is out. `spent` are the marks
 * that make no offer, or whose offer a newer one replaces.
 */
export const chooseOffer = (
  marks: readonly MarkedEdit[],
  answers: readonly { isPending: boolean; data: SameEditsPayload | undefined }[],
  revision: number,
): { offer: SameEditOffer | null; spent: readonly MarkedEdit[] } => {
  for (const [index, marked] of marks.entries()) {
    const { isPending, data } = answers[index]!;
    if (isPending) return { offer: null, spent: marks.slice(0, index) };
    // Found in other versions than the mark was made on: another edit may be in its lines.
    const isOfMark = data?.revs.left === marked.revs.left && data.revs.right === marked.revs.right;
    if (isOfMark && data.same.length >= (marked.isOffered ? 1 : MIN_SAME_EDITS)) {
      return {
        offer: { marked, revision, answer: data },
        spent: marks.filter((other) => other !== marked),
      };
    }
  }
  return { offer: null, spent: marks };
};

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
