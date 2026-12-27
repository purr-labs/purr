// Asking AI: from lines of the diff, the comment box or the tab's own box, to a conversation in the
// Inspector.
import {
  MAX_AI_PLACES,
  type AiAskedPlace,
  type AiAskSubject,
  type AiConversation,
  type AiLines,
  type AiStarted,
  type AiView,
} from "@purr/api-types";

import { getSessionNow, settleComposer } from "./actions.ts";
import { captureWriteBinding, incarnationOfPr } from "./api.ts";
import { viewResolutionOf, viewStateOf } from "./lib/aiPlaces.ts";
import {
  askedBy,
  EMPTY_DRAFT,
  NEW_QUESTION,
  withDraft,
  withPlace,
  type AskDraft,
  type AskState,
} from "./lib/askDrafts.ts";
import { composerDraftKey } from "./lib/drafts.ts";
import { commentKey, runExclusive } from "./lib/inflight.ts";
import { selectionBounds } from "./lib/lineSelection.ts";
import type { PrTab } from "./lib/prRef.ts";
import { shownRevs, type SideRevs } from "./lib/rowRevs.ts";
import { HEAD_SCOPE } from "./lib/scope.ts";
import { activePanelId } from "./navRegistry.ts";
import { actingOf, useActing, type ActingAnswer } from "./queries/acting.ts";
import {
  aiErrorText,
  isAiReady,
  isViewChanged,
  NotAskedError,
  replyToAi,
  startAiConversation,
  type AiOwner,
  type AiStart,
} from "./queries/ai.ts";
import { aiConversationKey, prKey } from "./queries/keys.ts";
import { queryClient } from "./queryClient.ts";
import {
  isSide,
  placeOfComposer,
  selectAsk,
  setInspectorTab,
  toast,
  updateAsk,
  useUi,
  type ComposerTarget,
} from "./store.ts";

/** The feature's id, and its tab's. */
export const ASK = "ask";

/** What a follow-up that only brings lines asks about them. */
const EXPLAIN_THESE = "Explain these lines.";

const ownerOf = (pr: PrTab): AiOwner => ({ ref: pr, incarnation: incarnationOfPr(prKey(pr)) });

/** The questions of one tab as one account sees them, whichever is shown by the time it is used. */
interface Asks {
  now: () => AskState;
  update: (change: (state: AskState) => AskState) => void;
}

/** Whose questions those are: the account the tab is read as, or "" for one read without. */
const accountOf = (acting: ActingAnswer | undefined): string => acting?.identityKey ?? "";

/** What the tab `pr` asks, as the account it is read as now. */
export const useAsks = (pr: PrTab): AskState => {
  const account = accountOf(useActing(pr));
  return useUi((state) => selectAsk(state, pr.locator, account));
};

const asksOf = (pr: PrTab): Asks => {
  const account = accountOf(actingOf(pr));
  return {
    now: () => selectAsk(useUi.getState(), pr.locator, account),
    update: (change) => updateAsk(pr.locator, account, change),
  };
};

/** Shows a question of `pr`, the tab on screen if none is named, or the list of them. */
export const openQuestion = (
  conversation: string | null,
  pr: PrTab | null = useUi.getState().pr,
): void => {
  if (pr) asksOf(pr).update((state) => ({ ...state, open: conversation, awaited: null }));
};

/** Sends `start`; what it began is then shown, unless the reader asked or opened another since. */
const begin = async (pr: PrTab, start: AiStart): Promise<AiStarted> => {
  const asks = asksOf(pr);
  const awaited = start.body.start;
  asks.update((state) => ({ ...state, awaited }));
  const started = await startAiConversation(start);
  asks.update((state) =>
    state.awaited === awaited ? { ...state, open: started.conversation, awaited: null } : state,
  );
  return started;
};

const askIn = async (
  subject: AiAskSubject,
  question: string | null,
  { snapshotId, resolution, scope }: AiView,
  from: Pick<AiStart, "from" | "draft">,
): Promise<AiStarted> => {
  const { pr } = useUi.getState();
  if (!pr) throw new NotAskedError("No pull request is open.");
  return await begin(pr, {
    owner: ownerOf(pr),
    binding: captureWriteBinding(prKey(pr)),
    snapshotId,
    body: {
      start: crypto.randomUUID(),
      feature: ASK,
      subject,
      ...(question === null ? {} : { question }),
      resolution,
      ...(scope === null || scope === HEAD_SCOPE ? {} : { scope }),
    },
    ...from,
  });
};

/** Asks about what `scope` shows now. */
const ask = async (
  subject: AiAskSubject,
  question: string | null,
  scope: string,
  from: Pick<AiStart, "from" | "draft">,
): Promise<AiStarted> => {
  const session = getSessionNow();
  if (!session?.snapshotId) {
    throw new NotAskedError("This pull request is still loading. Try again in a moment.");
  }
  const { snapshotId } = session;
  const resolution = viewResolutionOf(session, scope);
  return await askIn(subject, question, { snapshotId, resolution, scope }, from);
};

/**
 * Asks `question`, or what the lines do, about `subject` as `scope` shows it, and then shows the
 * answer. Rejects when nothing was asked, for whoever asked to say so.
 */
export const askAbout = async (
  subject: AiAskSubject,
  question: string | null,
  scope: string = useUi.getState().scope,
): Promise<AiStarted> => {
  const { pr } = useUi.getState();
  const started = await ask(subject, question, scope, { from: "comment" });
  if (useUi.getState().pr?.locator === pr?.locator) setInspectorTab(ASK);
  return started;
};

