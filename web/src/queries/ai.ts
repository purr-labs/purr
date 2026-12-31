// AI conversations as this page sees them. The server owns each one (`src/ai/conversations.ts`):
// starting and replying are writes that answer at once, and reading a turn as it comes is a query
// that goes on from the last record it has, however often it is asked again.
import { createContext, useContext, useMemo } from "react";
import {
  experimental_streamedQuery,
  keepPreviousData,
  useMutation,
  useMutationState,
  useQueries,
  useQuery,
  useQueryClient,
  type DefaultError,
  type MutationOptions,
  type QueryClient,
  type QueryFilters,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  prApiPath,
  type AiAskedPlace,
  type AiChosenPayload,
  type AiConversation,
  type AiConversationsPayload,
  type AiUnreadConversation,
  type AiConversationSummary,
  type AiDeletedPayload,
  type AiFollowed,
  type AiKeyBody,
  type AiOutcome,
  type AiOptionsBody,
  type AiOptionsPayload,
  type AiPlacesBody,
  type AiPlacesPayload,
  type AiProviderId,
  type AiReplyBody,
  type AiSeenBody,
  type AiSettingsBody,
  type AiSettingsPayload,
  type AiStartBody,
  type AiStarted,
  type AiTestBody,
  type AiTestResult,
  type AiTurn,
  type AiTurnRecord,
  type AiVendor,
  type AiView,
  type PrLocated,
  type SessionPayload,
} from "@purr/api-types";

import {
  api,
  apiNdjson,
  ApiError,
  captureWriteBinding,
  isSnapshotChangedError,
  post,
  send,
  StreamEndedError,
  type WriteBinding,
} from "../api.ts";
import {
  EMPTY_TRANSCRIPT,
  transcriptOf,
  withRecord,
  type AiActivity,
  type AiTranscript,
} from "../lib/aiTranscript.ts";
import { viewStateOf } from "../lib/aiPlaces.ts";
import { sentAs } from "../lib/askDrafts.ts";
import { pageSecret } from "../lib/pageSecret.ts";
import { HEAD_SCOPE, sameScope, viewResolutionOf } from "../lib/scope.ts";
import { queryClient } from "../queryClient.ts";
import { defineQuery, type QueryDef, type StreamDef } from "./define.ts";
import {
  aiConversationKey,
  aiConversationsKey,
  aiOptionsKey,
  aiOptionsOfKey,
  aiPlacesKey,
  aiProviderKey,
  aiReplyKey,
  aiSettingsKey,
  aiSettingsWriteKey,
  aiStartKey,
  aiTurnKey,
  aiTurnsOfKey,
  isAiReadKey,
  isAiViewKeyOf,
  isAiWalkthroughKeyOf,
  isArea,
  keyPr,
  prKey,
} from "./keys.ts";
import { useSession } from "./session.ts";
import { snapshotApi } from "./snapshot.ts";

/* ---------------------------------------------------------------- settings */

const aiProviderQuery = (): QueryDef<
  AiChosenPayload,
  DefaultError,
  ReturnType<typeof aiProviderKey>
> =>
  defineQuery({
    class: "live",
    account: "local",
    queryKey: aiProviderKey(),
    queryFn: ({ signal }) => api<AiChosenPayload>("/api/ai/provider", { signal }),
  });

/** Who answers AI questions. Not asked by a page that may not ask (`pageSecret`). */
export const useAiProvider = (): UseQueryResult<AiChosenPayload> =>
  useQuery({ ...aiProviderQuery(), enabled: pageSecret() !== null });

/** Whether the user set AI up; provided once by the app, so that a hunk's head can ask. */
export const AiReadyContext = createContext(false);
export const useAiReady = (): boolean => useContext(AiReadyContext);

/** `useAiReady` for a key press: false until it is known. */
export const isAiReady = (): boolean =>
  (queryClient.getQueryData(aiProviderQuery().queryKey)?.provider ?? null) !== null;

const aiSettingsQuery = (): QueryDef<
  AiSettingsPayload,
  DefaultError,
  ReturnType<typeof aiSettingsKey>
> =>
  defineQuery({
    class: "on-demand",
    account: "local",
    queryKey: aiSettingsKey(),
    queryFn: ({ signal }) => api<AiSettingsPayload>("/api/ai/settings", { signal }),
  });

export const useAiSettings = (): UseQueryResult<AiSettingsPayload> => useQuery(aiSettingsQuery());

type AiOptionsAsked = Omit<AiOptionsBody, "again">;

/**
 * What there is to choose for a provider, started by `command`: its models, and the efforts of
 * `model`. An agent is started to find out, so only once the reader looks at it.
 */
