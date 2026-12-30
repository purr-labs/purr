// A change's conversations with a model, as its routes serve them: the same whoever hosts the
// change. Whose conversations a request reaches is its provider's to say (`ConversationOwner`),
// so each provider's path makes its own handlers of this one table.

import type { ServerResponse } from "node:http";
import { earlierOf, laterThan, walkthroughIdOf } from "@purr/api-types";
import type {
  AiConversation,
  AiConversationsPayload,
  AiConversationSummary,
  AiPlacesPayload,
  AiStarted,
  WalkthroughPayload,
} from "@purr/api-types";
import { formatScope, parseScope, sameScope } from "@purr/scope";
import type { AiConversations, ConversationKind, ConversationOwner } from "./ai/conversations.ts";
import { followPlaces, type KnownRev } from "./ai/follow.ts";
import { AiRefusedError } from "./ai/refusal.ts";
import { placesBodyOf, replyBodyOf, seenBodyOf, startBodyOf, streamTurn } from "./ai/routes.ts";
import { unreadable, type SavedConversations } from "./ai/saved.ts";
import { resultsIn } from "./ai/tools/tool.ts";
import type { AboutOf } from "./changeAbout.ts";
import { answerRoute } from "./changeRequests.ts";
import {
  requireSnapshot,
  type ChangeHost,
  type ChangeRouteKey,
  type GitHubHandlers,
  type GitHubRequest,
  type LocalHandlers,
} from "./changeRoutes.ts";
import type { MoveService } from "./moveService.ts";
import type { ChangeRef, LocalChangeId } from "./providers/dispatch.ts";
import { parseSinceScope, resolveSince } from "./range.ts";
import type { Session } from "./review.ts";
import { isSessionRev, isWhitespaceHidden, prCommitRefsOf, scopeFor } from "./routeReads.ts";
import { BadRequest } from "./scope.ts";
import {
  resolutionOf,
  resolvedHeadScope,
  toScope,
  validateScope,
  type ResolvedScope,
} from "./scopeResolver.ts";
import { hasSomethingToShow, MADE_BY_ANOTHER, WALKTHROUGH } from "./walkthrough/saved.ts";
import { carriedTo, isUnreadable, walkthroughFor } from "./walkthrough/service.ts";

const ONE_RUNS =
  "A walkthrough of this is being written already. Wait until it is done, or stop it";

/**
 * Whether scope `raw` is of commits the change no longer has. That is not known while its commits,
 * or the older reviews that a scope since one names, are still to be read.
 */
const hasLeft = (session: Session, raw: string | null): boolean => {
  const scope = parseScope(raw);
  if (scope === null || scope.kind === "head" || session.commitsPaging) return false;
  const { commits } = session.pr;
  const isGone = (oid: string): boolean => !commits.some((commit) => commit.oid === oid);
  if (scope.kind === "commit") return isGone(scope.oid);
  if (scope.kind === "range") return isGone(scope.from) || isGone(scope.to);
  return (
    session.reviewCommitsBefore === null &&
    resolveSince(commits, session.head, scope.oid, session.base, session.reviewCommits) === null
  );
};

/**
 * The scope a page wrote as `raw`, as `AiView.scope` keeps it: also one of commits that are gone,
 * unless it was shortened, when nobody knows any more which it was.
 */
const inFull = (session: Session, raw: string): string => {
  const scope = toScope(raw);
  try {
    return formatScope(validateScope(session, scope));
  } catch (error) {
    if (parseScope(raw) === null) throw error;
    return formatScope(scope);
  }
};

/**
 * Whether `raw`, as a page wrote it, can mean the scope that is `full` in full. Which one it does
 * mean depends on the commits its page had, and those can be others by now.
 */
export const canMean = (raw: string | null, full: string): boolean => {
  if (sameScope(raw, full)) return true;
  if (raw === null) return false;
  if (parseSinceScope(raw) !== null) return full.startsWith(raw);
  return raw.split("..").toReversed().join("..") === full;
};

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
  /**
   * On the change as it is served now, whose session it may open, or on the files of its
   * conversations, which are this purr's from then on until the answer.
   */
  | { readonly change: (owner: ConversationOwner, request: AiChangeRequest) => Promise<unknown> };

export type AiHandlers = Readonly<Record<AiRouteKey, AiServe>>;

/** What each provider's path is given to serve the conversations of its changes. */
export interface ChangeConversations {
  readonly handlers: AiHandlers;
  /**
   * Stops the AI answers whose change was let go or moved to another account, or whose key or
   * command was replaced or removed, once what is changing that is done. They would find out by
   * themselves at the model's next word or request. What was said so far stays saved.
   */
  sweep(): void;
  /** Deletes what was asked in `change`, by its locator, of a change that is no more. */
  readonly forget: (change: string) => void;
  /** What is said of a change, as its conversations are given it. */
  readonly about: AboutOf;
}