/** Asks what was asked before once more, about where its code is now, in `view`, and shows that. */
export const askAgain = (
  subject: AiAskSubject,
  question: string | null,
  view: AiView,
): Promise<AiStarted> => askIn(subject, question, view, { from: "again" });

/** Asks what the lines of `subject` do. The tab is shown at once, and says how it goes. */
export const explain = (subject: AiAskSubject, scope: string = useUi.getState().scope): void => {
  openQuestion(null);
  setInspectorTab(ASK);
  ask(subject, null, scope, { from: "explain" }).catch(() => {});
};

/** Sends an explanation that failed once more. */
export const explainAgain = (start: AiStart): void => {
  const { pr } = useUi.getState();
  if (pr) begin(pr, { ...start, binding: captureWriteBinding(prKey(pr)) }).catch(() => {});
};

/**
 * Asks what is in the tab's box for `conversation`, `NEW_QUESTION`'s being a new one. What was
 * asked leaves the box; what was written meanwhile stays. How it goes is shown there
 * (`useLastAiStart`, `useLastAiReply`).
 */
export const askDraft = async (conversation: string): Promise<void> => {
  const { pr } = useUi.getState();
  if (!pr) return;
  const asks = asksOf(pr);
  const draft = asks.now().drafts[conversation];
  if (draft === undefined) return;
  const { text, places, scope } = draft;
  const question = text.trim();
  const subject = { places: [...places] };
  try {
    if (conversation === NEW_QUESTION) {
      await ask(subject, question === "" ? null : question, scope ?? HEAD_SCOPE, {
        from: "question",
        draft: askedBy(draft),
      });
    } else {
      await replyToAi({
        owner: ownerOf(pr),
        binding: captureWriteBinding(prKey(pr)),
        conversation,
        body: {
          start: crypto.randomUUID(),
          text: question === "" ? EXPLAIN_THESE : question,
          ...(places.length === 0 ? {} : { subject }),
        },
        draft: askedBy(draft),
      });
    }
  } catch {
    return;
  }
  asks.update((state) => {
    const now = state.drafts[conversation];
    if (now === undefined || askedBy(now) !== askedBy(draft)) return state;
    return withDraft(state, conversation, EMPTY_DRAFT);
  });
};

/** Changes what is in the box for `conversation`. */
export const editDraft = (conversation: string, change: (draft: AskDraft) => AskDraft): void => {
  const { pr } = useUi.getState();
  if (!pr) return;
  asksOf(pr).update((state) =>
    withDraft(state, conversation, change(state.drafts[conversation] ?? EMPTY_DRAFT)),
  );
};

/** Which box lines go to while `open` is shown, and why it is another one's, when that is known. */
const boxFor = (pr: PrTab, open: string | null): { at: string; apart?: AskDraft["apart"] } => {
  const { ref, incarnation } = ownerOf(pr);
  const session = getSessionNow();
  const shown =
    open === null
      ? undefined
      : queryClient.getQueryData<AiConversation>(aiConversationKey(ref, incarnation, open));
  if (shown === undefined || !session) return { at: NEW_QUESTION };
  if (shown.over !== null) return { at: NEW_QUESTION, apart: "over" };
  const state = viewStateOf(session, shown);
  if (state === "same") return { at: shown.id };
  return state === "older" ? { at: NEW_QUESTION, apart: "older" } : { at: NEW_QUESTION };
};

/**
 * Puts lines, picked in `scope`, and what was typed about them in the tab's box and shows it:
 * that of the open question, or else a new one's. `full` when it takes no more places.
 */
export const addToQuestion = (
  place: AiAskedPlace,
  scope: string,
  text: string,
): "added" | "full" => {
  const { pr } = useUi.getState();
  if (!pr) return "full";
  const asks = asksOf(pr);
  const { open, drafts } = asks.now();
  const { at, apart } = boxFor(pr, open);
  const draft = drafts[at] ?? EMPTY_DRAFT;
  const added = withPlace(draft, place, scope, text);
  if (added === draft) return "full";
  asks.update((state) => ({
    ...withDraft(state, at, apart ? { ...added, apart } : added),
    open: at === NEW_QUESTION ? null : at,
    awaited: null,
  }));
  setInspectorTab(ASK);
  return "added";
};

const TOO_MANY = `A question can have ${String(MAX_AI_PLACES)} places at most.`;

/**
 * Asks what was typed in the comment box of `target`, or what its lines do, in the box's place in
 * line: it sends one thing at a time. Then only that box closes, if it still says that. Answers
 * why nothing was asked, if so.
 */
export const askFromComposer = (
  target: ComposerTarget,
  typed: string,
  scope: string,
): Promise<string | null> => {
  const { pr } = useUi.getState();
  if (!pr) return Promise.resolve(null);
  return runExclusive(commentKey(pr, target.path ?? "", target.side, target.line), async () => {
    try {
      const subject = { places: [placeOfComposer(target)] };
      await askAbout(subject, typed === "" ? null : typed, scope);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const reason = aiErrorText(error);
      return isViewChanged(error) ? `${reason} Refresh, then ask again.` : reason;
    }
    settleComposer(pr, composerDraftKey(target), typed);
    return null;
  });
};

/** Moves the lines and text of that box to the tab's question; answers why not, if it stays. */
export const addFromComposer = (
  target: ComposerTarget,
  typed: string,
  scope: string,
): string | null => {
  const { pr } = useUi.getState();
  if (!pr) return null;
  if (addToQuestion(placeOfComposer(target), scope, typed) === "full") return TOO_MANY;
  settleComposer(pr, composerDraftKey(target), typed);
  return null;
};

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
  explain({ places: [{ ...place, revs }] });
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