export const aiOptionsQuery = ({
  provider,
  command,
  model,
}: AiOptionsAsked): QueryDef<AiOptionsPayload, DefaultError, ReturnType<typeof aiOptionsKey>> =>
  defineQuery({
    class: "on-demand",
    account: "local",
    queryKey: aiOptionsKey(provider, command, model),
    queryFn: async ({ client, signal }) => {
      try {
        const asked: AiOptionsBody = { provider, command, model };
        return await api<AiOptionsPayload>("/api/ai/options", {
          method: "POST",
          body: JSON.stringify(asked),
          signal,
        });
      } catch (error) {
        // The command shown may not be the one that is set.
        void client.invalidateQueries({ queryKey: aiSettingsKey(), exact: true });
        throw error;
      }
    },
  });

export const useAiOptions = (asked: AiOptionsAsked): UseQueryResult<AiOptionsPayload> =>
  // The models stay while the efforts of another one are read.
  useQuery({ ...aiOptionsQuery(asked), placeholderData: keepPreviousData });

/**
 * Has the agent say again what there is to choose, as after an update of it. What it answers is
 * about what was asked, whatever is chosen by then; nothing it said before is trusted any more.
 */
export const useLookAgain = (
  provider: AiProviderId,
  command: string | null,
): UseMutationResult<AiOptionsPayload, Error, AiOptionsAsked> => {
  const client = useQueryClient();
  return useMutation({
    // Of this machine's settings: an account change ends none, nor those that wait for one.
    mutationKey: aiSettingsWriteKey(),
    networkMode: "always",
    // One after the other, also when the row was closed meanwhile: the last answer is the newest.
    scope: { id: JSON.stringify(aiOptionsOfKey(provider, command)) },
    mutationFn: (asked) =>
      post<AiOptionsPayload>("/api/ai/options", { ...asked, again: true } satisfies AiOptionsBody),
    onSuccess: (options, asked) => {
      // One that is shown was asked for since, and so is as new.
      const told = aiOptionsOfKey(asked.provider, asked.command);
      client.removeQueries({ queryKey: told, type: "inactive" });
      client.setQueryData(aiOptionsQuery(asked).queryKey, options);
    },
    onError: () => void client.invalidateQueries({ queryKey: aiSettingsKey(), exact: true }),
  });
};

export type AiSettingsChange =
  | { kind: "settings"; body: AiSettingsBody }
  | { kind: "key"; provider: AiVendor; take: () => string }
  | { kind: "remove-key"; provider: AiVendor };

/**
 * The way to hand over a key: what is typed now, for the request to take once. TanStack Query
 * keeps a mutation's variables after it is over; the key is not in them by then.
 */
export const takenOnce = (typed: string): (() => string) => {
  let held = typed;
  return () => {
    const taken = held;
    held = "";
    return taken;
  };
};

/** Changes the settings; every change answers all of them as they are now. */
export const useChangeAiSettings = (): UseMutationResult<
  AiSettingsPayload,
  Error,
  AiSettingsChange
> => {
  const client = useQueryClient();
  return useMutation({
    mutationKey: aiSettingsWriteKey(),
    networkMode: "always",
    // One after the other: the last answer is then what is saved.
    scope: { id: "ai-settings" },
    mutationFn: (change) => {
      if (change.kind === "settings") {
        return send<AiSettingsPayload>("PUT", "/api/ai/settings", change.body);
      }
      if (change.kind === "key") {
        const body: AiKeyBody = { provider: change.provider, key: change.take() };
        return send<AiSettingsPayload>("PUT", "/api/ai/key", body);
      }
      return send<AiSettingsPayload>("DELETE", "/api/ai/key", { provider: change.provider });
    },
    onSuccess: async (settings) => {
      await client.cancelQueries({ queryKey: aiSettingsKey(), exact: true });
      client.setQueryData(aiSettingsQuery().queryKey, settings);
      // Who answers, and the conversations a removed key ended. Not waited for: the form would be
      // held up for as long. An answer being followed hears by itself how it ends.
      void client.invalidateQueries({
        predicate: ({ queryKey, meta }) =>
          isArea(queryKey, "ai") &&
          queryKey[2] !== "settings" &&
          queryKey[2] !== "options" &&
          meta?.stream !== true,
      });
    },
    // What is shown may not be what is set.
    onError: () => void client.invalidateQueries({ queryKey: aiSettingsKey(), exact: true }),
  });
};

/** Asks a provider, as it is saved, one short question. */
export const useTestAiProvider = (): UseMutationResult<AiTestResult, Error, AiTestBody> => {
  const client = useQueryClient();
  return useMutation({
    networkMode: "always",
    mutationFn: (body) => post<AiTestResult>("/api/ai/test", body),
    onSuccess: ({ ok }) => {
      if (!ok) void client.invalidateQueries({ queryKey: aiSettingsKey(), exact: true });
    },
  });
};

/* ----------------------------------------------------------- conversations */

/** A PR in one binding of it: what its conversations belong to. */
export interface AiOwner {
  ref: PrLocated;
  incarnation: string | null;
}

const conversationsPath = (ref: PrLocated): string => `${prApiPath(ref)}/ai/conversations`;

