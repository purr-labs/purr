// Who has what of a diff, of all that was claimed of it.
import type { DiffFileInput } from "../marks.ts";
import type { Edit } from "../sameEdit.ts";
import { claimLines, takenIn, type Claim, type ClaimedFile } from "./claims.ts";
import { editsIn, filesWith, placesOf } from "./group.ts";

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

/** What a claim has of the diff with nothing hidden. */
export interface Settled {
  claim: Claim;
  /** With the lines it has, without those it has nothing of. */
  files: ClaimedFile[];
  /** Of a `same` or `near` stop. */
  places: Edit[];
}

/**
 * Who has what, in the order the claims were saved. This is worked out before anything is hidden:
 * what hidden whitespace leaves of an edit can look like another one.
 */
export const settle = (shown: readonly DiffFileInput[], claims: readonly Claim[]): Settled[] => {
  const taken = takenIn(shown);
  const editsAt = editsIn(shown);
  return claims.map((saved) => {
    const claim = withFilesOnce(saved);
    const places = claim.kind === "story" ? [] : placesOf(taken, editsAt, claim);
    const wanted = claim.kind === "story" ? claim.files : filesWith(claim.files, places);
    const files = wanted.flatMap((file) => {
      const got = claimLines(taken, { path: file.path, lines: file.lines, by: claim.title });
      return "problem" in got ? [] : [{ ...file, lines: got.lines }];
    });
    return { claim, files, places };
  });
};
