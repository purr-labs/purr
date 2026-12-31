// Who has what of a diff, of all that was claimed of it. The page, the model's tools and what the
// model is asked all go by this, so what one calls unplaced the others do too.
import type { ResultRecord } from "../ai/tools/tool.ts";
import type { DiffFileInput } from "../marks.ts";
import type { Edit } from "../sameEdit.ts";
import { claimLines, takenIn, type Claim, type ClaimedFile, type Taken } from "./claims.ts";
import { editsIn, filesWith, placesOf } from "./group.ts";
import { savedIn, type SavedWalk } from "./saved.ts";

/** `claim` with each of its files once: that is one step for the reader. */
export const withFilesOnce = (claim: Claim): Claim => ({
  ...claim,
  files: [...Map.groupBy(claim.files, ({ path }) => path).values()].map((all) => ({
    ...all.reduceRight((later, earlier) => ({ ...later, ...earlier })),
    lines: {
      before: all.flatMap(({ lines }) => lines.before),
      after: all.flatMap(({ lines }) => lines.after),
    },
  })),
});

/** A claim, and what it has of the diff with nothing hidden, which is not nothing. */
export interface Settled {
  claim: Claim;
  /** With the lines it has, without those it has nothing of. */
  files: ClaimedFile[];
  /** Of a `same` or `near` stop. */
  places: Edit[];
}

/**
 * Who has what, in the order the claims were saved, without those that have nothing. This is worked
 * out before anything is hidden: what hidden whitespace leaves of an edit can look like another one.
 */
export const settle = (
  shown: readonly DiffFileInput[],
  claims: readonly Claim[],
): { settled: Settled[]; taken: Taken } => {
  const taken = takenIn(shown);
  const editsAt = editsIn(shown);
  const settled = claims.flatMap((saved): Settled[] => {
    const claim = withFilesOnce(saved);
    const places = claim.kind === "story" ? [] : placesOf(taken, editsAt, claim);
    const wanted = claim.kind === "story" ? claim.files : filesWith(claim.files, places);
    const files = wanted.flatMap((file) => {
      const got = claimLines(taken, { path: file.path, lines: file.lines, by: claim.title });
      return "problem" in got ? [] : [{ ...file, lines: got.lines }];
    });
    return files.length > 0 ? [{ claim, files, places }] : [];
  });
  return { settled, taken };
};

/** What `results` say of the diff `shown`: its stops with the lines they have, and who has which. */
export const settledIn = (
  shown: readonly DiffFileInput[],
  results: readonly ResultRecord[],
): SavedWalk & { taken: Taken } => {
  const { claims, parts } = savedIn(results);
  const { settled, taken } = settle(shown, claims);
  return { claims: settled.map(({ claim, files }) => ({ ...claim, files })), parts, taken };
};