const aiConversationsQuery = (
  owner: AiOwner,
): QueryDef<AiConversationsPayload, DefaultError, ReturnType<typeof aiConversationsKey>> =>
  defineQuery({
    class: "live",
    account: "viewer",
    queryKey: aiConversationsKey(owner.ref, owner.incarnation),
    queryFn: async ({ signal }) => {
      const cache = queryClient.getMutationCache();
      const mutationKey = aiStartKey(owner.ref, owner.incarnation);
      const begun = cache.findAll({ mutationKey, exact: true, status: "success" });
      const read = await api<AiConversationsPayload>(conversationsPath(owner.ref), { signal });
      // What began before this was asked is in the answer, or gone (`isListed`).
      for (const one of begun) cache.remove(one);
      return read;
    },
  });

// oxlint-disable-next-line purr/query-definitions -- the observer of no PR: never fetches
const NO_CONVERSATIONS = {
  queryKey: aiConversationsKey("none", null),
  subscribed: false,
  queryFn: (): Promise<AiConversationsPayload> => Promise.reject(new Error("no PR")),
};

/** Whether there can be a conversation: AI is set up, or something is saved from when it was. */
export const useCanBeAsked = (): boolean => {
  const chosen = useAiProvider().data;
  return (
    pageSecret() !== null && chosen !== undefined && (chosen.provider !== null || chosen.hasSaved)
  );
};

/**
 * The conversations of `feature` in `ref`, the last used last, once its binding is known. Not
 * asked for while there can be none: AI is not set up, and nothing is saved from when it was.
 */
export const useAiConversations = (
  feature: string,
  ref: PrLocated | null,
  incarnation: string | null | undefined,
): UseQueryResult<AiConversationsPayload> => {
  const canBeAny = useCanBeAsked();
  return useQuery({
    ...(ref ? aiConversationsQuery({ ref, incarnation: incarnation ?? null }) : NO_CONVERSATIONS),
    enabled: ref !== null && incarnation !== undefined && canBeAny,
    select: ({ conversations, unread }) => ({
      conversations: conversations.filter((one) => one.feature === feature),
      unread: unread.filter((one) => one.feature === feature),
    }),
  });
};

/**
 * Whether there is anything to do with `feature` in `ref`: ask, or read what was asked before.
 * Null while that is not known.
 */
export const useAiOffered = (
  feature: string,
  ref: PrLocated | null,
  incarnation: string | null | undefined,
): boolean | null => {
  const isReady = useAiReady();
  const chosen = useAiProvider().data;
  const saved = useAiConversations(feature, ref, incarnation).data?.conversations;
  if (isReady) return true;
  if (pageSecret() === null) return false;
  if (chosen === undefined) return null;
  if (chosen.provider !== null) return true;
  if (!chosen.hasSaved) return false;
  return saved === undefined ? null : saved.length > 0;
};

const aiConversationQuery = (
  owner: AiOwner,
  id: string,
): QueryDef<AiConversation, DefaultError, ReturnType<typeof aiConversationKey>> =>
  defineQuery({
    class: "live",
    account: "viewer",
    queryKey: aiConversationKey(owner.ref, owner.incarnation, id),
    queryFn: ({ signal }) =>
      api<AiConversation>(`${conversationsPath(owner.ref)}/${id}`, { signal }),
  });

// oxlint-disable-next-line purr/query-definitions -- the observer of no conversation: never fetches
const NO_CONVERSATION = {
  queryKey: aiConversationKey({ locator: "none" }, null, "none"),
  subscribed: false,
  queryFn: (): Promise<AiConversation> => Promise.reject(new Error("no conversation")),
};

export const useAiConversation = (
  owner: AiOwner | null,
  id: string | null,
): UseQueryResult<AiConversation> =>
  useQuery({
    ...(owner === null || id === null ? NO_CONVERSATION : aiConversationQuery(owner, id)),
    enabled: owner !== null && id !== null,
  });

/** Reads the walkthroughs of `ref` again. A first read under way would go on, with what was before. */
export const rereadWalkthroughs = async (client: QueryClient, ref: PrLocated): Promise<void> => {
  const walkthroughs: QueryFilters = {
    predicate: ({ queryKey }) => isAiWalkthroughKeyOf(ref, queryKey),
  };
  if (client.getQueryCache().findAll(walkthroughs).length === 0) return;
  await client.cancelQueries(walkthroughs);
  await client.invalidateQueries(walkthroughs);
};

/** Reads a conversation again, which there are, and the walkthrough, which its end completes. */
const refreshConversation = async (
  client: QueryClient,
  { ref, incarnation }: AiOwner,
  id: string,
): Promise<void> => {
  await Promise.all([
    client.invalidateQueries({ queryKey: aiConversationsKey(ref, incarnation), exact: true }),
    client.invalidateQueries({ queryKey: aiConversationKey(ref, incarnation, id), exact: true }),
    rereadWalkthroughs(client, ref),
  ]);
};

/**
 * Reads again what is shown of the conversations of the change `locator`, or of any: a turn
 * started or ended in one, maybe in another window. One whose turn is followed here is read once
 * that ends (`recordsAfter`).
 */