export const createChangeConversations = (
  conversations: AiConversations,
  saved: Pick<SavedConversations, "removeChange">,
  about: AboutOf,
  moveService: Pick<MoveService, "peek">,
): ChangeConversations => {
  /**
   * The versions a page may name in a place: those `session` knows, and those `owner`'s own
   * conversations read. Git is asked about no other: the clone can hold other pull requests.
   */
  const knownRevsOf = (owner: ConversationOwner, session: Session): KnownRev => {
    const read = conversations.versions(owner);
    return async (rev) => {
      if (read.has(rev)) return rev;
      if (!(await isSessionRev(session, rev))) return null;
      if (!rev.endsWith("^")) return rev;
      const commit = (await prCommitRefsOf(session)).find(({ oid }) => `${oid}^` === rev);
      return commit?.parents?.[0] ?? null;
    };
  };
  /** Finds lines of any version of the change that the page may name in the view it shows. */
  const followAsked = async (
    owner: ConversationOwner,
    { id, url, body, snapshot, host, session: sessionOf }: AiChangeRequest,
  ): Promise<AiPlacesPayload> => {
    const { places, how, scope: named = null, orWhole = false } = placesBodyOf(body);
    if (snapshot === null) throw new BadRequest("missing snapshot");
    const session = await sessionOf();
    requireSnapshot(snapshot, () => session.snapshotId);
    let scope: ResolvedScope | null = null;
    try {
      const scopes = await host.prepareScopes(id, session, url, body, "POST ai/places");
      scope = scopeFor(session, scopes, "body.scope");
    } catch (error) {
      if (!orWhole || !(error instanceof BadRequest) || !hasLeft(session, named)) throw error;
    }
    const { left, right } = scope ?? resolvedHeadScope(session);
    return {
      view: {
        snapshotId: snapshot,
        resolution: resolutionOf(scope ?? resolvedHeadScope(session)),
        scope: scope === null ? null : named,
      },
      places: await followPlaces(
        session.dir,
        places,
        { left, right },
        how,
        knownRevsOf(owner, session),
      ),
    };
  };
  /**
   * The conversations that `is` holds of: all there are, or an error while one of them could not be
   * read. What the others say of such a view is not known to be so: that one can have gone on from
   * them, or be the one that was meant.
   */
  const allOf = (
    owner: ConversationOwner,
    is: (one: ConversationKind) => boolean,
  ): AiConversationSummary[] => {
    const { conversations: all, unread } = conversations.listAll(owner);
    if (unread.some(is)) throw unreadable();
    return all.filter(is);
  };
  /** The walkthroughs of view `scope`: whatever is asked about those goes by this. */
  const walkthroughsOf = (
    owner: ConversationOwner,
    scope: string | null,
  ): AiConversationSummary[] =>
    allOf(owner, (one) => one.feature === WALKTHROUGH && sameScope(one.scope, scope));
  /**
   * What there is to show of view `scope`, the best first: the walkthrough named `of`, then the last
   * used. Of each it is the conversation it is in now, then those before that, which are `isOlder`.
   */
  const walkthroughsToShow = function* (
    owner: ConversationOwner,
    scope: string,
    of: string | null,
  ): Generator<{ conversation: AiConversation; isOlder: boolean }> {
    const its = walkthroughsOf(owner, scope);
    const last = its.filter(({ id }) => laterThan(its, id) === undefined).toReversed();
    const isNamed = (one: AiConversationSummary): boolean => walkthroughIdOf(one) === of;
    for (const one of [...last.filter(isNamed), ...last.filter((other) => !isNamed(other))]) {
      for (const id of [one.id, ...earlierOf(one).toReversed()]) {
        if (!its.some((there) => there.id === id)) continue;
        const conversation = conversations.read(owner, id);
        if (!hasSomethingToShow(resultsIn(conversation.turns), conversation.last)) continue;
        yield { conversation, isOlder: id !== one.id };
      }
    }
  };
  /**
   * One walkthrough of a view is written at a time, whichever window asks: throws while another one
   * than `but` runs over `scope`.
   */
  const mustRunAlone = (owner: ConversationOwner, scope: string | null, but?: string): void => {
    const its = walkthroughsOf(owner, scope);
    if (its.some(({ id, running }) => running !== null && id !== but))
      throw new AiRefusedError("ai-turn-running", ONE_RUNS);
  };
  /** Why nothing is asked in a conversation any more: its walkthrough went on in another. */
  const whyOver = (
    owner: ConversationOwner,
    { id, feature, scope }: AiConversation,
  ): Error | null => {
    if (feature !== WALKTHROUGH) return null;
    const later = laterThan(walkthroughsOf(owner, scope), id);
    if (later === undefined) return null;
    return isUnreadable(conversations.read(owner, later.id))
      ? new BadRequest(MADE_BY_ANOTHER)
      : new AiRefusedError("ai-view-changed");
  };
  const mustBeLast = (owner: ConversationOwner, conversation: AiConversation): void => {
    const why = whyOver(owner, conversation);
    if (why !== null) throw why;
  };
  /** A conversation, with what can still be asked in it. */
  const readConversation = (owner: ConversationOwner, id: string): AiConversation => {
    const conversation = conversations.read(owner, id);
    // One that runs is there to follow and to stop, whatever is known of the others.
    if (!conversation.canGoOn && !conversation.canAskMore) return conversation;
    const isOver = isUnreadable(conversation) || whyOver(owner, conversation) !== null;
    return isOver ? { ...conversation, canGoOn: false, canAskMore: false } : conversation;
  };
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
      open: async () => (await sessionOf()).dir,
      prepare: async (signal) => {
        const session = await sessionOf();
        // Once: the conversation keeps this session's revisions, the ones the page showed, even
        // if another session serves the change by the time its scope is read.
        requireSnapshot(snapshot, () => session.snapshotId);
        const scopes = await host.prepareScopes(id, session, url, body, "POST ai/conversations");
        const scope = scopeFor(session, scopes, "body.scope");
        if (resolutionOf(scope) !== resolution) throw new AiRefusedError("ai-view-changed");
        const mayBegin = (): void => {
          if (feature === WALKTHROUGH) mustRunAlone(owner, formatScope(scope.scope));
        };
        // Here already, so that nothing is read for one that is refused.
        mayBegin();
        return {
          mayBegin,
          scope: named === null ? null : formatScope(scope.scope),
          repo: { dir: session.dir, before: scope.left, after: scope.right },
          title: session.pr.title,
          description: session.pr.body,
          find: async (places, enough = signal) =>
            await followPlaces(
              session.dir,
              places,
              scope,
              "exact",
              knownRevsOf(owner, session),
              enough,
            ),
          carried: async (of) => {
            const view = formatScope(scope.scope);
            const before = conversations.read(owner, of);
            if (before.feature !== WALKTHROUGH || !sameScope(before.scope, view)) {
              throw new BadRequest("This is no walkthrough of what is on screen");
            }
            // What it is still saying is not in what is read here, and nothing would tell later.
            if (before.turns.at(-1)?.state !== "ended") {
              throw new AiRefusedError("ai-turn-running", ONE_RUNS);
            }
            // Another window may have gone on with it already, or be asking it something.
            const isStillLast = (): void => {
              mustBeLast(owner, before);
              if (conversations.read(owner, of).turns.length !== before.turns.length) {
                throw new AiRefusedError("ai-view-changed");
              }
            };
            isStillLast();
            return {
              record: await carriedTo(session, scope, before),
              line: [...earlierOf(before), of],
              mustBeLast: isStillLast,
            };
          },
        };
      },
    });
  };
  /** Asks one more question in a conversation, whose versions it stays about. */
  const replyInConversation = async (
    owner: ConversationOwner,
    { params: [, id = ""], body, session: sessionOf }: AiChangeRequest,
  ): Promise<AiStarted> => {
    const reply = replyBodyOf(body);
    const opened = {
      open: async () => (await sessionOf()).dir,
      mustBeLast: () => {
        const one = conversations.read(owner, id);
        mustBeLast(owner, one);
        if (one.feature === WALKTHROUGH) mustRunAlone(owner, one.scope, id);
      },
    };
    if (!("text" in reply)) return await conversations.reply(owner, id, { ...reply, ...opened });
    const { subject, ...rest } = reply;
    const asked = { ...rest, ...opened };
    if (subject === undefined) return await conversations.reply(owner, id, asked);
    return await conversations.reply(owner, id, {
      ...asked,
      more: {
        subject,
        find: async (places, { dir, before, after }, signal) => {
          const isKnown = knownRevsOf(owner, await sessionOf());
          const to = { left: before, right: after };
          return await followPlaces(dir, places, to, "exact", isKnown, signal);
        },
      },
    });
  };
  /** The walkthrough to show, over the view shown. */
  const readWalkthrough = async (
    owner: ConversationOwner,
    { id, url, body, snapshot, host, session: sessionOf }: AiChangeRequest,
  ): Promise<WalkthroughPayload> => {
    const session = await sessionOf();
    requireSnapshot(snapshot, () => session.snapshotId);
    // The snapshot serving the change once its walkthrough is read, or as that failed.
    const { ledger } = session;
    const serving = (): string | undefined =>
      ledger.closing ? undefined : ledger.session.snapshotId;
    try {
      const scopes = await host.prepareScopes(id, session, url, body, "GET ai/walkthrough");
      const scope = scopeFor(session, scopes, "query.scope");
      const mode = isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown";
      let answer: WalkthroughPayload = {
        revs: { left: scope.left, right: scope.right },
        walkthrough: null,
      };
      const of = url.searchParams.get("of");
      for (const { conversation, isOlder } of walkthroughsToShow(
        owner,
        formatScope(scope.scope),
        of,
      )) {
        // Never looked for here: the diff on screen asks for it, and its event has this read again.
        const moves = await moveService.peek({
          repoDir: session.dir,
          baseRev: scope.left,
          headRev: scope.right,
          whitespaceMode: mode,
          prRef: id,
        });
        const { revs, walkthrough } = await walkthroughFor(session, {
          scope,
          mode,
          conversation,
          moves,
        });
        // Of one whose versions are gone from the clone nothing can be shown.
        if (walkthrough === null) continue;
        answer = { revs, walkthrough: isOlder ? { ...walkthrough, isOlder } : walkthrough };
        break;
      }
      requireSnapshot(snapshot, serving);
      return answer;
    } catch (error) {
      requireSnapshot(snapshot, serving);
      throw error;
    }
  };
  /** Deletes those of the feature and of the scope that `url` names: all there are without either. */
  const removeNamed = async (
    owner: ConversationOwner,
    { url, session: sessionOf }: AiChangeRequest,
  ): Promise<void> => {
    const feature = url.searchParams.get("feature");
    const named = url.searchParams.get("scope");
    if (feature === null && named === null) return conversations.removeAll(owner);
    const session = await sessionOf();
    const scope = named === null ? null : inFull(session, named);
    const is = (one: ConversationKind): boolean =>
      (feature === null || one.feature === feature) &&
      (scope === null || canMean(one.scope, scope));
    allOf(owner, is);
    conversations.removeAll(owner, is);
  };
  /** Serves what may be only in the files. */
  const fromFiles = (
    serve: (owner: ConversationOwner, request: AiChangeRequest) => unknown,
  ): AiServe => ({
    change: async (owner, request) => {
      await request.session();
      return await serve(owner, request);
    },
  });

  return {
    handlers: {
      "GET ai/conversations": fromFiles((owner): AiConversationsPayload => {
        const { conversations: all, unread } = conversations.listAll(owner);
        return {
          conversations: all,
          unread: unread.map(({ id, feature, scope }) => ({ id, feature, scope })),
        };
      }),
      "POST ai/conversations": { change: startConversation },
      "DELETE ai/conversations": fromFiles(removeNamed),
      // A read, whose question does not fit a URL.
      "POST ai/places": { change: followAsked },
      "GET ai/walkthrough": { change: readWalkthrough },
      "GET ai/conversations/:id": fromFiles((owner, { params: [, id = ""] }) =>
        readConversation(owner, id),
      ),
      "DELETE ai/conversations/:id": fromFiles((owner, { params: [, id = ""] }) =>
        conversations.remove(owner, id),
      ),
      "POST ai/conversations/:id/seen": fromFiles((owner, { params: [, id = ""], body }) =>
        conversations.seen(owner, id, seenBodyOf(body).turn),
      ),
      "POST ai/conversations/:id/turns": { change: replyInConversation },
      "POST ai/conversations/:id/turns/:turn/stop": {
        held: (owner, { params: [, id = "", turn = ""] }) => conversations.stop(owner, id, turn),
      },
      "GET ai/conversations/:id/turns/:turn/stream": {
        held: (owner, { params: [, id = "", turn = ""], res, url }) =>
          streamTurn(res, url, conversations, owner, id, turn),
      },
    },
    sweep: () => queueMicrotask(() => conversations.sweep()),
    forget: saved.removeChange,
    about,
  };
};

/** `handlers` as GitHub's path serves them: whose they are is `ownerOf`'s, which admits it. */
export const githubAiHandlers = (
  handlers: AiHandlers,
  host: ChangeHost,
  idOf: (request: GitHubRequest) => ChangeRef,
  ownerOf: (request: GitHubRequest) => ConversationOwner,
): Pick<GitHubHandlers, AiRouteKey> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `handlers` has every key of them
  Object.fromEntries(
    Object.entries(handlers).map(([key, serve]) => [
      key,
      {
        direct: async (request: GitHubRequest) => {
          const { res, url, params, body, snapshot, openSession } = request;
          const owner = ownerOf(request);
          const asked = { res, url, id: idOf(request), params, body, snapshot, host };
          let opened: ReturnType<typeof openSession> | null = null;
          const session = async (): Promise<Session> => (await (opened ??= openSession())).session;
          answerRoute(
            res,
            "held" in serve
              ? await serve.held(owner, asked)
              : await serve.change(owner, { ...asked, session }),
          );
        },
      },
    ]),
  ) as Pick<GitHubHandlers, AiRouteKey>;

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
