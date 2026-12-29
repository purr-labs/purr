// AI conversations as this page sees them. The server owns each one (`src/ai/conversations.ts`):
// starting and replying are writes that answer at once, and reading a turn as it comes is a query
// that goes on from the last record it has, however often it is asked again.
import { createContext, useContext, useMemo } from "react";
import {
  experimental_streamedQuery,
  hashKey,
  keepPreviousData,
  useMutation,
  useMutationState,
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
  type AiChosenPayload,
  type AiConversation,
  type AiConversationsPayload,
  type AiKeyBody,
  type AiOptionsBody,
  type AiOptionsPayload,
  type AiPlacesBody,
  type AiPlacesPayload,
  type AiProviderId,
  type AiSettingsBody,
  type AiSettingsPayload,
  type AiStartBody,
  type AiStarted,
  type AiTestBody,
  type AiTestResult,
  type AiTurn,
  type AiTurnRecord,
  type AiVendor,
  type PrLocated,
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
  type AiTranscript,
} from "../lib/aiTranscript.ts";
import { pageSecret } from "../lib/pageSecret.ts";
import { queryClient } from "../queryClient.ts";
import { defineQuery, type QueryDef, type StreamDef } from "./define.ts";
import {
  aiConversationKey,
  aiConversationsKey,
  aiOptionsKey,
  aiOptionsOfKey,
  aiPlacesKey,
  aiProviderKey,
  aiSettingsKey,
  aiSettingsWriteKey,
  aiStartKey,
  aiTurnKey,
  aiTurnsOfKey,
  isAiReadKey,
  isArea,
  keyPr,
  prKey,
} from "./keys.ts";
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
    queryFn: ({ signal }) => api<AiConversationsPayload>(conversationsPath(owner.ref), { signal }),
  });

/** The change's conversations, the last used last. */
export const useAiConversations = (owner: AiOwner): UseQueryResult<AiConversationsPayload> =>
  useQuery(aiConversationsQuery(owner));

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

export const useAiConversation = (owner: AiOwner, id: string): UseQueryResult<AiConversation> =>
  useQuery(aiConversationQuery(owner, id));

/** Reads a conversation again, and which there are. */
const refreshConversation = async (
  client: QueryClient,
  { ref, incarnation }: AiOwner,
  id: string,
): Promise<void> => {
  await Promise.all([
    client.invalidateQueries({ queryKey: aiConversationsKey(ref, incarnation), exact: true }),
    client.invalidateQueries({ queryKey: aiConversationKey(ref, incarnation, id), exact: true }),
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

/** A turn's records after `after`, reading the conversation again once it ends or is gone. */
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
      if (record.kind === "end") void refreshConversation(client, owner, conversation);
    }
  } catch (error) {
    if (error instanceof ApiError) void refreshConversation(client, owner, conversation);
    throw error;
  }
}

/** Whether purr itself said no, and so did nothing; any other failure can have come after it did. */
export const isRefused = (error: Error): boolean =>
  error instanceof ApiError && (error.status < 500 || error.code !== undefined);

/** What to tell the reader of a request that failed: purr's own words, if it answered at all. */
export const aiErrorText = (error: Error): string =>
  error instanceof ApiError ? error.message : "The connection to purr was lost.";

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
    error: transcript.outcome === null ? error : null,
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

/** Lines of any version of the change, looked for in the one shown. */
export const aiPlacesQuery = (
  { ref, incarnation }: AiOwner,
  snapshotId: string,
  asked: AiPlacesBody,
): QueryDef<AiPlacesPayload, DefaultError, ReturnType<typeof aiPlacesKey>> =>
  defineQuery({
    class: "snapshot",
    account: "viewer",
    route: "POST ai/places",
    snapshotId,
    queryKey: aiPlacesKey(ref, incarnation, snapshotId, asked),
    queryFn: ({ signal }) =>
      snapshotApi<AiPlacesPayload>(ref, `${prApiPath(ref)}/ai/places`, snapshotId, {
        method: "POST",
        body: JSON.stringify(asked),
        signal,
      }),
  });

/* ------------------------------------------------------------------ writes */

export interface AiStart {
  owner: AiOwner;
  binding: WriteBinding;
  snapshotId: string;
  body: AiStartBody;
}