export const rereadAiConversations = async (locator?: string): Promise<void> => {
  const shown: QueryFilters = {
    predicate: ({ queryKey }) => {
      if (!isAiReadKey(queryKey)) return false;
      if (locator !== undefined && keyPr(queryKey) !== locator) return false;
      const turns = aiTurnsOfKey(queryKey);
      return turns === null || queryClient.isFetching({ queryKey: turns }) === 0;
    },
  };
  // A first read under way would go on, with what was true before.
  await queryClient.cancelQueries(shown);
  await queryClient.invalidateQueries(shown);
};

/**
 * Looks again for the places and walkthroughs of `ref` in what its ranges show: one of them became
 * another view.
 */
export const rereadAiPlaces = (ref: PrLocated): Promise<void> =>
  queryClient.invalidateQueries({ predicate: ({ queryKey }) => isAiViewKeyOf(ref, queryKey) });

/**
 * A turn's records after `after`, reading the walkthrough again with each result, and the
 * conversation once it ends or is gone.
 */
async function* recordsAfter(
  client: QueryClient,
  owner: AiOwner,
  { conversation, turn }: AiStarted,
  after: number,
  signal: AbortSignal,
): AsyncGenerator<AiTurnRecord> {
  const path = `${conversationsPath(owner.ref)}/${conversation}/turns/${turn}/stream?after=${String(after)}`;
  try {
    for await (const record of apiNdjson<AiTurnRecord>(path, signal)) {
      yield record;
      if (record.kind === "result") void rereadWalkthroughs(client, owner.ref);
      if (record.kind === "end") void refreshConversation(client, owner, conversation);
    }
  } catch (error) {
    if (error instanceof ApiError) void refreshConversation(client, owner, conversation);
    throw error;
  }
}

/** Whether purr has no such conversation: it was deleted, or, asked about a turn, none runs. */
export const isConversationGone = (error: Error | null): boolean =>
  error instanceof ApiError && error.code === "ai-conversation-gone";

/** Whether purr itself said no, and so did nothing; any other failure can have come after it did. */
export const isRefused = (error: Error): boolean =>
  error instanceof ApiError && (error.status < 500 || error.code !== undefined);

/** Whether purr stopped reading the commits of the change, which only a refresh begins again. */
export const isCommitsUnread = (error: Error | null): boolean =>
  error instanceof ApiError && error.code === "ai-commits-unread";

/** What to tell the reader of a request that failed: purr's own words, if it answered at all. */
export const aiErrorText = (error: Error): string => {
  if (isViewChanged(error))
    return "The pull request was refreshed meanwhile, so nothing was asked.";
  return error instanceof ApiError || error instanceof NotAskedError
    ? error.message
    : "The connection to purr was lost.";
};

/** How often a turn whose stream was cut is followed again before the reader is asked. */
const FOLLOW_AGAIN = 5;

export const aiTurnQuery = (owner: AiOwner, started: AiStarted): StreamDef<AiTranscript> => {
  const key = aiTurnKey(owner.ref, owner.incarnation, started.conversation, started.turn);
  return defineQuery({
    class: "snapshot",
    account: "viewer",
    stream: true,
    queryKey: key,
    // What was read of a turn when it was left is kept, and is not all of it yet.
    refetchOnMount: ({ state }) => (state.data?.outcome === null ? "always" : false),
    retry: (count, error) => error instanceof StreamEndedError && count < FOLLOW_AGAIN,
    queryFn: experimental_streamedQuery<AiTurnRecord, AiTranscript>({
      streamFn: ({ client, signal }) => {
        const { seq } = client.getQueryData<AiTranscript>(key) ?? EMPTY_TRANSCRIPT;
        return recordsAfter(client, owner, started, seq, signal);
      },
      reducer: withRecord,
      initialValue: EMPTY_TRANSCRIPT,
      // What is there stays: following again only adds to it.
      refetchMode: "append",
    }),
  });
};

export interface FollowedTurn {
  transcript: AiTranscript;
  /** Why it is not followed any more, before its end. */
  error: Error | null;
  followAgain: () => void;
}

/** A turn of the conversation as read, going on by itself until it ends. */
export const useAiTurn = (owner: AiOwner, conversation: string, turn: AiTurn): FollowedTurn => {
  const read = useMemo(() => transcriptOf(turn.records), [turn.records]);
  const { data, error, refetch } = useQuery({
    ...aiTurnQuery(owner, { conversation, turn: turn.id }),
    enabled: turn.state !== "ended",
  });
  const transcript = data !== undefined && data.seq > read.seq ? data : read;
  return {
    transcript,
    // A turn that is not there to follow any more is read with its conversation (`recordsAfter`).
    error: transcript.outcome === null && !isConversationGone(error) ? error : null,
    followAgain: () => void refetch(),
  };
};

/** What a page that shows only how far a turn is follows of it. */
export interface TurnState {
  /** What the model looks at now; null while it writes. */
  doing: AiActivity | null;
  outcome: AiOutcome | null;
}

