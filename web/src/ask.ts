// Asking AI: from lines of the diff, the comment box or the tab's own box, to a conversation in the
// Inspector.
import {
  AI_EXPLAIN_LINES,
  MAX_AI_PLACES,
  type AiAskedPlace,
  type AiAskSubject,
  type AiConversation,
  type AiLines,
  type AiStartBody,
  type AiStarted,
  type AiView,
} from "@purr/api-types";

import { getSessionNow, settleComposer } from "./actions.ts";
import { captureWriteBinding, incarnationOfPr, type WriteBinding } from "./api.ts";
import {
  askedBy,
  EMPTY_DRAFT,
  NEW_QUESTION,
  sentAs,
  withDraft,
  withoutSent,
  withPlace,
  withSent,
  type AskDraft,
  type AskState,
} from "./lib/askDrafts.ts";
import { composerDraftKey } from "./lib/drafts.ts";
import { askAiKey, commentKey, runExclusive } from "./lib/inflight.ts";
import { selectionBounds } from "./lib/lineSelection.ts";
import type { PrTab } from "./lib/prRef.ts";
import { shownRevs, type SideRevs } from "./lib/rowRevs.ts";
import { HEAD_SCOPE } from "./lib/scope.ts";
import { activePanelId } from "./navRegistry.ts";
import { actingOf, useActing, type ActingAnswer } from "./queries/acting.ts";
import {
  aiErrorText,
  aiViewShown,
  aiViewStateNow,
  dismissAiStart,
  isAiReady,
  isSpent,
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

/** The feature that writes walkthroughs. */
export const WALKTHROUGH = "walkthrough";

const ownerOf = (pr: PrTab): AiOwner => ({ ref: pr, incarnation: incarnationOfPr(prKey(pr)) });

/** The questions of one tab as one account sees them, whichever is shown by the time it is used. */
interface Asks {
  now: () => AskState;
  update: (change: (state: AskState) => AskState) => void;
}

/** Whose questions those are: the account the tab is read as, or "" for one read without. */
const accountOf = (acting: ActingAnswer | undefined): string => acting?.identityKey ?? "";

/** What `select` reads of the questions of the tab `pr`, as the account it is read as now. */
const useAsk = <T>(pr: PrTab, select: (state: AskState) => T): T => {
  const account = accountOf(useActing(pr));
  return useUi((state) => select(selectAsk(state, pr.locator, account)));
};

/** The question of `pr` that is shown; null for the list of them. */
export const useOpenQuestion = (pr: PrTab): string | null => useAsk(pr, ({ open }) => open);

/** What is in the box of `conversation`. */
export const useAskDraft = (pr: PrTab, conversation: string): AskDraft =>
  useAsk(pr, ({ drafts }) => drafts[conversation] ?? EMPTY_DRAFT);

const asksOf = (pr: PrTab): Asks => {
  const account = accountOf(actingOf(pr));
  return {
    now: () => selectAsk(useUi.getState(), pr.locator, account),
    update: (change) => updateAsk(pr.locator, account, change),
  };
};

/** Who asks, as of the click: an account chosen while it is under way does not ask it. */
interface Asker {
  owner: AiOwner;
  binding: WriteBinding;
  asks: Asks;
}

const askerOf = (pr: PrTab): Asker => ({
  owner: ownerOf(pr),
  binding: captureWriteBinding(prKey(pr)),
  asks: asksOf(pr),
});

/** Shows a question of `pr`, the tab on screen if none is named, or the list of them. */
export const openQuestion = (
  conversation: string | null,
  pr: PrTab | null = useUi.getState().pr,
): void => {
  if (pr) asksOf(pr).update((state) => ({ ...state, open: conversation, awaited: null }));
};

/**
 * Sends `body` under the start id its question goes by until it is answered (`AskState.sent`). The
 * same question asked while that is under way waits for the same answer: of two requests one could
 * be answered and the other fail, and what is left of that would be asked, and paid for, anew.
 */
const sendAs = async <Body extends object>(
  asks: Asks,
  conversation: string | null,
  body: Body,
  send: (body: Body & { start: string }) => Promise<AiStarted>,
): Promise<AiStarted> => {
  const question = sentAs(conversation, body);
  const start = asks.now().sent[question] ?? crypto.randomUUID();
  asks.update((state) => withSent(state, question, start));
  const settle = (): void => asks.update((state) => withoutSent(state, question, start));
  return await runExclusive(askAiKey(start), async () => {
    try {
      const started = await send({ ...body, start });
      settle();
      return started;
    } catch (error) {
      if (isSpent(error)) settle();
      throw error;
    }
  });
};

type StartFrom = Pick<AiStart, "from" | "draft">;

/**
 * Shows the question that `asking` starts once it did, unless the reader asked or opened another
 * after this click.
 */
const thenShown = async (asks: Asks, asking: () => Promise<AiStarted>): Promise<AiStarted> => {
  const click = crypto.randomUUID();
  asks.update((state) => ({ ...state, awaited: click }));
  const started = await asking();
  asks.update((state) =>
    state.awaited === click ? { ...state, open: started.conversation, awaited: null } : state,
  );
  return started;
};

const begin = (
  { owner, binding, asks }: Asker,
  { body, ...rest }: StartFrom & Pick<AiStart, "snapshotId"> & { body: Omit<AiStartBody, "start"> },
): Promise<AiStarted> =>
  sendAs(asks, null, body, (sent) => startAiConversation({ ...rest, owner, binding, body: sent }));

const askIn = (
  asker: Asker,
  subject: AiAskSubject,
  question: string | null,
  { snapshotId, resolution, scope }: AiView,
  from: StartFrom,
): Promise<AiStarted> =>
  begin(asker, {
    ...from,
    snapshotId,
    body: {
      feature: ASK,
      subject,
      ...(question === null ? {} : { question }),
      resolution,
      ...(scope === null || scope === HEAD_SCOPE ? {} : { scope }),
    },
  });

/** The tab a question is asked in: the one on screen. */
const askingTab = (): PrTab => {
  const { pr } = useUi.getState();
  if (!pr) throw new NotAskedError("No pull request is open.");
  return pr;
};

/** Asks about what `scope` shows now. */
const ask = async (
  subject: AiAskSubject,
  question: string | null,
  scope: string,
  from: StartFrom,
): Promise<AiStarted> => {
  const asker = askerOf(askingTab());
  return await thenShown(asker.asks, async () => {
    const view = await aiViewShown(asker.owner, getSessionNow(), scope);
    return await askIn(asker, subject, question, view, from);
  });
};

/** Says why nothing was sent; how it goes with what was is shown where it was asked. */
const sayNotAsked = (error: unknown): void => {
  if (error instanceof NotAskedError) toast(error.message);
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
export const askAgain = async (
  subject: AiAskSubject,
  question: string | null,
  view: AiView,
): Promise<AiStarted> => {
  const asker = askerOf(askingTab());
  return await thenShown(asker.asks, () =>
    askIn(asker, subject, question, view, { from: "again" }),
  );
};

/** Asks what the lines of `subject` do. The tab is shown at once, and says how it goes. */
export const explain = (subject: AiAskSubject, scope: string = useUi.getState().scope): void => {
  openQuestion(null);
  setInspectorTab(ASK);
  ask(subject, null, scope, { from: "explain" }).catch(sayNotAsked);
};

/**
 * Has a walkthrough written of what `scope` shows. How that goes is shown where it was asked for
 * (`useLastAiStart`, and the list of conversations once it has started).
 */
export const askForWalkthrough = async (subject: unknown, scope: string): Promise<AiStarted> => {
  const asker = askerOf(askingTab());
  dismissAiStart(asker.owner, "walkthrough");
  const { snapshotId, resolution } = await aiViewShown(asker.owner, getSessionNow(), scope);
  return await begin(asker, {
    from: "walkthrough",
    snapshotId,
    body: {
      feature: WALKTHROUGH,
      subject,
      resolution,
      ...(scope === HEAD_SCOPE ? {} : { scope }),
    },
  });
};

/** Sends an explanation that failed once more. */
export const explainAgain = (start: AiStart): void => {
  const { pr } = useUi.getState();
  if (!pr) return;
  const asker = askerOf(pr);
  thenShown(asker.asks, () => begin(asker, start)).catch(() => {});
};

/**
 * Asks what is in the tab's box for `conversation`, `NEW_QUESTION`'s being a new one. What was
 * asked leaves the box; what was written meanwhile stays. How it goes is shown there
 * (`useLastAiStart`, `useLastAiReply`).
 */
export const askDraft = async (conversation: string): Promise<void> => {
  const { pr } = useUi.getState();
  if (!pr) return;
  const { owner, binding, asks } = askerOf(pr);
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
      const body = {
        text: question === "" ? AI_EXPLAIN_LINES : question,
        ...(places.length === 0 ? {} : { subject }),
      };
      await sendAs(asks, conversation, body, (sent) =>
        replyToAi({ owner, binding, conversation, body: sent, draft: askedBy(draft) }),
      );
    }
  } catch (error) {
    sayNotAsked(error);
    return;
  }
  asks.update((state) => {
    const now = state.drafts[conversation];
    if (now === undefined || askedBy(now) !== askedBy(draft)) return state;
    return withDraft(state, conversation, EMPTY_DRAFT);
  });
};