const startMutation = ({
  ref,
  incarnation,
}: AiOwner): MutationOptions<AiStarted, Error, AiStart> => ({
  mutationKey: aiStartKey(ref, incarnation),
  networkMode: "always",
  // One after the other: the last one asked for is then the last one listed.
  scope: { id: JSON.stringify(aiStartKey(ref, incarnation)) },
  mutationFn: ({ owner, snapshotId, body, binding }) =>
    post<AiStarted>(
      `${conversationsPath(owner.ref)}?snapshot=${encodeURIComponent(snapshotId)}`,
      body,
      binding,
    ),
  onSuccess: async ({ conversation }) => {
    const list = { queryKey: aiConversationsKey(ref, incarnation), exact: true };
    // One being read may be from before this start.
    await queryClient.cancelQueries(list);
    // A conversation it joined is the last used by now, whether or not the list can be read.
    queryClient.setQueryData<AiConversationsPayload>(list.queryKey, (read) => {
      const joined = read?.conversations.find(({ id }) => id === conversation);
      if (read === undefined || joined === undefined) return read;
      return { conversations: [...read.conversations.filter((one) => one !== joined), joined] };
    });
    void queryClient.invalidateQueries(list);
  },
});

/** What a start asks, whatever its id. */
const questionOf = ({ snapshotId, body }: AiStart): string =>
  hashKey([snapshotId, { ...body, start: "" }]);

/**
 * Starts a conversation. Sent again after no answer came, the same `start` costs nothing more
 * (`AiStartBody.start`), so what is asked again while its first request is under way takes that
 * one's id: a second click is then never paid for, however fast the first is answered. How it goes
 * is `useLastAiStart`.
 */
export const startAiConversation = (start: AiStart): void => {
  const cache = queryClient.getMutationCache();
  const mutationKey = aiStartKey(start.owner.ref, start.owner.incarnation);
  const same = cache
    .findAll({ mutationKey, exact: true, status: "pending" })
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this key belongs to `startMutation`
    .map(({ state }) => state.variables as AiStart | undefined)
    .find((pending) => pending !== undefined && questionOf(pending) === questionOf(start));
  const id = same?.body.start ?? start.body.start;
  cache
    .build(queryClient, startMutation(start.owner))
    .execute({ ...start, body: { ...start.body, start: id } })
    .catch(() => {});
};

/** Whether a start was refused because the page showed another view than the one served by now. */
export const isViewChanged = (error: Error | null): boolean =>
  isSnapshotChangedError(error) || (error instanceof ApiError && error.code === "ai-view-changed");

/** Forgets the starts of `feature` that failed. */
export const dismissAiStart = (owner: AiOwner, feature: string): void => {
  const cache = queryClient.getMutationCache();
  const mutationKey = aiStartKey(owner.ref, owner.incarnation);
  for (const mutation of cache.findAll({ mutationKey, exact: true, status: "error" })) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this key belongs to `startMutation`
    const start = mutation.state.variables as AiStart | undefined;
    if (start?.body.feature === feature) cache.remove(mutation);
  }
};

export interface AiStartState {
  status: "idle" | "pending" | "success" | "error";
  error: Error | null;
  start: AiStart | undefined;
  /** What it began. */
  started: AiStarted | undefined;
}

/** The last conversation of `feature` this page asked to start; null when it asked for none. */
export const useLastAiStart = (owner: AiOwner, feature: string): AiStartState | null => {
  const starts = useMutationState({
    filters: { mutationKey: aiStartKey(owner.ref, owner.incarnation), exact: true },
    select: ({ state }): AiStartState => ({
      status: state.status,
      error: state.error,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this key belongs to `startMutation`
      start: state.variables as AiStart | undefined,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
      started: state.data as AiStarted | undefined,
    }),
  });
  return starts.findLast(({ start }) => start?.body.feature === feature) ?? null;
};

/** Asks a question in a conversation; done once its turn is there to follow. */
export const useReplyToAi = (
  owner: AiOwner,
  conversation: string,
): UseMutationResult<AiStarted, Error, { start: string; text: string }> => {
  const client = useQueryClient();
  return useMutation({
    networkMode: "always",
    mutationFn: (body) =>
      post<AiStarted>(
        `${conversationsPath(owner.ref)}/${conversation}/turns`,
        body,
        captureWriteBinding(prKey(owner.ref)),
      ),
    onSettled: () => refreshConversation(client, owner, conversation),
  });
};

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