const turnStateOf = ({ entries, outcome }: AiTranscript): TurnState => {
  const last = entries.at(-1);
  return { doing: last?.kind === "activity" ? last : null, outcome };
};

// oxlint-disable-next-line purr/query-definitions -- the observer of no turn: never fetches
const NO_TURN = {
  queryKey: aiTurnKey({ locator: "none" }, null, "none", "none"),
  subscribed: false,
  queryFn: (): Promise<AiTranscript> => Promise.reject(new Error("no turn")),
};

/** Follows a turn from the list of conversations alone, without all that is said in it. */
export const useTurnState = (
  owner: AiOwner | null,
  started: AiStarted | null,
): TurnState & Pick<FollowedTurn, "error" | "followAgain"> => {
  const { data, error, refetch } = useQuery({
    ...(owner === null || started === null ? NO_TURN : aiTurnQuery(owner, started)),
    enabled: owner !== null && started !== null,
    select: turnStateOf,
  });
  const { doing = null, outcome = null } = data ?? {};
  return {
    doing,
    outcome,
    error: outcome === null && !isConversationGone(error) ? error : null,
    followAgain: () => void refetch(),
  };
};

/**
 * Whether the turn still runs: following it can have shown its end already when reading the
 * conversation again is still to come, or failed.
 */
export const useAiTurnRuns = (owner: AiOwner, conversation: string, turn: AiTurn): boolean => {
  const { data: ended = false } = useQuery({
    ...aiTurnQuery(owner, { conversation, turn: turn.id }),
    enabled: false,
    select: ({ outcome }) => outcome !== null,
  });
  return turn.state !== "ended" && !ended;
};

/** Lines of any version of the change, looked for in the one shown, `resolution`. */
export const aiPlacesQuery = (
  { ref, incarnation }: AiOwner,
  snapshotId: string,
  resolution: string,
  asked: AiPlacesBody,
): QueryDef<AiPlacesPayload, DefaultError, ReturnType<typeof aiPlacesKey>> =>
  defineQuery({
    class: "snapshot",
    account: "viewer",
    route: "POST ai/places",
    snapshotId,
    // What a range shows can move under one snapshot (`rereadAiPlaces`), also while nobody looks.
    refetchOnMount: true,
    queryKey: aiPlacesKey(ref, incarnation, snapshotId, resolution, asked),
    queryFn: ({ signal }) =>
      snapshotApi<AiPlacesPayload>(ref, `${prApiPath(ref)}/ai/places`, snapshotId, {
        method: "POST",
        body: JSON.stringify(asked),
        signal,
      }),
  });

/**
 * The view `scope` shows, as the server tells it: what this page knows of a range that it has not
 * loaded. That of the whole change, once the commits of `scope` left it.
 */
const aiViewQuery = (
  owner: AiOwner,
  snapshotId: string,
  scope: string | null,
): ReturnType<typeof aiPlacesQuery> =>
  aiPlacesQuery(owner, snapshotId, "", {
    places: [],
    how: "nearest",
    orWhole: true,
    ...(scope === null ? {} : { scope }),
  });

export type AiViewState = ReturnType<typeof viewStateOf>;

const stateIn = (view: AiView, now: AiPlacesPayload | undefined): AiViewState => {
  if (now === undefined) return "unknown";
  return now.view.resolution === view.resolution ? "same" : "older";
};

export interface AiViewRead {
  state: AiViewState;
  /** Why it is unknown, once the server could not tell. */
  error: Error | null;
  lookAgain: () => void;
}

/** `viewStateOf`, asking the server about a range this page has not loaded. */
export const useAiViewState = (owner: AiOwner, view: AiView | null): AiViewRead => {
  const session = useSession().data;
  const snapshotId = session?.snapshotId;
  const state = session === undefined || view === null ? "unknown" : viewStateOf(session, view);
  const isAsked = state === "unknown" && view !== null && snapshotId !== undefined;
  const { data, error, refetch } = useQuery({
    ...aiViewQuery(owner, snapshotId ?? "", view?.scope ?? null),
    enabled: isAsked,
  });
  return {
    // What was read before says nothing once it could not be read again.
    state: isAsked ? stateIn(view, error === null ? data : undefined) : state,
    error: isAsked ? error : null,
    lookAgain: () => void refetch(),
  };
};

/** The same for a click, from what was read by now. */
export const aiViewStateNow = (
  owner: AiOwner,
  session: SessionPayload,
  view: AiView,
): AiViewState => {
  const state = viewStateOf(session, view);
  if (state !== "unknown" || session.snapshotId === undefined) return state;
  const { queryKey } = aiViewQuery(owner, session.snapshotId, view.scope);
  const read = queryClient.getQueryState(queryKey);
  const isCurrent = read?.status === "success" && !read.isInvalidated;
  return stateIn(view, isCurrent ? read.data : undefined);
};

