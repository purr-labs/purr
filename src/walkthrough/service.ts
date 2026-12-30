/** The walkthrough of a view: `GET ai/walkthrough`, what was saved laid over the marks' diff. */
import { newsStopOf, walkthroughIdOf } from "@purr/api-types";
import type {
  AiConversation,
  ChangedSinceReviewEntry,
  MovesResponse,
  Walkthrough,
  WalkthroughPayload,
  WalkStop,
  WalkStopKind,
  WhitespaceMode,
} from "@purr/api-types";
import { lastNumberOf, resultsIn } from "../ai/conversations.ts";
import { AiRefusedError } from "../ai/refusal.ts";
import { CARRIED, type ResultRecord } from "../ai/tools/tool.ts";
import {
  createPartitionedCache,
  createWeakOwnerMemo,
  type DisposerScope,
  type PartitionedCache,
} from "../cache.ts";
import { changedSinceReview } from "../changedSinceReview.ts";
import { historyGeneration } from "../historyGeneration.ts";
import { scopeDiffFailed, scopeDiffLoad } from "../marks.ts";
import { sessionScopeOf, type Session } from "../review.ts";
import { BadRequest } from "../scope.ts";
import type { ResolvedScope } from "../scopeResolver.ts";
import { layOut } from "./layout.ts";
import { pushBetween, pushed, type Push, type Revs } from "./push.ts";
import { restOf, type RestRow } from "./rest.ts";
import { beforeIn, MADE_BY_ANOTHER, SAVED, savedIn, type CarriedWalk } from "./saved.ts";
import { whereItWent } from "./whereItWent.ts";

interface LaidOut {
  /** How many results it was made of: a conversation only ever gets more. */
  results: number;
  /** Whether more were to come then. */
  isWriting: boolean;
  /** What was open then: the same list for as long as that is so. */
  outstanding: readonly ChangedSinceReviewEntry[];
  /** The moved code that was known then: the same answer for as long as it is kept. */
  moves: MovesResponse | null;
  walkthrough: Walkthrough;
}

