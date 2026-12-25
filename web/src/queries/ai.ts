// AI conversations as this page sees them. The server owns each one (`src/ai/conversations.ts`):
// starting and replying are writes that answer at once, and reading a turn as it comes is a query
// that goes on from the last record it has, however often it is asked again.
import { createContext, useContext, useMemo } from "react";
import {
  experimental_streamedQuery,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type DefaultError,
  type MutationOptions,
  type QueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  prApiPath,
  type AiChosenPayload,
  type AiConversation,
  type AiConversationsPayload,
  type AiKeyBody,
  type AiProviderId,
  type AiSettingsBody,
  type AiSettingsPayload,
  type AiStartBody,
  type AiStarted,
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
  aiProviderKey,
  aiSettingsKey,
  aiStartKey,
  aiTurnKey,
  isArea,
  prKey,
} from "./keys.ts";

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

export type AiSettingsChange =
  | { kind: "settings"; body: AiSettingsBody }
  | { kind: "key"; body: AiKeyBody }
  | { kind: "remove-key"; provider: AiVendor };

/** Changes the settings; every change answers all of them as they are now. */
export const useChangeAiSettings = (): UseMutationResult<
  AiSettingsPayload,
  Error,
  AiSettingsChange
> => {
  const client = useQueryClient();
  return useMutation({
    networkMode: "always",
    // One after the other: the last answer is then what is saved.
    scope: { id: "ai-settings" },
    // A key is not kept once it is sent.
    gcTime: 0,
    mutationFn: (change) => {
      if (change.kind === "settings") {
        return send<AiSettingsPayload>("PUT", "/api/ai/settings", change.body);
      }
      if (change.kind === "key") {
        return send<AiSettingsPayload>("PUT", "/api/ai/key", change.body);
      }
      return send<AiSettingsPayload>("DELETE", "/api/ai/key", { provider: change.provider });
    },
    onSuccess: async (settings) => {
      await client.cancelQueries({ queryKey: aiSettingsKey(), exact: true });
      client.setQueryData(aiSettingsQuery().queryKey, settings);
      // Who answers, and the conversations a removed key ended.
      await client.invalidateQueries({
        predicate: ({ queryKey }) => isArea(queryKey, "ai") && queryKey[2] !== "settings",
      });
    },
  });
};

export const useTestAiProvider = (): UseMutationResult<AiTestResult, Error, AiProviderId> =>
  useMutation({
    networkMode: "always",
    mutationFn: (provider) => post<AiTestResult>("/api/ai/test", { provider }),
  });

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
  mutationFn: ({ owner, snapshotId, body, binding }) =>
    post<AiStarted>(
      `${conversationsPath(owner.ref)}?snapshot=${encodeURIComponent(snapshotId)}`,
      body,
      binding,
    ),
  // Pending until the list has it, so that what is shown goes from one to the other.
  onSuccess: () =>
    queryClient.invalidateQueries({ queryKey: aiConversationsKey(ref, incarnation), exact: true }),
});

/**
 * Starts a conversation. Sent again after no answer came, the same `start` costs nothing more
 * (`AiStartBody.start`). How it goes is `useAiStarts`.
 */
export const startAiConversation = (start: AiStart): void => {
  queryClient
    .getMutationCache()
    .build(queryClient, startMutation(start.owner))
    .execute(start)
    .catch(() => {});
};

export interface AiStartState {
  status: "idle" | "pending" | "success" | "error";
  error: Error | null;
  start: AiStart | undefined;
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
