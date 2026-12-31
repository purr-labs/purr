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
import { useUi } from "../store.ts";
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
}

const walkthroughUrl = (ref: PrLocated, scope: string, ws: WhitespaceMode): string => {
  const params = new URLSearchParams();
  if (scope !== HEAD_SCOPE) params.set("scope", scope);
  if (ws === "hidden") params.set("ws", "hide");
  const query = params.toString();
  return `${prApiPath(ref)}/ai/walkthrough${query === "" ? "" : `?${query}`}`;
};

export const walkthroughQuery = (
  { ref, incarnation }: AiOwner,
  { snapshotId, scope, ws }: WalkView,
): QueryDef<WalkthroughPayload, DefaultError, ReturnType<typeof aiWalkthroughKey>> =>
  defineQuery({
    class: "snapshot",
    account: "viewer",
    route: "GET ai/walkthrough",
    snapshotId,
    // A turn can bring more of it while nobody looks, as with `aiPlacesQuery`.
    refetchOnMount: true,
    queryKey: aiWalkthroughKey(ref, incarnation, snapshotId, scope, ws),
    queryFn: ({ signal }) =>
      snapshotApi<WalkthroughPayload>(ref, walkthroughUrl(ref, scope, ws), snapshotId, { signal }),
  });

// oxlint-disable-next-line purr/query-definitions -- the observer of no view: never fetches
const NO_WALKTHROUGH = {
  queryKey: aiWalkthroughKey({ locator: "none" }, null, "none", HEAD_SCOPE, "shown"),
  subscribed: false,
  queryFn: (): Promise<WalkthroughPayload> => Promise.reject(new Error("no view")),
};

/**
 * The walkthrough of the scope on screen. Read again when the turn that writes it brings a result
 * or ends (`aiTurnQuery`). While another version or whitespace setting of the same scope is read,
 * the one before stays: the page of a stop would empty under its reader. It says which versions its
 * lines are of.
 */
export const useWalkthrough = (): UseQueryResult<WalkthroughPayload> => {
  const pr = useRoutedPr();
  const snapshotId = useSnapshotId(pr);
  const incarnation = useSessionIncarnation(pr);
  const scope = useUi((state) => state.scope);
  const ws = useUi((state) => (state.hideWhitespace ? "hidden" : "shown"));
  const canBeAny = useCanBeAsked();
  const isKnown = pr !== null && snapshotId !== undefined && incarnation !== undefined;
  const asked = isKnown
    ? walkthroughQuery({ ref: pr, incarnation }, { snapshotId, scope, ws })
    : NO_WALKTHROUGH;
  return useQuery({
    ...asked,
    placeholderData: (previous, query) =>
      query !== undefined && isSameAiWalkthrough(query.queryKey, asked.queryKey)
        ? previous
        : undefined,
    enabled: isKnown && canBeAny,
  });
};

/** What there is to walk through: nothing when its lines are of other versions than the view. */
export const walkOf = (payload: WalkthroughPayload | undefined): Walkthrough | null => {
  const walk = payload?.walkthrough ?? null;
  const isOfView =
    walk?.revs.left === payload?.revs.left && walk?.revs.right === payload?.revs.right;
  return isOfView ? walk : null;
};

const payloadNow = (scope = useUi.getState().scope): WalkthroughPayload | undefined => {
  const { pr, hideWhitespace } = useUi.getState();
  const session = pr === null ? undefined : queryClient.getQueryData(sessionQuery(pr).queryKey);
  if (pr === null || session?.snapshotId === undefined) return undefined;
  const { queryKey } = walkthroughQuery(
    { ref: pr, incarnation: incarnationOf(session) },
    { snapshotId: session.snapshotId, scope, ws: hideWhitespace ? "hidden" : "shown" },
  );
  return queryClient.getQueryData(queryKey);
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
