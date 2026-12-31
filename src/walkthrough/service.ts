/** The walkthrough of a view: `GET ai/walkthrough`, what was saved laid over the marks' diff. */
import type {
  AiConversation,
  ChangedSinceReviewEntry,
  MovesResponse,
  Walkthrough,
  WalkthroughPayload,
  WhitespaceMode,
} from "@purr/api-types";
import { resultsIn } from "../ai/conversations.ts";
import {
  createPartitionedCache,
  createWeakOwnerMemo,
  type DisposerScope,
  type PartitionedCache,
} from "../cache.ts";
import { changedSinceReview } from "../changedSinceReview.ts";
import { scopeDiffFailed, scopeDiffLoad } from "../marks.ts";
import { sessionScopeOf, type Session } from "../review.ts";
import type { ResolvedScope } from "../scopeResolver.ts";
import { layOut } from "./layout.ts";
import { restOf, type RestRow } from "./rest.ts";
import { savedIn } from "./saved.ts";
import { standingIn } from "./standing.ts";
import { whereItWent } from "./whereItWent.ts";

/**
 * Whether there is something to walk through in `conversation`: a stop, or purr's own once the
 * model is done and found none to make.
 */
export const hasSomethingToShow = ({ last, turns }: AiConversation): boolean =>
  last === "done" || savedIn(resultsIn(turns)).claims.length > 0;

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

/**
 * `conversation` over the view of `scope`; null when the reader asked for none there. A stop comes
 * every few seconds while it is written, so only what a new one changes is worked out again.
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
    conversation: AiConversation | null;
    /** The code moved in the view; null while that is not all known. */
    moves: MovesResponse | null;
  },
): Promise<WalkthroughPayload> => {
  const revs = { left: scope.left, right: scope.right };
  if (conversation === null) return { revs, walkthrough: null };
  const results = resultsIn(conversation.turns);
  const isWriting = conversation.last === null;
  const outstanding =
    scope.scope.kind === "head" ? (await changedSinceReview(session)).entries : NOTHING_OPEN;
  const { rest: restCache, walks } = cachesOf(sessionScopeOf(session));
  const view = [session.base, revs.left, revs.right].join("\x1f");
  const key = [conversation.id, view, mode].join("\x1f");
  const held = walks.peek(session, key)?.value;
  if (
    held?.results === results.length &&
    held.isWriting === isWriting &&
    held.outstanding === outstanding &&
    held.moves === moves
  ) {
    return { revs, walkthrough: held.walkthrough };
  }

  const load = async (as: WhitespaceMode) => {
    const loaded = await scopeDiffLoad(session, { base: revs.left, head: revs.right }, as);
    if (scopeDiffFailed(loaded)) throw new Error(`git diff failed for ${revs.left}..${revs.right}`);
    return loaded;
  };
  // What a file is by purr's rules does not depend on what is hidden of it.
  const shown = await load("shown");
  const { files } = mode === "shown" ? shown : await load(mode);
  const { value: rest } = await restCache.get(session, view, async () => ({
    kind: shown.cached ? "ok" : "failure",
    value: await restOf(session, shown.files),
  }));
  // Of a changed file nothing stands that is without a line on screen: its new mode or name would
  // go with a claim on lines. Who has a line on screen is the same either way.
  const { isKnown, ...saved } = await standingIn(
    session,
    savedIn(results),
    files,
    conversation.revs,
    revs,
  );
  const laid = layOut({ files, shown: shown.files, ...saved, rest, outstanding });
  const walkthrough: Walkthrough = {
    conversation: conversation.id,
    ...(isWriting ? { isWriting } : {}),
    revs,
    ...laid,
    overall: moves && whereItWent(files, laid, moves.moves),
    push: null,
  };
  if (shown.cached && isKnown) {
    walks.put(session, key, {
      kind: "ok",
      value: { results: results.length, isWriting, outstanding, moves, walkthrough },
    });
  }
  return { revs, walkthrough };
};