const cachesOf = createWeakOwnerMemo(
  (
    scope: DisposerScope,
  ): {
    rest: PartitionedCache<Session, string, RestRow[]>;
    pushes: PartitionedCache<Session, string, Push | null>;
    walks: PartitionedCache<Session, string, LaidOut>;
  } => ({
    rest: createPartitionedCache(
      {
        name: "walkthrough-rest",
        invalidation: { on: "never", why: "a function of revisions, which never change" },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: 20,
      },
      { scope },
      (key) => key,
    ),
    pushes: createPartitionedCache(
      {
        name: "walkthrough-push",
        invalidation: { on: "never", why: "a function of revisions and of the history in the key" },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: 10,
      },
      { scope },
      (key) => key,
    ),
    walks: createPartitionedCache(
      {
        name: "walkthrough",
        invalidation: {
          on: "never",
          why: "a function of revisions, and of what each entry says it was made of",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: 10,
      },
      { scope },
      (key) => key,
    ),
  }),
);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: the same list each time, as the entries compare it
const NOTHING_OPEN: readonly ChangedSinceReviewEntry[] = [];

/** How many changed lines the stops of `kind` have. */
const linesOf = (stops: readonly WalkStop[], of: WalkStopKind): number =>
  stops
    .filter(({ kind }) => kind === of)
    .flatMap(({ files }) => files.flatMap(({ lines }) => [...lines.before, ...lines.after]))
    .reduce((sum, { start, end }) => sum + end - start + 1, 0);

/** The diff of `revs` for the marks; `cached` when git said all of it. */
const diffOf = async (session: Session, { left, right }: Revs, mode: WhitespaceMode) => {
  const loaded = await scopeDiffLoad(session, { base: left, head: right }, mode);
  if (scopeDiffFailed(loaded)) throw new Error(`git diff failed for ${left}..${right}`);
  return loaded;
};

/** Which file is which after a push is read from the commits, and from where marks went before. */
const historyOf = (session: Session): string => {
  const { pr, state } = session;
  const last = state.carryOvers?.at(-1)?.at ?? "";
  return [historyGeneration(session), pr.commits.length, last].join("\x1f");
};

/** From the versions `conversation` is about to `revs`, whose diff is `shown`; null for the same. */
const pushTo = async (
  session: Session,
  { revs: from }: Pick<AiConversation, "revs">,
  revs: Revs,
  shown: Awaited<ReturnType<typeof diffOf>>,
): Promise<{ push: Push | null } | null> => {
  if (from.left === revs.left && from.right === revs.right) return null;
  if (!shown.cached) throw new Error(`git did not say all of ${revs.left}..${revs.right}`);
  // With some of the commits, a file can be taken for another. The marks wait for all of them too.
  if (session.commitsPaging === "failed") throw new AiRefusedError("ai-commits-unread");
  if (session.commitsPaging) throw new Error("the commits of the change are still being read");
  const { pushes } = cachesOf(sessionScopeOf(session));
  const history = historyOf(session);
  const key = [session.base, from.left, from.right, revs.left, revs.right, history].join("\x1f");
  const { value: push } = await pushes.get(session, key, async () => {
    const found = await pushBetween(session, { from, to: revs, shown: shown.files });
    return { kind: found === null ? "failure" : "ok", value: found };
  });
  return { push };
};

const VERSIONS_GONE =
  "The commits this walkthrough was written for are not here any more, so nothing can be added to it. Write a new one.";

/** Whether it goes on with a walkthrough in a way that only another purr reads. */
export const isUnreadable = ({ turns }: AiConversation): boolean =>
  beforeIn(resultsIn(turns)).kind === "unreadable";

/**
 * Whether `conversation` has something to walk through, or stands for one that had: a stop, purr's
 * own stops once the model is done and found none to make, or what was there before a push.
 */
export const hasSomethingToShow = ({ last, turns }: AiConversation): boolean => {
  const results = resultsIn(turns);
  return last === "done" || beforeIn(results).kind === "read" || savedIn(results).claims.length > 0;
};

/**
 * What `conversation` saved, as it stands in the versions of `scope`: a walkthrough of those can
 * begin with it.
 */
export const carriedTo = async (
  session: Session,
  { left, right }: Pick<ResolvedScope, "left" | "right">,
  conversation: AiConversation,
): Promise<ResultRecord> => {
  const results = resultsIn(conversation.turns);
  const before = beforeIn(results);
  // Without it, lines of its stops would be taken for ones that no stop has.
  if (before.kind === "unreadable") throw new BadRequest(MADE_BY_ANOTHER);
  const saved = savedIn(results);
  const shown = await diffOf(session, { left, right }, "shown");
  const pushedTo = await pushTo(session, conversation, { left, right }, shown);
  // Nobody can say what of it still stands, and what was there before it is still shown.
  if (pushedTo?.push === null) throw new BadRequest(VERSIONS_GONE);
  const { claims, parts } =
    pushedTo === null
      ? saved
      : await pushed(session, pushedTo.push, saved, shown.files, conversation.id);
  const stops = claims.filter(({ files }) => files.length > 0);
  const kept = new Set(stops.map(({ part }) => part));
  // An attempt that told nothing leaves what it was asked about to the next one.
  const hasTold = before.kind === "none" || saved.claims.some(({ isNew }) => isNew);
  const walk: CarriedWalk = {
    untold: [...(hasTold ? [] : before.walk.untold), newsStopOf(conversation.id)],
    claims: stops,
    parts: parts.filter(({ part }) => kept.has(part)),
  };
  // As it is read again: what does not parse now would be a walkthrough without its stops later.
  const data = SAVED[CARRIED].data.parse(walk);
  return {
    seq: 1,
    kind: "result",
    id: `carried-${String(lastNumberOf(results) + 1)}`,
    type: CARRIED,
    version: SAVED[CARRIED].version,
    data,
  };
};

/**
 * `conversation` over the view of `scope`. A stop comes every few seconds while it is written, so
 * only what a new one changes is worked out again.
 */
export const walkthroughFor = async (
  session: Session,
  {
    scope,
    mode,
    conversation,
    moves,
  }: {
    scope: ResolvedScope;
    mode: WhitespaceMode;
    conversation: AiConversation;
    /** The code moved in the view; null while that is not all known. */
    moves: MovesResponse | null;
  },
): Promise<WalkthroughPayload> => {
  const revs = { left: scope.left, right: scope.right };
  const results = resultsIn(conversation.turns);
  const before = beforeIn(results);
  if (before.kind === "unreadable") return { revs, walkthrough: null };
  const isWriting = conversation.last === null;
  const outstanding =
    scope.scope.kind === "head" ? (await changedSinceReview(session)).entries : NOTHING_OPEN;
  const { rest: restCache, walks } = cachesOf(sessionScopeOf(session));
  const view = [session.base, revs.left, revs.right].join("\x1f");
  const { revs: from } = conversation;
  const isPushed = from.left !== revs.left || from.right !== revs.right;
  const history = isPushed ? historyOf(session) : "";
  const key = [conversation.id, view, mode, history].join("\x1f");
  const held = walks.peek(session, key)?.value;
  if (
    held?.results === results.length &&
    held.isWriting === isWriting &&
    held.outstanding === outstanding &&
    held.moves === moves
  ) {
    return { revs, walkthrough: held.walkthrough };
  }

  // What a file is by purr's rules does not depend on what is hidden of it.
  const shown = await diffOf(session, revs, "shown");
  const { files } = mode === "shown" ? shown : await diffOf(session, revs, mode);
  const { value: rest } = await restCache.get(session, view, async () => ({
    kind: shown.cached ? "ok" : "failure",
    value: await restOf(session, shown.files),
  }));
  const saved = savedIn(results);
  const pushedTo = await pushTo(session, conversation, revs, shown);
  // What it was written about is not here any more: nothing it says can be shown.
  if (pushedTo?.push === null) return { revs, walkthrough: null };
  const push = pushedTo?.push ?? null;
  const now = push && (await pushed(session, push, saved, shown.files, conversation.id));
  const laid = layOut({
    files,
    shown: shown.files,
    ...(now ?? saved),
    rest,
    outstanding,
    changedThen: push?.changedThen ?? null,
    conversation: conversation.id,
  });
  const walkthrough: Walkthrough = {
    conversation: conversation.id,
    id: walkthroughIdOf(conversation),
    ...(isWriting ? { isWriting } : {}),
    revs,
    ...laid,
    overall: moves && whereItWent(files, laid, moves.moves),
    push: now && { added: linesOf(laid.last, "new"), gone: now.gone, old: now.old },
  };
  if (shown.cached) {
    walks.put(session, key, {
      kind: "ok",
      value: { results: results.length, isWriting, outstanding, moves, walkthrough },
    });
  }
  return { revs, walkthrough };
};