/** Has the last answer of `conversation`, `turn`, go on, which a limit stopped. */
export const keepGoing = async (conversation: string, turn: string): Promise<AiStarted> => {
  const { owner, binding, asks } = askerOf(askingTab());
  return await sendAs(asks, conversation, { goOn: turn }, (body) =>
    replyToAi({ owner, binding, conversation, body }),
  );
};

/** Asks for more than the short answer of `turn`, the last of `conversation`. */
export const moreDetail = async (conversation: string, turn: string): Promise<AiStarted> => {
  const { owner, binding, asks } = askerOf(askingTab());
  return await sendAs(asks, conversation, { moreOn: turn }, (body) =>
    replyToAi({ owner, binding, conversation, body }),
  );
};

/** Changes what is in the box for `conversation`. */
export const editDraft = (conversation: string, change: (draft: AskDraft) => AskDraft): void => {
  const { pr } = useUi.getState();
  if (!pr) return;
  asksOf(pr).update((state) =>
    withDraft(state, conversation, change(state.drafts[conversation] ?? EMPTY_DRAFT)),
  );
};

/** Whether the lines of `place` are numbered as in `about`. */
const isOf = ({ left, right, revs }: AiAskedPlace, about: SideRevs): boolean =>
  revs === undefined ||
  ((!left || revs.left === about.left) && (!right || revs.right === about.right));

