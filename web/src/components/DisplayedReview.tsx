import { useLayoutEffect } from "react";

import { displayReview } from "../lib/displayedReview.ts";
import { useSession } from "../queries.ts";
import { useShownMoves } from "../queries/shownMoves.ts";
import { useUi } from "../store.ts";

/**
 * Draws nothing: keeps what the open PR's review shows (`displayedReview`), from each commit that
 * draws it. A component of its own, so that marks redraw it and not the app.
 */
export const DisplayedReview = (): null => {
  const pr = useUi((state) => state.pr);
  const session = useSession().data;
  const moves = useShownMoves(session);
  useLayoutEffect(
    () =>
      pr !== null && session !== undefined ? displayReview(pr, { session, moves }) : undefined,
    [pr, session, moves],
  );
  return null;
};