/** The view `scope` shows now, for a question about it. */
export const aiViewShown = async (
  owner: AiOwner,
  session: SessionPayload | undefined,
  scope: string,
): Promise<AiView> => {
  const snapshotId = session?.snapshotId;
  if (session === undefined || snapshotId === undefined) {
    throw new NotAskedError("This pull request is still loading. Try again in a moment.");
  }
  const resolution = viewResolutionOf(session, scope);
  if (resolution !== "") return { snapshotId, resolution, scope };
  try {
    // Read anew: a range's view can become another one while the snapshot is the same.
    const query = { ...aiViewQuery(owner, snapshotId, scope), staleTime: 0 };
    return (await queryClient.fetchQuery(query)).view;
  } catch (error) {
    throw error instanceof Error ? new NotAskedError(aiErrorText(error)) : error;
  }
};

/** Where a place of a question is now, as far as that is known. */
export interface FoundPlace {
  followed: AiFollowed | undefined;
  /** What it is found in: the scope it was looked for in, or the whole change without that one. */
  scope: string;
  /** Why it is not known. */
  error: Error | null;
  lookAgain: () => void;
}

/**
 * Where each of `places` is in what `scope` shows now. Each is asked about by itself, so that one
 * more leaves the others as they are.
 */
export const useFollowedPlaces = (
  owner: AiOwner,
  places: readonly AiAskedPlace[],
  { scope, isShown }: { scope: string; isShown: boolean },
): readonly FoundPlace[] => {
  const session = useSession().data;
  const snapshotId = session?.snapshotId;
  return useQueries({
    queries: places.map((place) => ({
      ...aiPlacesQuery(
        owner,
        snapshotId ?? "",
        session === undefined ? "" : viewResolutionOf(session, scope),
        {
          places: [place],
          how: "exact",
          orWhole: true,
          ...(scope === HEAD_SCOPE ? {} : { scope }),
        },
      ),
      enabled: isShown && snapshotId !== undefined,
    })),
    combine: (found) =>
      found.map(({ data, error, refetch }) => ({
        followed: error === null ? data?.places[0] : undefined,
        scope: data?.view.scope ?? HEAD_SCOPE,
        error,
        lookAgain: () => void refetch(),
      })),
  });
};

/**
 * Where the code `places` were asked about is now, an edited part of it standing for what took its
 * place, in what `scope` shows or, once its commits left the change, in all of it.
 */
export const usePlacesNow = (
  { ref, incarnation }: AiOwner,
  places: AiAskedPlace[],
  scope: string | null,
): UseQueryResult<AiPlacesPayload> => {
  const session = useSession().data;
  const snapshotId = session?.snapshotId;
  return useQuery({
    ...aiPlacesQuery(
      { ref, incarnation },
      snapshotId ?? "",
      session === undefined ? "" : viewResolutionOf(session, scope ?? HEAD_SCOPE),
      { places, how: "nearest", orWhole: true, ...(scope === null ? {} : { scope }) },
    ),
    enabled: snapshotId !== undefined,
  });
};

/* ------------------------------------------------------------------ writes */

/** The conversations of `owner` as read by now, the last used last. */
export const aiConversationsNow = (owner: AiOwner): readonly AiConversationSummary[] =>
  queryClient.getQueryData(aiConversationsQuery(owner).queryKey)?.conversations ?? [];

/** What was not even sent, and why, in words for the reader. */
export class NotAskedError extends Error {}

export interface AiStart {
  owner: AiOwner;
  binding: WriteBinding;
  snapshotId: string;
  body: AiStartBody;
  /** What it was asked with, which is what shows how it goes. */
  from: "explain" | "question" | "comment" | "again" | "walkthrough";
  /** What was in the box it was asked from (`askedBy`). */
  draft?: string;
}

export interface AiReply {
  owner: AiOwner;
  binding: WriteBinding;
  conversation: string;
  body: AiReplyBody;
  /** As `AiStart.draft`; an answer that goes on was asked in no box. */
  draft?: string;
}

/** A start or a reply under way, or that failed: one that got its answer is kept until it is listed. */
interface Asked {
  body: { start: string };
}

/** Whether it was refused for good: the same start id would be, however often it is sent. */
export const isSpent = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.code === "ai-conversation-gone" || error.code === "ai-start-reused");

/**
 * Sends `asked`. One that fails is kept, for whoever shows how it goes to say so, and so is one that
 * began and is not `isListed`: nothing else knows of it.
 */
const sendAsked = async <A extends Asked>(
  options: MutationOptions<AiStarted, Error, A> & { mutationKey: readonly unknown[] },
  asked: A,
  isListed: () => boolean = () => true,
): Promise<AiStarted> => {
  const cache = queryClient.getMutationCache();
  const question = sentAs(null, asked.body);
  const { mutationKey } = options;
  // Of the same question only the last try counts.
  for (const one of cache.findAll({ mutationKey, exact: true, status: "error" })) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this key belongs to `options`
    const variables = one.state.variables as A | undefined;
    if (variables && sentAs(null, variables.body) === question) cache.remove(one);
  }
  const mutation = cache.build(queryClient, {
    ...options,
    networkMode: "always",
    gcTime: Number.POSITIVE_INFINITY,
  });
  const started = await mutation.execute(asked);
  if (isListed()) cache.remove(mutation);
  return started;
};