/**
 * Which box `place` goes to while `open` is shown, and why it is another one's, when that is
 * known. A question is about one version of the change.
 */
const boxFor = (
  pr: PrTab,
  open: string | null,
  place: AiAskedPlace,
): { at: string; apart?: AskDraft["apart"] } => {
  const owner = ownerOf(pr);
  const session = getSessionNow();
  const shown =
    open === null
      ? undefined
      : queryClient.getQueryData<AiConversation>(
          aiConversationKey(owner.ref, owner.incarnation, open),
        );
  if (shown === undefined || !session) return { at: NEW_QUESTION };
  if (shown.over !== null) return { at: NEW_QUESTION, apart: "over" };
  const state = aiViewStateNow(owner, session, shown);
  if (state === "older") return { at: NEW_QUESTION, apart: "older" };
  if (state === "unknown") return { at: NEW_QUESTION };
  return isOf(place, shown.revs) ? { at: shown.id } : { at: NEW_QUESTION, apart: "lines" };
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
  const { at, apart } = boxFor(pr, open, place);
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

/** Said of lines picked in versions that are not known, or not one. */
const SELECT_AGAIN = "Those lines have changed or are not shown. Select them again";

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
  const place = placeOfComposer(target);
  if (place === null) return Promise.resolve(SELECT_AGAIN);
  return runExclusive(commentKey(pr, target.path ?? "", target.side, target.line), async () => {
    try {
      await askAbout({ places: [place] }, typed === "" ? null : typed, scope);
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
  const place = placeOfComposer(target);
  if (place === null) return SELECT_AGAIN;
  if (addToQuestion(place, scope, typed) === "full") return TOO_MANY;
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
    toast(SELECT_AGAIN);
    return;
  }
  const place: AiAskedPlace = { path, ...(side === "LEFT" ? { left: lines } : { right: lines }) };
  explain({ places: [{ ...place, revs }] });
};

/** Explains the selected lines, or else the focused one. */
export const runExplain = (): void => {
  if (!isAiReady()) {
    toast("Set AI up in Settings first");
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
