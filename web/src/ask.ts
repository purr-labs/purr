// Asking AI: from lines of the diff, or the whole change, to a conversation in the Inspector.
import type { AiAskedPlace, AiAskSubject, AiLines } from "@purr/api-types";

import { getSessionNow } from "./actions.ts";
import { captureWriteBinding, incarnationOfPr } from "./api.ts";
import { viewResolutionOf } from "./lib/aiPlaces.ts";
import { selectionBounds } from "./lib/lineSelection.ts";
import { shownRevs, type SideRevs } from "./lib/rowRevs.ts";
import { HEAD_SCOPE } from "./lib/scope.ts";
import { activePanelId } from "./navRegistry.ts";
import { isAiReady, startAiConversation } from "./queries/ai.ts";
import { prKey } from "./queries/keys.ts";
import { isSide, setInspectorTab, toast, useUi } from "./store.ts";

/** The feature's id, and its tab's. */
export const ASK = "ask";

/** Asks what lines of `path` do, numbered as in `revs`, whatever was pushed since. */
const explainLines = (
  path: string,
  side: "LEFT" | "RIGHT",
  lines: AiLines,
  revs: SideRevs | null,
): void => {
  if (revs === null) {
    toast("Those lines have changed or are not shown. Select them again");
    return;
  }
  const place: AiAskedPlace = { path, ...(side === "LEFT" ? { left: lines } : { right: lines }) };
  askAbout({ places: [{ ...place, revs }] });
};

/** Asks `question`, or what the lines do, about `subject` as `scope` shows it; shows the answer. */
export const askAbout = (
  subject: AiAskSubject,
  question: string | null = null,
  scope: string = useUi.getState().scope,
): void => {
  const { pr } = useUi.getState();
  const session = getSessionNow();
  if (!pr || !session?.snapshotId) return;
  setInspectorTab(ASK);
  const key = prKey(pr);
  startAiConversation({
    owner: { ref: pr, incarnation: incarnationOfPr(key) },
    binding: captureWriteBinding(key),
    snapshotId: session.snapshotId,
    body: {
      start: crypto.randomUUID(),
      feature: ASK,
      subject,
      ...(question === null ? {} : { question }),
      resolution: viewResolutionOf(session, scope),
      ...(scope === HEAD_SCOPE ? {} : { scope }),
    },
  });
};

/** Explains the selected lines, or else the focused one; the tab says how to set AI up first. */
export const runExplain = (): void => {
  if (!isAiReady()) {
    setInspectorTab(ASK);
    return;
  }
  const { focusLine, lineSelection, path } = useUi.getState();
  if (lineSelection) {
    const { side, start, end } = selectionBounds(lineSelection);
    explainLines(lineSelection.path, side, { from: start, to: end }, lineSelection.revs ?? null);
    return;
  }
  const [side = "", line] = focusLine?.split(":") ?? [];
  if (path === null || !isSide(side) || line === undefined) {
    toast("Click a line first");
    return;
  }
  const at = Number(line);
  explainLines(
    path,
    side,
    { from: at, to: at },
    shownRevs(activePanelId(), path, `${side}:${line}`),
  );
};