const startMutation = ({
  ref,
  incarnation,
}: AiOwner): MutationOptions<AiStarted, Error, AiStart> & { mutationKey: readonly unknown[] } => ({
  mutationKey: aiStartKey(ref, incarnation),
  mutationFn: ({ owner, snapshotId, body, binding }) =>
    post<AiStarted>(
      `${conversationsPath(owner.ref)}?snapshot=${encodeURIComponent(snapshotId)}`,
      body,
      binding,
    ),
  onSuccess: async ({ conversation }, { from }) => {
    const list = { queryKey: aiConversationsKey(ref, incarnation), exact: true };
    // One being read may be from before this start.
    await queryClient.cancelQueries(list);
    // A conversation it joined is the last used by now, whether or not the list can be read.
    queryClient.setQueryData<AiConversationsPayload>(list.queryKey, (read) => {
      const joined = read?.conversations.find(({ id }) => id === conversation);
      if (read === undefined || joined === undefined) return undefined;
      const others = read.conversations.filter((one) => one !== joined);
      return { ...read, conversations: [...others, joined] };
    });
    const read = queryClient.invalidateQueries(list);
    // Nothing but these shows that one: until they are read, it is still being asked for.
    if (from === "walkthrough") await Promise.all([read, rereadWalkthroughs(queryClient, ref)]);
  },
});

/** Starts a conversation; the answer says which. How it goes is `useLastAsked`. */
export const startAiConversation = (start: AiStart): Promise<AiStarted> =>
  sendAsked(startMutation(start.owner), start, () => {
    if (start.from !== "walkthrough") return true;
    const { ref, incarnation } = start.owner;
    const list = queryClient.getQueryState(aiConversationsKey(ref, incarnation));
    return list?.status === "success" && !list.isInvalidated;
  });

/** Asks a question in a conversation; done once its turn is there to follow. */
export const replyToAi = (reply: AiReply): Promise<AiStarted> => {
  const { owner, conversation } = reply;
  return sendAsked<AiReply>(
    {
      mutationKey: aiReplyKey(owner.ref, owner.incarnation, conversation),
      mutationFn: ({ body, binding }) =>
        post<AiStarted>(`${conversationsPath(owner.ref)}/${conversation}/turns`, body, binding),
      onSettled: () => refreshConversation(queryClient, owner, conversation),
    },
    reply,
  );
};

/** Whether it was refused while something else is being written. */
export const isTurnRunning = (error: Error | null): boolean =>
  error instanceof ApiError && error.code === "ai-turn-running";

/** Whether a start was refused because the page showed another view than the one served by now. */
export const isViewChanged = (error: Error | null): boolean =>
  isSnapshotChangedError(error) || (error instanceof ApiError && error.code === "ai-view-changed");

/** Forgets what failed of what `mutationKey` names, as far as `isOne` is true of it. */
const dismissAsked = (
  mutationKey: readonly unknown[],
  isOne: (asked: AiStart | AiReply) => boolean,
): void => {
  const cache = queryClient.getMutationCache();
  for (const mutation of cache.findAll({ mutationKey, exact: true, status: "error" })) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the caller's key says what it is of
    const asked = mutation.state.variables as AiStart | AiReply | undefined;
    if (asked !== undefined && isOne(asked)) cache.remove(mutation);
  }
};

/** Forgets the starts from `from`, of those that `isOne` is true of, that failed. */
export const dismissAiStart = (
  owner: AiOwner,
  from: AiStart["from"],
  isOne: (start: AiStart) => boolean = () => true,
): void =>
  dismissAsked(
    aiStartKey(owner.ref, owner.incarnation),
    (asked) => "from" in asked && asked.from === from && isOne(asked),
  );

const isGoOn = ({ body }: AiStart | AiReply): boolean => "goOn" in body;

/** Forgets that `conversation` could not go on. */
export const dismissAiGoOn = ({ ref, incarnation }: AiOwner, conversation: string): void =>
  dismissAsked(aiReplyKey(ref, incarnation, conversation), isGoOn);

export interface AskedState<A> {
  asked: A;
  /** Why it was not answered; null while it is under way. */
  error: Error | null;
  /** What it began, while no list has that. */
  started: AiStarted | null;
}

const useLastAsked = <A extends Asked>(
  mutationKey: readonly unknown[],
  isOne: (asked: A) => boolean,
): AskedState<A> | null =>
  useMutationState({
    filters: { mutationKey, exact: true },
    select: ({ state }) => ({
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the caller's key says what it is of
      asked: state.variables as A | undefined,
      error: state.error,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
      started: (state.data as AiStarted | undefined) ?? null,
    }),
  }).findLast((one): one is AskedState<A> => one.asked !== undefined && isOne(one.asked)) ?? null;

