import type { MovedSinceReview } from "@purr/api-types";
import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";

import { displayedReview } from "../lib/displayedReview.ts";
import { marksKey, movedSinceReviewKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  fixtureRef,
  makeFile,
  makeMarks,
  makeSession,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { DisplayedReview } from "./DisplayedReview.tsx";

beforeEach(() => resetUi({ scope: "head" }));
afterEach(() => {
  cleanup();
  queryClient.clear();
});

const move: MovedSinceReview = {
  id: "m",
  reviewedAt: "r",
  comparison: { base: "r", head: "head-sha" },
  source: { path: "src/old.ts", startLine: 1, endLine: 1 },
  reviewed: [[1, 1]],
  target: { path: "src/new.ts", startLine: 5, endLine: 5 },
  changed: [[5, 5]],
  changedHidden: [[5, 5]],
  allChanges: { base: "base-sha", head: "head-sha" },
  anchorLine: 5,
  items: [],
};

it("keeps the moves whose marker the screen shows, as marks come in", async () => {
  const marks = makeMarks({}, { base: "base-sha", head: "head-sha" });
  queryClient.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
    moves: [move],
    pending: false,
    incomplete: false,
  });
  const { unmount } = renderWithData(<DisplayedReview />, {
    session: makeSession({ headFiles: [makeFile("src/new.ts")] }),
    marks,
    client: queryClient,
  });
  const shown = () => displayedReview(fixtureRef)?.moves.map(({ id }) => id);
  expect(shown()).toEqual(["m"]);
  act(() => {
    queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), {
      ...marks,
      coverage: { "src/new.ts": { newLines: [5], oldLines: [] } },
    });
  });
  await waitFor(() => expect(shown()).toEqual([]));
  unmount();
  expect(shown()).toBeUndefined();
});
