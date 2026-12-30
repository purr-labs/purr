// The walkthrough of what is on screen. The server lays it out from the conversation it was written
// in; this page only shows it, and reads it again whenever that conversation brought more.
import {
  prApiPath,
  type PrLocated,
  type Walkthrough,
  type WalkthroughPayload,
  type WhitespaceMode,
} from "@purr/api-types";
import { hashKey, useQuery, type DefaultError, type UseQueryResult } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useMemo } from "react";

import { incarnationOf } from "../api.ts";
import { HEAD_SCOPE } from "../lib/scope.ts";
import { modeOf } from "../lib/whitespaceMode.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { useCanBeAsked, type AiOwner } from "./ai.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { aiWalkthroughKey, isSameAiWalkthrough, modeOfAiWalkthrough } from "./keys.ts";
import {
  sessionQuery,
  useCommitsLoading,
  useRoutedPr,
  useSessionIncarnation,
  useSnapshotId,
} from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

/** The view a walkthrough is of. */
interface WalkView {
  snapshotId: string;
  scope: string;
  ws: WhitespaceMode;
  /** `Walkthrough.id` of the one wanted; without it, the one the server picks. */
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

interface Asked {
  asked: AskedView;
  enabled: boolean;
}

/** The view on screen, with the walkthrough `of`. */
const useAskedView = (of: string | null): Asked => {
  const pr = useRoutedPr();
  const snapshotId = useSnapshotId(pr);
  const incarnation = useSessionIncarnation(pr);
  const scope = useUi((state) => state.scope);
  const ws = useUi((state) => (state.hideWhitespace ? "hidden" : "shown"));
  const canBeAny = useCanBeAsked();
  // Where its lines went with a push is not known before all commits are.
  const isWaiting = useCommitsLoading(pr);
  const isKnown = pr !== null && snapshotId !== undefined && incarnation !== undefined;
  return {
    asked: isKnown
      ? walkthroughQuery({ ref: pr, incarnation }, { snapshotId, scope, ws, of })
      : NO_WALKTHROUGH,
    enabled: isKnown && canBeAny && !isWaiting,
  };
};

/** What was read before, and the whitespace setting it was read with. */
interface Before extends WalkthroughPayload {
  readonly readWith: WhitespaceMode;
}

const isBefore = (payload: WalkthroughPayload): payload is Before => "readWith" in payload;

/**
 * While another version or whitespace setting of the same scope is read, the one before stays: the
 * page of a stop would empty under its reader. It says which versions its lines are of, and its key
 * which setting: the settings since then say nothing of it, as reads come and fail between renders.
 */
const beforeOf =
  ({ queryKey }: AskedView) =>
  (
    previous: WalkthroughPayload | undefined,
    query: { queryKey: readonly unknown[] } | undefined,
  ): Before | undefined =>
    previous !== undefined && query !== undefined && isSameAiWalkthrough(query.queryKey, queryKey)
      ? { ...previous, readWith: modeOfAiWalkthrough(query.queryKey) }
      : undefined;

/**
 * `payload` for a reader who is in the walkthrough `held`: asked for one that it does not have, the
 * server answers another, whose stops can have the same names.
 */
const asHeld = (payload: WalkthroughPayload, held: string | null): WalkthroughPayload =>
  held === null || payload.walkthrough === null || payload.walkthrough.id === held
    ? payload
    : { ...payload, walkthrough: null };

const useHeld = (): string | null => useUi(({ walkAsks, scope }) => walkAsks[scope]?.held ?? null);

/**
 * The read of the walkthrough of the scope on screen: of the one its reader is in, or else of the one
 * the server picks; what there is of it is `useShownWalk`, and what is known of it `useWalkRead`. Read
 * again when the turn that writes it brings a result or ends (`aiTurnQuery`).
 */
export const useWalkthrough = (): UseQueryResult<WalkthroughPayload> => {
  const held = useHeld();
  const { asked, enabled } = useAskedView(held);
  return useQuery({ ...asked, placeholderData: beforeOf(asked), enabled });
};

export interface ShownWalk {
  readonly walk: Walkthrough | null;
  /** `Walkthrough.id`: null when there is none, undefined while that is not read. */
  readonly id: string | null | undefined;
  /** The whitespace setting it was read with: what is a changed line, and so in a stop, is by it. */
  readonly ws: WhitespaceMode;
  /** Whether it is the one from before, while another version or whitespace setting is read. */
  readonly isPlaceholder: boolean;
  /** Whether that is what there is now: it is read, and not being read again. */
  readonly isSettled: boolean;
}

/** What `ShownWalkContext` provides: the very walkthrough that was read, as marks go by which it is. */
export const useReadShownWalk = (): ShownWalk => {
  const held = useHeld();
  const { data, isPlaceholderData: isPlaceholder, isSuccess, isFetching } = useWalkthrough();
  const isSettled = isSuccess && !isPlaceholder && !isFetching;
  const wanted = useUi(modeOf);
  const ws = data !== undefined && isBefore(data) ? data.readWith : wanted;
  return useMemo(() => {
    const payload = data && asHeld(data, held);
    return { walk: walkOf(payload), id: idOf(payload), ws, isPlaceholder, isSettled };
  }, [data, held, ws, isPlaceholder, isSettled]);
};

const NONE_SHOWN: ShownWalk = {
  walk: null,
  id: undefined,
  ws: "shown",
  isPlaceholder: false,
  isSettled: false,
};

/**
 * The walkthrough of the scope on screen; provided once by the app (`WalkProvider`). Many parts of
 * the page ask for it, also where there is none, and each would observe the queries under it.
 */
export const ShownWalkContext = createContext(NONE_SHOWN);
export const useShownWalk = (): ShownWalk => useContext(ShownWalkContext);

/** The walkthrough its reader is in, once the server answers that there is none by that id. */
export const useLostWalkthrough = (): string | null => {
  const held = useHeld();
  const { asked, enabled } = useAskedView(held);
  const { data: isLost = false } = useQuery({
    ...asked,
    select: useCallback(
      ({ walkthrough }: WalkthroughPayload) => held !== null && walkthrough?.id !== held,
      [held],
    ),
    enabled,
  });
  return isLost ? held : null;
};

/**
 * What is known of a walkthrough. That it is not read yet, that it could not be read, and that there
 * is none are three answers: only the last says that there is nothing to go to or to go on from.
 * What was read `before`, of another version or by an earlier read, can still be looked at.
 */
export type WalkRead =
  | { readonly state: "pending"; readonly before: Walkthrough | null }
  | {
      readonly state: "failed";
      readonly before: Walkthrough | null;
      readonly error: Error;
      readonly readAgain: () => void;
    }
  | { readonly state: "none" }
  | {
      readonly state: "there";
      readonly walk: Walkthrough;
      /** Whether it is being read again, as more of it can have come. */
      readonly isReading: boolean;
      readonly readAgain: () => void;
    };

/** Nobody asked. */
const NOT_READ: WalkRead = { state: "pending", before: null };

type Answer = Pick<
  UseQueryResult<WalkthroughPayload>,
  "data" | "error" | "isPlaceholderData" | "isFetching" | "refetch"
>;

/** What `answer` says of the walkthrough `id`; null for the one that the server picks. */
const readIn = (
  { data, error, isPlaceholderData, isFetching, refetch }: Answer,
  id: string | null,
): WalkRead => {
  const walk = walkOf(data && asHeld(data, id));
  const readAgain = (): void => void refetch();
  if (isPlaceholderData || (data === undefined && error === null)) {
    return { state: "pending", before: walk };
  }
  if (error !== null) return { state: "failed", before: walk, error, readAgain };
  if (walk !== null) return { state: "there", walk, isReading: isFetching, readAgain };
  // It is asked for again once there can be one.
  return isFetching ? { state: "pending", before: null } : { state: "none" };
};

/** What is known of the walkthrough whose reader is in it, or of the one the server picks. */
export const useWalkRead = (): WalkRead => readIn(useWalkthrough(), useHeld());

/** The same of the walkthrough `id` over the scope on screen, beside that one. */
export const useWalkBeside = (id: string | null): WalkRead => {
  const { asked, enabled } = useAskedView(id);
  const answer = useQuery({
    ...asked,
    placeholderData: beforeOf(asked),
    enabled: enabled && id !== null,
  });
  return id === null ? NOT_READ : readIn(answer, id);
};

/** What there is to walk through: nothing when its lines are of other versions than the view. */
export const walkOf = (payload: WalkthroughPayload | undefined): Walkthrough | null => {
  const walk = payload?.walkthrough ?? null;
  const isOfView =
    walk?.revs.left === payload?.revs.left && walk?.revs.right === payload?.revs.right;
  return isOfView ? walk : null;
};

/** The query of `scope` as it is on screen now, with the walkthrough `of`. */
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
  const held = heldIn(scope);
  const asked = askedNow(scope, held);
  const payload = asked === null ? undefined : queryClient.getQueryData(asked.queryKey);
  return payload && asHeld(payload, held);
};