/** The last start from `from`, of those that `isOne` is true of, that is under way or failed. */
export const useLastAiStart = (
  owner: AiOwner,
  from: AiStart["from"],
  isOne: (start: AiStart) => boolean = () => true,
): AskedState<AiStart> | null =>
  useLastAsked<AiStart>(
    aiStartKey(owner.ref, owner.incarnation),
    (start) => start.from === from && isOne(start),
  );

/** The same of having the last turn of `conversation` go on. */
export const useLastAiGoOn = (
  { ref, incarnation }: AiOwner,
  conversation: string,
): AskedState<AiReply> | null =>
  useLastAsked<AiReply>(aiReplyKey(ref, incarnation, conversation), isGoOn);

/** The same of what was asked in the box of `conversation`, or in a new question's without one. */
export const useLastAskedIn = (
  owner: AiOwner,
  conversation: string | null,
): AskedState<AiStart | AiReply> | null =>
  useLastAsked<AiStart | AiReply>(
    conversation === null
      ? aiStartKey(owner.ref, owner.incarnation)
      : aiReplyKey(owner.ref, owner.incarnation, conversation),
    (asked) => asked.draft !== undefined,
  );

/** Asks a turn to stop; its stream says when it has. */
export const useStopAiTurn = (
  owner: AiOwner,
  conversation: string,
): UseMutationResult<unknown, Error, string> =>
  useMutation({
    networkMode: "always",
    mutationFn: (turn) =>
      post(
        `${conversationsPath(owner.ref)}/${conversation}/turns/${turn}/stop`,
        {},
        captureWriteBinding(prKey(owner.ref)),
      ),
  });

/** Says that the reader saw how a turn ended. */
export const useSeenAi = ({
  ref,
  incarnation,
}: AiOwner): UseMutationResult<unknown, Error, AiStarted> => {
  const client = useQueryClient();
  return useMutation({
    networkMode: "always",
    mutationFn: ({ conversation, turn }) =>
      post(
        `${conversationsPath(ref)}/${conversation}/seen`,
        { turn } satisfies AiSeenBody,
        captureWriteBinding(prKey(ref)),
      ),
    onSuccess: () =>
      client.invalidateQueries({ queryKey: aiConversationsKey(ref, incarnation), exact: true }),
  });
};

/** Takes the conversations `isGone` is true of out of the list, at once and then as it is read again. */
const forget = async (
  client: QueryClient,
  { ref, incarnation }: AiOwner,
  isGone: (one: AiUnreadConversation) => boolean,
): Promise<void> => {
  const list = { queryKey: aiConversationsKey(ref, incarnation), exact: true };
  // One being read may be from before.
  await client.cancelQueries(list);
  client.setQueryData<AiConversationsPayload>(
    list.queryKey,
    (read) =>
      read && {
        conversations: read.conversations.filter((one) => !isGone(one)),
        unread: read.unread.filter((one) => !isGone(one)),
      },
  );
  void client.invalidateQueries(list);
};

/** Deletes a conversation of the change, stopping what runs in it. */
export const useDeleteAiConversation = (
  owner: AiOwner,
): UseMutationResult<unknown, Error, string> => {
  const client = useQueryClient();
  return useMutation({
    networkMode: "always",
    mutationFn: (id) =>
      send(
        "DELETE",
        `${conversationsPath(owner.ref)}/${id}`,
        {},
        captureWriteBinding(prKey(owner.ref)),
      ),
    onSuccess: (_, deleted) => forget(client, owner, ({ id }) => id === deleted),
  });
};

/** Deletes all of `feature` that the change has, or only those of `scope`; also what is just begun. */
export const useDeleteAllAi = (
  owner: AiOwner,
  feature: string,
  scope: string | null = null,
): UseMutationResult<unknown, Error, void> => {
  const client = useQueryClient();
  return useMutation({
    networkMode: "always",
    mutationFn: () => {
      const of = new URLSearchParams({ feature, ...(scope === null ? {} : { scope }) });
      return send(
        "DELETE",
        `${conversationsPath(owner.ref)}?${of.toString()}`,
        {},
        captureWriteBinding(prKey(owner.ref)),
      );
    },
    onSuccess: async () => {
      await forget(
        client,
        owner,
        (one) => one.feature === feature && (scope === null || sameScope(one.scope, scope)),
      );
      await rereadWalkthroughs(client, owner.ref);
    },
    // Some of them can be gone.
    onError: () => void rereadAiConversations(prKey(owner.ref)),
  });
};

/** Deletes those of every change; the answer says which could not be. */
export const useDeleteEverySavedQuestion = (): UseMutationResult<AiDeletedPayload, Error, void> =>
  useMutation({
    networkMode: "always",
    mutationFn: () => send<AiDeletedPayload>("DELETE", "/api/ai/conversations"),
    onSettled: () => void rereadAiConversations(),
  });
