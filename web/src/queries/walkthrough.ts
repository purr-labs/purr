// The walkthrough of what is on screen. The server lays it out from the conversation it was written
// in; this page only shows it, and reads it again whenever that conversation brought more.
import {
  prApiPath,
  type PrLocated,
  type Walkthrough,
  type WalkthroughPayload,
  type WhitespaceMode,
} from "@purr/api-types";
import { useQuery, type DefaultError, type UseQueryResult } from "@tanstack/react-query";

import { incarnationOf } from "../api.ts";
import { HEAD_SCOPE } from "../lib/scope.ts";
import { queryClient } from "../queryClient.ts";
import { patchWalkAsk, useUi } from "../store.ts";
import { useCanBeAsked, type AiOwner } from "./ai.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { aiWalkthroughKey, isSameAiWalkthrough } from "./keys.ts";
import { sessionQuery, useRoutedPr, useSessionIncarnation, useSnapshotId } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

/** The view a walkthrough is of. */
interface WalkView {
  snapshotId: string;
  scope: string;
  ws: WhitespaceMode;
  /** The conversation it was written in; without it, the one the server picks. */
  of?: string | null;
}

const walkthroughUrl = (
  ref: PrLocated,
  { scope, ws, of = null }: Omit<WalkView, "snapshotId">,
): string => {
  const params = new URLSearchParams();
  if (scope !== HEAD_SCOPE) params.set("scope", scope);
  if (ws === "hidden") params.set("ws", "hide");
  if (of !== null) params.set("of", of);
  const query = params.toString();
  return `${prApiPath(ref)}/ai/walkthrough${query === "" ? "" : `?${query}`}`;
};

export const walkthroughQuery = (
  { ref, incarnation }: AiOwner,
  { snapshotId, scope, ws, of = null }: WalkView,
): QueryDef<WalkthroughPayload, DefaultError, ReturnType<typeof aiWalkthroughKey>> =>
  defineQuery({
    class: "snapshot",
    account: "viewer",
    route: "GET ai/walkthrough",
    snapshotId,
    // A turn can bring more of it while nobody looks, as with `aiPlacesQuery`.
    refetchOnMount: true,
    queryKey: aiWalkthroughKey(ref, incarnation, snapshotId, scope, ws, of),
    queryFn: ({ signal }) =>
      snapshotApi<WalkthroughPayload>(ref, walkthroughUrl(ref, { scope, ws, of }), snapshotId, {
        signal,
      }),
  });

// oxlint-disable-next-line purr/query-definitions -- the observer of no view: never fetches
const NO_WALKTHROUGH = {
  queryKey: aiWalkthroughKey({ locator: "none" }, null, "none", HEAD_SCOPE, "shown"),
  subscribed: false,
  queryFn: (): Promise<WalkthroughPayload> => Promise.reject(new Error("no view")),
};

type AskedView = ReturnType<typeof walkthroughQuery> | typeof NO_WALKTHROUGH;

/** The view on screen, with the walkthrough of the conversation `of`. */
const useAskedView = (of: string | null): { asked: AskedView; enabled: boolean } => {
  const pr = useRoutedPr();
  const snapshotId = useSnapshotId(pr);
  const incarnation = useSessionIncarnation(pr);
  const scope = useUi((state) => state.scope);
  const ws = useUi((state) => (state.hideWhitespace ? "hidden" : "shown"));
  const canBeAny = useCanBeAsked();
  const isKnown = pr !== null && snapshotId !== undefined && incarnation !== undefined;
  return {
    asked: isKnown
      ? walkthroughQuery({ ref: pr, incarnation }, { snapshotId, scope, ws, of })
      : NO_WALKTHROUGH,
    enabled: isKnown && canBeAny,
  };
};

/**
 * The walkthrough of the scope on screen: the one its reader stays with, or else the last one. Read
 * again when the turn that writes it brings a result or ends (`aiTurnQuery`). While another version
 * or whitespace setting of the same scope is read, the one before stays: the page of a stop would
 * empty under its reader. It says which versions its lines are of.
 */
export const useWalkthrough = (): UseQueryResult<WalkthroughPayload> => {
  const held = useUi(({ walkAsks, scope }) => walkAsks[scope]?.held ?? null);
  const { asked, enabled } = useAskedView(held);
  return useQuery({
    ...asked,
    placeholderData: (previous, query) =>
      query !== undefined && isSameAiWalkthrough(query.queryKey, asked.queryKey)
        ? previous
        : undefined,
    enabled,
  });
};

/** The last walkthrough of the scope on screen, whichever its reader stays with; as far as read. */
export const useLastWalkthrough = (): Walkthrough | null => {
  const { asked, enabled } = useAskedView(null);
  return walkOf(useQuery({ ...asked, enabled }).data);
};

/** What there is to walk through: nothing when its lines are of other versions than the view. */
export const walkOf = (payload: WalkthroughPayload | undefined): Walkthrough | null => {
  const walk = payload?.walkthrough ?? null;
  const isOfView =
    walk?.revs.left === payload?.revs.left && walk?.revs.right === payload?.revs.right;
  return isOfView ? walk : null;
};

/** The query of `scope` as it is on screen now, with the walkthrough of the conversation `of`. */
const askedNow = (scope: string, of: string | null): ReturnType<typeof walkthroughQuery> | null => {
  const { pr, hideWhitespace } = useUi.getState();
  const session = pr === null ? undefined : queryClient.getQueryData(sessionQuery(pr).queryKey);
  if (pr === null || session?.snapshotId === undefined) return null;
  return walkthroughQuery(
    { ref: pr, incarnation: incarnationOf(session) },
    { snapshotId: session.snapshotId, scope, ws: hideWhitespace ? "hidden" : "shown", of },
  );
};

const heldIn = (scope: string): string | null => useUi.getState().walkAsks[scope]?.held ?? null;

const payloadNow = (scope = useUi.getState().scope): WalkthroughPayload | undefined => {
  const asked = askedNow(scope, heldIn(scope));
  return asked === null ? undefined : queryClient.getQueryData(asked.queryKey);
};

/** Stays with the walkthrough on screen, if there is one, whatever is written after it. */
export const holdWalkthrough = (): void => {
  const { scope } = useUi.getState();
  const last = askedNow(scope, null);
  const walk = walkthroughNow();
  if (heldIn(scope) !== null || last === null || walk === null) return;
  const { queryKey } = askedNow(scope, walk.conversation)!;
  queryClient.setQueryData(queryKey, queryClient.getQueryData(last.queryKey));
  patchWalkAsk(scope, { held: walk.conversation });
};

/** `walkOf` for what is on screen, or over `scope`, with no placeholder: what was read by now. */
export const walkthroughNow = (scope?: string): Walkthrough | null => walkOf(payloadNow(scope));

/** Which conversation wrote it: null when there is none, undefined while that is not read. */
export const conversationOf = (
  payload: WalkthroughPayload | undefined,
): string | null | undefined =>
  payload === undefined ? undefined : (payload.walkthrough?.conversation ?? null);

/** `conversationOf` for what is on screen, or over `scope`. */
export const conversationNow = (scope?: string): string | null | undefined =>
  conversationOf(payloadNow(scope));
