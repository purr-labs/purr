// "Explain this": from some lines of the diff to a conversation about them in the Inspector.
import type { AiExplainSubject } from "@purr/api-types";

import { getSessionNow } from "./actions.ts";
import { captureWriteBinding, incarnationOfPr } from "./api.ts";
import { viewResolutionOf } from "./lib/aiPlaces.ts";
import { selectionBounds } from "./lib/lineSelection.ts";
import { HEAD_SCOPE } from "./lib/scope.ts";
import { isAiReady, startAiConversation } from "./queries/ai.ts";
import { prKey } from "./queries/keys.ts";
import { isSide, setInspectorTab, toast, useUi } from "./store.ts";

/** The feature's id, and its tab's. */
export const EXPLAIN = "explain";

/** Asks about `subject` as `scope` shows it, and shows the answer. */
export const explainLines = (
  subject: AiExplainSubject,
  scope: string = useUi.getState().scope,
): void => {
  const { pr } = useUi.getState();
  const session = getSessionNow();
  if (!pr || !session?.snapshotId) return;
  setInspectorTab(EXPLAIN);
  const key = prKey(pr);
  startAiConversation({
    owner: { ref: pr, incarnation: incarnationOfPr(key) },
    binding: captureWriteBinding(key),
    snapshotId: session.snapshotId,
    body: {
      start: crypto.randomUUID(),
      feature: EXPLAIN,
      subject,
      resolution: viewResolutionOf(session, scope),
      ...(scope === HEAD_SCOPE ? {} : { scope }),
    },
  });
};

/** Explains the selected lines, or else the focused one; the tab says how to set AI up first. */
export const runExplain = (): void => {
  if (!isAiReady()) {
    setInspectorTab(EXPLAIN);
    return;
  }
  const { focusLine, lineSelection, path } = useUi.getState();
  if (lineSelection) {
    const { side, start, end } = selectionBounds(lineSelection);
    explainLines({ path: lineSelection.path, side, from: start, to: end });
    return;
  }
  const [side = "", line] = focusLine?.split(":") ?? [];
  if (path === null || !isSide(side) || line === undefined) {
    toast("Click a line first");
    return;
  }
  explainLines({ path, side, from: Number(line), to: Number(line) });
};