/** The query that read the walkthrough `id` of what is on screen: by its name, or as the server's pick. */
const readOf = (id: string): ReturnType<typeof walkthroughQuery> | null => {
  const { scope } = useUi.getState();
  return (
    [askedNow(scope, id), askedNow(scope, null)].find(
      (asked) => asked !== null && walkOf(queryClient.getQueryData(asked.queryKey))?.id === id,
    ) ?? null
  );
};

/** The walkthrough `id` of what is on screen, whichever its reader is in; as far as read. */
export const walkthroughById = (id: string): Walkthrough | null => {
  const asked = readOf(id);
  return asked === null ? null : walkOf(queryClient.getQueryData(asked.queryKey));
};

/** Has what was read of the walkthrough `id` be there under its own name, for who comes to be in it. */
export const keepReadOf = (id: string): void => {
  const read = readOf(id);
  const own = askedNow(useUi.getState().scope, id);
  if (read === null || own === null) return;
  const { queryKey } = own;
  if (hashKey(queryKey) === hashKey(read.queryKey)) return;
  queryClient.setQueryData(queryKey, queryClient.getQueryData(read.queryKey));
  // More may have come since, which is only read for the other name.
  const state = queryClient.getQueryState(read.queryKey);
  if (state?.isInvalidated === true || state?.fetchStatus !== "idle") {
    void queryClient.invalidateQueries({ queryKey, exact: true });
  }
};

/** `walkOf` for what is on screen, or over `scope`, with no placeholder: what was read by now. */
export const walkthroughNow = (scope?: string): Walkthrough | null => walkOf(payloadNow(scope));

const idOf = (payload: WalkthroughPayload | undefined): string | null | undefined =>
  payload === undefined ? undefined : (payload.walkthrough?.id ?? null);

/** `ShownWalk.id` as read by now, for what is on screen, or over `scope`. */
export const idNow = (scope?: string): string | null | undefined => idOf(payloadNow(scope));
