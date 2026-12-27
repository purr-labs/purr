// A change's conversations with a model, as its routes serve them: the same whoever hosts the
// change. Whose conversations a request reaches is its provider's to say (`ConversationOwner`),
// so each provider's path makes its own handlers of this one table.

import type { ServerResponse } from "node:http";
import type { AiStarted } from "@purr/api-types";
import type { AiConversations, ConversationOwner } from "./ai/conversations.ts";
import { AiRefusedError } from "./ai/refusal.ts";
import { replyBodyOf, startBodyOf, streamTurn } from "./ai/routes.ts";
import { answerRoute } from "./changeRequests.ts";
import {
  requireSnapshot,
  type ChangeHost,
  type ChangeRouteKey,
  type GitHubHandlers,
  type GitHubRequest,
  type LocalHandlers,
} from "./changeRoutes.ts";
import type { ChangeRef, LocalChangeId } from "./providers/dispatch.ts";
import type { Session } from "./review.ts";
import { scopeFor } from "./routeReads.ts";
import { BadRequest } from "./scope.ts";
import { resolutionOf } from "./scopeResolver.ts";

/** What an AI route is asked of any change. */
export interface AiRequest {
  readonly res: ServerResponse;
  readonly url: URL;
  readonly id: ChangeRef;
  readonly params: readonly string[];
  readonly body: unknown;
  readonly snapshot: string | null;
  /** Where the change comes from. */
  readonly host: Pick<ChangeHost, "prepareScopes">;
}

/** An AI request that may read the change as it is served now. */
export interface AiChangeRequest extends AiRequest {
  /** Opens the change's session, or answers the one that is open. */
  readonly session: () => Promise<Session>;
}

/** The AI routes on a change, by what each may do. */
type AiRouteKey = Extract<ChangeRouteKey, `${string} ai/${string}`>;

/** How an AI route is served, once whose conversations it reaches is known. */
type AiServe =
  /**
   * From what is in memory: nothing is opened, so following a turn never holds the change. It is
   * served by the change's binding, or this process's ownership of it, as it stands.
   */
  | { readonly held: (owner: ConversationOwner, request: AiRequest) => unknown }
  /** On the change, whose session it may open. */
  | { readonly change: (owner: ConversationOwner, request: AiChangeRequest) => Promise<unknown> };

export type AiHandlers = Readonly<Record<AiRouteKey, AiServe>>;

/** What each provider's path is given to serve the conversations of its changes. */
export interface ChangeConversations {
  readonly handlers: AiHandlers;
  /**
   * Ends the AI conversations whose change was let go or moved to another account, or whose key or
   * command was replaced or removed, once what is changing that is done. They would find out by
   * themselves at the model's next word or request.
   */
  sweep(): void;
}

export const createChangeConversations = (conversations: AiConversations): ChangeConversations => {
  /**
   * Starts a conversation on the view the page shows: the snapshot and the resolution it names
   * must be the ones served, unless this very start was already made (`AiStartBody.start`).
   */
  const startConversation = async (
    owner: ConversationOwner,
    { id, url, body, snapshot, host, session: sessionOf }: AiChangeRequest,
  ): Promise<AiStarted> => {
    const {
      start,
      feature,
      subject,
      question,
      resolution,
      answerer,
      scope: named = null,
    } = startBodyOf(body);
    if (snapshot === null) throw new BadRequest("missing snapshot");
    return await conversations.start({
      owner,
      start,
      feature,
      subject,
      question,
      view: { snapshotId: snapshot, resolution, scope: named },
      answerer,
      prepare: async () => {
        const session = await sessionOf();
        // Once: the conversation keeps this session's revisions, the ones the page showed, even
        // if another session serves the change by the time its scope is read.
        requireSnapshot(snapshot, () => session.snapshotId);
        const scopes = await host.prepareScopes(id, session, url, body, "POST ai/conversations");
        const scope = scopeFor(session, scopes, "body.scope");
        if (resolutionOf(scope) !== resolution) throw new AiRefusedError("ai-view-changed");
        return {
          repo: { dir: session.dir, before: scope.left, after: scope.right },
          title: session.pr.title,
          description: session.pr.body,
        };
      },
    });
  };

  return {
    handlers: {
      "GET ai/conversations": {
        held: (owner) => ({ conversations: conversations.list(owner) }),
      },
      "POST ai/conversations": { change: startConversation },
      "GET ai/conversations/:id": {
        held: (owner, { params: [, id = ""] }) => conversations.read(owner, id),
      },
      "DELETE ai/conversations/:id": {
        held: (owner, { params: [, id = ""] }) => conversations.remove(owner, id),
      },
      "POST ai/conversations/:id/turns": {
        held: (owner, { params: [, id = ""], body }) =>
          conversations.reply(owner, id, replyBodyOf(body)),
      },
      "POST ai/conversations/:id/turns/:turn/stop": {
        held: (owner, { params: [, id = "", turn = ""] }) => conversations.stop(owner, id, turn),
      },
      "GET ai/conversations/:id/turns/:turn/stream": {
        held: (owner, { params: [, id = "", turn = ""], res, url }) =>
          streamTurn(res, url, conversations, owner, id, turn),
      },
    },
    sweep: () => queueMicrotask(() => conversations.sweep()),
  };
};

/** `handlers` as GitHub's path serves them: whose they are is `ownerOf`'s, which admits it. */
export const githubAiHandlers = (
  handlers: AiHandlers,
  host: ChangeHost,
  idOf: (request: GitHubRequest) => ChangeRef,
  ownerOf: (request: GitHubRequest) => ConversationOwner,
): GitHubHandlers =>
  Object.fromEntries(
    Object.entries(handlers).map(([key, serve]) => [
      key,
      {
        direct: async (request: GitHubRequest) => {
          const { res, url, params, body, snapshot, openSession } = request;
          const owner = ownerOf(request);
          const asked = { res, url, id: idOf(request), params, body, snapshot, host };
          const session = async (): Promise<Session> => (await openSession()).session;
          answerRoute(
            res,
            "held" in serve
              ? await serve.held(owner, asked)
              : await serve.change(owner, { ...asked, session }),
          );
        },
      },
    ]),
  );

/** `handlers` as a local change's path serves them. */
export const localAiHandlers = (
  handlers: AiHandlers,
  host: ChangeHost,
  ownerOf: (id: LocalChangeId) => ConversationOwner,
): LocalHandlers =>
  Object.fromEntries(
    Object.entries(handlers).map(([key, serve]) => [
      key,
      {
        serve:
          "held" in serve
            ? {
                unadmitted: async (request) =>
                  await serve.held(ownerOf(request.id), { ...request, host }),
              }
            : {
                read: async ({ session, ...request }) =>
                  await serve.change(ownerOf(request.id), {
                    ...request,
                    host,
                    session: async () => session,
                  }),
              },
      } satisfies LocalHandlers[keyof LocalHandlers],
    ]),
  );
