// The changes local providers serve (the demo is one), from this machine: their routes, their
// sessions and writes, their tabs, and what is offered to open. Nothing here chooses an identity,
// takes a lease or knows a host, so they are served with no account and beside whichever hosts the
// server has.

import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  ArtifactSearchPayload,
  AssetUrlsPayload,
  CommitView,
  DeclaredOperationAnswer,
  DescriptionPatchResult,
  DescriptionPayload,
  HighlightSnippetsPayload,
  LocalChangeOfferPayload,
  OperationStatus,
  PrActivityPayload,
  PrIdentity,
  ReviewPayload,
  SessionPayload,
  SubmitResult,
  UndoResult,
  WhitespaceMode,
  WriteReceipt,
} from "@purr/api-types";
import { HEAD_SCOPE } from "@purr/scope";
import { LOCAL_FRAME_INCARNATION } from "./artifacts/frame.ts";
import { accountFreeAssetUrl, asAssetUrlsBody } from "./assetUrls.ts";
import type { ConversationOwner } from "./ai/conversations.ts";
import type { DisposerScope } from "./cache.ts";
import { relationContext } from "./changeArtifacts.ts";
import { localAiHandlers, type ChangeConversations } from "./changeConversations.ts";
import { noteIdRoute } from "./changeNotes.ts";
import {
  carriedReceipt,
  sendStaleEpoch,
  settleOperation,
  type ChangeOperationRecords,
} from "./changeOperations.ts";
import {
  admitRoute,
  answerRoute,
  readEarly,
  type ChangeRequest,
  type EarlyBody,
} from "./changeRequests.ts";
import {
  localCapabilities,
  requireSnapshot,
  scopedRepoRead,
  type ChangeHost,
  type ChangeRouted,
  type LocalHandlers,
  type LocalRequest,
  type LocalServe,
  type LocalWritten,
  type RouteChange,
  type RouteSnapshot,
} from "./changeRoutes.ts";
import type { ChangeServices } from "./changeServices.ts";
import {
  batchOfMark,
  DescriptionConflictError,
  eventBlockedReason,
  normalizeLineEndings,
  postSingleComment,
  prefetchedReviewWrite,
  preparedComment,
  refuseStaleComment,
  requireJoinableAtCommit,
  reviewedAnswer,
  reviewedBulkAnswer,
  reviewWriteOfBatch,
  type ReviewWriteAnswer,
} from "./changeWrites.ts";
import type { EventBroker } from "./events.ts";
import { carriesBody, readBody, requestSignal, sendJson } from "./http.ts";
import { NotOwnerError, type Ledger } from "./ledger.ts";
import { lineHistoryRoute } from "./lineHistoryRoute.ts";
import type { OperationOutcome } from "./operations.ts";
import type { PolledChecks } from "./poller/types.ts";
import type { PrOwners } from "./prOwners.ts";
import { nextReviewRevision, processEpoch } from "./processStamps.ts";
import { UnservedOperationError } from "./providers/capabilities.ts";
import {
  changeKey,
  fromProvider,
  kindNeedsAccount,
  providerLabel,
  siblingChangeId,
  wireRef,
  type ChangeDescription,
  type ChangeDispatch,
  type LocalChangeAddress,
  type LocalChangeId,
  type LocalProviders,
  type WireRef,
} from "./providers/dispatch.ts";
import { localChangeFiles } from "./providers/local/namespace.ts";
import { pruneRetiredLocalChanges } from "./providers/local/retired.ts";
import { committedInLocalState, localStateReceipt } from "./providers/local/state.ts";
import { localLocator } from "./providers/localLocator.ts";
import { createLocalSessions, type AdmittedLocalSession } from "./providers/localSessions.ts";
import { narrowReviewPayload } from "./providers/narrow.ts";
import {
  EmptyReviewError,
  OperationRefusedError,
  ReviewBodyRefusedError,
} from "./providers/operations.ts";
import { IMMUTABLE_BYTES_CACHE } from "./repoReads.ts";
import { resolveRequestScopes } from "./requestScopes.ts";
import * as review from "./review.ts";
import type { LocalSession, Session } from "./review.ts";
import { CommittedError, undoReviewWrite, type ReviewWriteResult } from "./reviewWrites.ts";
import { BadRequest } from "./scope.ts";
import { checksAnswer, sessionPayloadOf, WIRE_STATES, wireReview } from "./sessionPayload.ts";
import * as store from "./state.ts";
import { currentWhitespaceMode } from "./whitespaceMode.ts";
import {
  asCommentDeleteBody,
  asCommentEditBody,
  asConversationBody,
  asDescriptionBody,
  asMarkBatchBody,
  asMarkBody,
  asReactionBody,
  asReviewBodyBody,
  asReviewCommentBody,
  asReviewedBody,
  asReviewedBulkBody,
  asSubmitBody,
  asThreadBody,
  asThreadReplyBody,
  asUndoBody,
} from "./writeBodies.ts";

/** The changes of every registered local provider, as the server's entries ask for them. */
export interface LocalChanges {
  /** The routes a local change is served with a handler of its own. */
  readonly handlers: LocalHandlers;
  /**
   * Serves a request on local change `id`: refused, before the change is opened or acquired, when
   * it is not served what its route needs (`describe`), and answered as an operation its provider
   * does not serve when its route has no handler here.
   */
  serve(request: ChangeRequest, routed: ChangeRouted, id: LocalChangeId): Promise<void>;
  /**
   * Serves a request on a change its registered provider does not serve now, from its records
   * alone. Only for a route with such a handler (`LocalHandlers`' `unserved`): any other answers
   * the change's refusal instead.
   */
  serveUnserved(
    request: ChangeRequest,
    routed: ChangeRouted,
    address: LocalChangeAddress,
  ): Promise<void>;
  /** Opens `id`'s session ahead of any request for it, building it through its registration. */
  open(id: LocalChangeId): Promise<LocalSession>;
  /** How `id` is served; the same object for every change of its provider. */
  describe(id: LocalChangeId): ChangeDescription;
  /** `id`'s tab activity. */
  activity(id: LocalChangeId): Promise<PrActivityPayload>;
  /** `id`'s tab identity. */
  identity(id: LocalChangeId): Promise<PrIdentity>;
  /** The changes the providers offer to open. */
  offers(): Promise<LocalChangeOfferPayload[]>;
  /** Whether a write left `ledger`'s change unresolved, for the records of its operations. */
  needsRecovery(ledger: Ledger): boolean;
  /** Runs once, when every provider's name is known to be servable: prunes retired changes. */
  start(): void;
  close(): Promise<void>;
}

/**
 * A local operation's outcome as its change's files record it (`localStateReceipt`): committed
 * with the number of the change it published in this one's place among them.
 */
type StoredLocalOutcome =
  | OperationOutcome
  | { status: "committed"; receipt: WriteReceipt; replacedBy: number };

/**
 * A change's checks, review, lifecycle and state as its session last read them: what a change
 * no poller tracks (a local one) answers where GitHub's answers its poller's observation.
 */
const sessionChecks = (session: Session): PolledChecks => ({
  checks: session.pr.checks,
  headOid: session.head,
  review: wireReview(session.pr.review),
  lifecycle: session.pr.lifecycle,
  prState: WIRE_STATES[session.pr.state],
  isDraft: session.pr.draft ?? false,
  assignees: session.pr.assignees,
});

/**
 * Where a local change comes from: a provider with no account, binding or poller, and a clone that
 * holds its whole history. Its scopes resolve with no identity (`resolverOf`'s default).
 */
const localHost: ChangeHost = {
  scopeDeps: () => undefined,
  prepareScopes: async (_change, session, url, body, route) =>
    await resolveRequestScopes(session, url, body, route),
  ensureHistory: () => {},
  artifactRead: ({ session }, commit) => {
    if (review.isGitHubSession(session)) throw new Error("a GitHub session on a local change");
    return {
      ops: session.source.operations,
      account: undefined,
      ctx: relationContext(session, commit, null),
    };
  },
  previewIncarnation: () => LOCAL_FRAME_INCARNATION,
};

/**
 * Local change `id`, served from `session`, as one request's change route reads it: its commit
 * views are built once for the request, however many paths it checks against them. Its writes
 * run through `write`, the change's lane.
 */
const localRouteChange = (
  id: LocalChangeId,
  session: LocalSession,
  write: RouteChange["write"],
): RouteChange => {
  // oxlint-disable-next-line purr/no-adhoc-state -- index: one request's commit views by whitespace mode, dropped with the request
  const views = new Map<WhitespaceMode, Promise<CommitView[]>>();
  return {
    id,
    display: id.display,
    session,
    write,
    commitViews: (mode) => {
      let built = views.get(mode);
      if (built === undefined) {
        built = review.commitViews(session, mode);
        views.set(mode, built);
      }
      return built;
    },
    host: localHost,
  };
};

export const createLocalChanges = ({
  providers,
  dispatch: changeDispatch,
  services,
  conversations,
  owners,
  operations: { status: operationStatus, register: registerOperation },
  events: eventBroker,
  scope,
  now,
}: {
  providers: LocalProviders;
  /** How a change is looked up by its locator, and which registration serves it. */
  dispatch: Pick<ChangeDispatch, "registrationOf" | "resolveLocator">;
  /** The handlers and services every provider's changes share. */
  services: ChangeServices;
  /** The conversations with a model about any change, and how their routes are served. */
  conversations: ChangeConversations;
  /** Who owns which change: the same registry every host's changes are owned through. */
  owners: PrOwners;
  /** The records of writes' operations, shared with every host's changes. */
  operations: ChangeOperationRecords;
  events: EventBroker;
  /** The scope the sessions, and what they listen to, live in. */
  scope: DisposerScope;
  /** The server's clock, which a tab identity is dated by. */
  now: () => number;
}): LocalChanges => {
  const { answerArtifactFrame, frameTokens, repoRead, searchHeldArtifacts, serveRepoRead } =
    services;
  /** Local changes' sessions, beside GitHub's session manager and never in it. */
  const localSessions = createLocalSessions({
    dispatch: changeDispatch,
    owners,
    scope,
    // A publication names its own change, so a tab of GitHub's PR with the same display never
    // takes it for its own.
    onPublish: (id, stamp) => eventBroker.publishReviewPublished(id, { stamp }),
  });
  // oxlint-disable-next-line purr/no-adhoc-state -- index: each local provider's description by name, fixed by its registration and the handler tables
  const localDescriptions = new Map<string, ChangeDescription>();
  /**
   * How `id` is served: that it needs no account, the capabilities it is served (the one answer
   * every ref, session payload, route gate and narrowing of it reads), and its provider's name.
   * It is served its provider's column less what no local route serves (`localCapabilities`). The
   * only reader of a local provider's own column.
   */
  const describe = (id: LocalChangeId): ChangeDescription => {
    const known = localDescriptions.get(id.provider);
    if (known !== undefined) return known;
    const described = {
      needsAccount: kindNeedsAccount(id.kind),
      capabilities: localCapabilities(changeDispatch.registrationOf(id).capabilities, {
        neutral: services.handlers,
        local: localHandlers,
      }),
      providerName: providerLabel(providers, id.provider),
    };
    localDescriptions.set(id.provider, described);
    return described;
  };
  /** `id`'s ref as the server sends it, carrying how it is served (`describe`). */
  const wire = (id: LocalChangeId): WireRef => wireRef(id, describe(id));
  /**
   * `session`'s payload: its provider's column, its ledger's stamp, its ref, and what its provider
   * adds under its own name. Read from `session`'s own ledger, never by opening the change again,
   * under the admission it was entered with: once a release of that ownership begins, before or
   * while it is read, it is refused (`NotOwnerError`), never answered with the retiring epoch.
   */
  const localSessionPayload = async (
    session: LocalSession,
    mode: WhitespaceMode,
  ): Promise<SessionPayload> => {
    const id = session.change;
    const requireServing = (): void => {
      if (session.ledger.closing) throw new NotOwnerError(id);
    };
    requireServing();
    const { value, stamp } = await session.ledger.read((s) =>
      sessionPayloadOf(s, (m) => review.commitViews(s, m), mode),
    );
    const { source } = session;
    const fields = source.sessionFields
      ? await fromProvider(id.provider, async () => source.sessionFields?.())
      : undefined;
    requireServing();
    const ref = wire(id);
    return {
      ...value,
      stamp,
      capabilities: ref.capabilities,
      // No poller tracks a local change: what moves it reaches the client as events.
      connection: null,
      statusPolled: false,
      ref,
      ...(fields === undefined ? {} : { provider: { [id.provider]: fields } }),
    };
  };
  /**
   * A local change's review: its provider's pending review, threads, conversation and timeline,
   * narrowed to the capabilities it is served (`describe`), stamped as GitHub's read is (the
   * revision taken before reading), so it confirms every write acknowledged before it began.
   */
  const localReviewPayload = async (session: LocalSession): Promise<ReviewPayload> => {
    const stamp = { epoch: processEpoch, revision: nextReviewRevision(session.change) };
    const ops = session.source.operations;
    const [pending, threads, conversation, timeline] = await Promise.all([
      ops.pendingReview(),
      ops.threads(),
      ops.conversation(),
      ops.timeline(),
    ]);
    return {
      ...narrowReviewPayload(
        { pending, threads, conversation, timeline },
        describe(session.change).capabilities,
      ),
      stamp,
    };
  };
  /** A mark write's response, recorded at the ledger revision it committed. */
  const markWritten = ({ response, committed }: ReviewWriteResult): LocalWritten => ({
    answer: response,
    receipt: { committed },
  });
  /**
   * The review revision a local write is acknowledged at (the review's process domain), taken
   * once its change is made and before anything acknowledges it.
   */
  const localAck = (session: LocalSession): number => nextReviewRevision(session.change);
  /**
   * `acknowledge` for a local write that committed: its failure is the write's `CommittedError`,
   * at the change's ledger revision, so the operation id stays committed and a retry is not run
   * again.
   */
  const afterLocalCommit = async <T>(session: LocalSession, acknowledge: () => Promise<T>) => {
    try {
      return await acknowledge();
    } catch (error) {
      throw new CommittedError(session.ledger.revision, error);
    }
  };
  /**
   * `write`, a failure the change's state store reports committed (`committedInLocalState`:
   * its refs moved, whatever failed after) answered as the write's `CommittedError`.
   */
  const storeCommitted = async <T>(session: LocalSession, write: () => Promise<T>): Promise<T> => {
    try {
      return await write();
    } catch (error) {
      if (error instanceof CommittedError || !committedInLocalState(error)) throw error;
      // Other tabs of the change read it again.
      eventBroker.publishReviewChanged(session.change);
      throw new CommittedError(session.ledger.revision, error);
    }
  };
  /**
   * A local change read again after a write of its session's own facts, so the write's answer
   * serves them. A read-back that fails leaves the change stale, rebuilt on its next request:
   * the write itself stands.
   */
  const readBack = (change: LocalChangeId): Promise<void> =>
    localSessions.refresh(change).then(
      () => undefined,
      () => undefined,
    );
  /** A local change's review after a write that committed: re-read, acknowledged (`localAck`). */
  const acknowledgeLocalWrite = (session: LocalSession): Promise<LocalWritten> => {
    const ack = localAck(session);
    // Other tabs of the change read it again.
    eventBroker.publishReviewChanged(session.change);
    return afterLocalCommit(session, async () => {
      const receipt = {
        committed: session.ledger.revision,
        ack: { epoch: processEpoch, revision: ack },
      };
      const answer: ReviewWriteAnswer = { ...(await localReviewPayload(session)), receipt };
      return { answer, receipt };
    });
  };
  /**
   * The change a local change's operation published in its place (`DeclaredOutcome.replacedBy`)
   * on the wire, as a replacement answer names it: change `number` of `change`'s provider and
   * name (`siblingChangeId`). Shown as `display` when given (the replaced change's own, read at
   * no cost: an operation's own answer reads nothing after its commit point). Otherwise as its
   * provider shows it now, asked best effort, or by its provider and name when that fails: the
   * answer never fails for the lookup.
   */
  const replacementRef = async (
    change: LocalChangeAddress,
    number: number,
    display?: LocalChangeId["display"],
  ): Promise<WireRef | undefined> => {
    const named = siblingChangeId(
      change,
      number,
      display ?? { owner: change.provider, repo: change.name },
    );
    if (named === undefined) return undefined;
    if (display === undefined) {
      try {
        const resolved = await changeDispatch.resolveLocator(named.locator);
        if ("id" in resolved && resolved.id.kind === "local") return wire(resolved.id);
      } catch {
        // Named as below.
      }
    }
    return wire(named);
  };
  /** Local change `id` as a change route reads it, its writes run in the change's lane. */
  const laneRouteChange = (id: LocalChangeId, session: LocalSession): RouteChange =>
    localRouteChange(id, session, (run) => localSessions.write(session, async () => await run()));
  /**
   * Prunes `provider`'s changes it no longer serves (`pruneRetiredLocalChanges`), skipping any
   * this process owns: after an operation replaced its change, and once at startup.
   */
  const pruneRetired = async (provider: string): Promise<void> => {
    const registration = providers.get(provider);
    if (registration === undefined) return;
    try {
      await pruneRetiredLocalChanges(
        provider,
        registration,
        (change) => owners.holds(changeKey(change)),
        conversations.forget,
      );
    } catch (error) {
      console.error(`purr: ${provider}'s retired changes could not be pruned`, error);
    }
  };
  /**
   * Runs declared operation `name` in the change's lane. What it moved (the change's head, its
   * commits) is served before it answers, so the next read and a mark's head check see it. A
   * change it made in this one's place is answered by its ref, in its answer and its receipt.
   */
  const runDeclared = async (
    session: LocalSession,
    name: string,
    body: unknown,
  ): Promise<LocalWritten> => {
    const run = session.source.declared?.[name];
    if (!run) throw new UnservedOperationError(`POST ${session.change.provider}/${name}`);
    const made = await localSessions.write(session, async () => {
      // An operation its state store reports committed moved the change even though it failed
      // after: what it moved is served first, then it answers as committed.
      // A refusal thrown before the operation's promise is made is the same refusal.
      const ran = await (async () => await run(body))().then(
        (outcome) => ({ outcome }),
        (error: unknown) => {
          if (committedInLocalState(error)) return { error };
          // Refused by the change's state: nothing was written, and the provider says why.
          if (error instanceof OperationRefusedError) {
            throw new BadRequest(error.message, "operation-refused");
          }
          throw error;
        },
      );
      // One that published another change in this one's place leaves nothing here to serve.
      if ("outcome" in ran && ran.outcome?.replacedBy !== undefined) return ran.outcome;
      // One that changed this change in place: served from its new state, and announced.
      try {
        await afterLocalCommit(session, () => localSessions.refresh(session.change));
      } finally {
        eventBroker.publishReviewChanged(session.change);
      }
      if ("error" in ran) throw new CommittedError(session.ledger.revision, ran.error);
      return ran.outcome;
    });
    const committed = session.ledger.revision;
    if (made?.replacedBy === undefined) return { answer: { ok: true }, receipt: { committed } };
    // A replacement: answered with the change it published, built from what it published with
    // nothing read after its commit point. Once the answer is out, windows are told this change
    // moved (an offer of it is read again), its ownership is let go, and what nothing
    // needs of it pruned.
    const replacedBy = await replacementRef(
      session.change,
      made.replacedBy,
      session.change.display,
    );
    const id = session.change;
    const answer: DeclaredOperationAnswer = {
      ok: true,
      ...(replacedBy === undefined ? {} : { replacedBy }),
    };
    return {
      answer,
      receipt: { committed, ...(replacedBy === undefined ? {} : { replacedBy }) },
      afterAnswer: () => {
        eventBroker.publishStatusChanged(id);
        void owners
          .release(changeKey(id))
          .then(() => pruneRetired(id.provider))
          .catch((error: unknown) => {
            console.error(`purr: ${id.locator} could not be let go`, error);
          });
      },
    };
  };
  /** `id`'s current session, entered (`localSessions.enter`) only for as long as it is read. */
  const enteredSession = async (id: LocalChangeId): Promise<LocalSession> => {
    const { session, end } = await localSessions.enter(id);
    end();
    return session;
  };
  /** A local change's tab activity, from its session: no checks and no events of GitHub's. */
  const localActivity = async (id: LocalChangeId): Promise<PrActivityPayload> => {
    const { pr, head } = await enteredSession(id);
    return {
      headOid: head,
      updatedAt: pr.updatedAt,
      title: pr.title,
      prState: WIRE_STATES[pr.state],
      checksOverall: "none",
      events: [],
      ref: wire(id),
    };
  };
  /** A local change's tab identity, from its session. */
  const localIdentity = async (id: LocalChangeId): Promise<PrIdentity> => {
    const { pr, head } = await enteredSession(id);
    return {
      title: pr.title,
      state: WIRE_STATES[pr.state],
      author: pr.author?.login ?? null,
      isDraft: pr.draft ?? false,
      headRefOid: head,
      headRefName: pr.headBranch,
      baseRefName: pr.baseBranch,
      updatedAt: pr.updatedAt,
      asOf: new Date(now()).toISOString(),
      ref: wire(id),
    };
  };
  /**
   * The changes the local providers offer to open, each named by the ref its locator resolves to.
   * A provider whose offers cannot be read offers none, and the landing page still opens.
   */
  const localChangeOffers = async (): Promise<LocalChangeOfferPayload[]> => {
    const listed = await Promise.all(
      [...providers].map(async ([provider, registration]) => {
        try {
          const offers = (await registration.offers?.()) ?? [];
          return await Promise.all(
            offers.map(async ({ name, number, title, tour, scenario }) => {
              const locator = localLocator({ provider, name, number });
              if (locator === undefined) return [];
              const resolved = await changeDispatch.resolveLocator(locator);
              return "id" in resolved && resolved.id.kind === "local"
                ? [{ ref: wire(resolved.id), title, tour, ...(scenario ? { scenario } : {}) }]
                : [];
            }),
          );
        } catch (error) {
          console.error(`purr: ${provider}'s offered changes could not be read`, error);
          return [];
        }
      }),
    );
    return listed.flat(2);
  };
  /**
   * A local change's write operation outcome (`GET …/review/ops/<id>?epoch=<n>`, the id and epoch
   * from `url` and the route's `params`): from the ledger this process holds for the change, if
   * any, and what the change's files record: its provider state's receipts, a change published in
   * its place by the operation (`localStateReceipt`, answered with that change's ref,
   * `replacementRef`), and, with no ledger held, its review state's receipts. The same whether or
   * not its provider still serves it.
   */
  const localOperationStatus = async (
    change: LocalChangeAddress,
    url: URL,
    params: readonly string[],
  ): Promise<OperationStatus> => {
    const opId = decodeURIComponent(params[1] ?? "");
    const ledger = owners.getChange(change);
    const status = operationStatus<StoredLocalOutcome>(
      ledger,
      changeKey(change),
      opId,
      url.searchParams.get("epoch"),
      () => {
        const local = localStateReceipt(change.provider, change.name, change.number, opId);
        if (local?.outcome === "refused") return { status: "refused" };
        if (local?.outcome === "committed") {
          const receipt = { committed: ledger?.revision ?? 0 };
          return local.replacedBy === undefined
            ? { status: "committed", receipt }
            : { status: "committed", receipt, replacedBy: local.replacedBy };
        }
        if (ledger !== undefined) return undefined;
        const recent = store
          .loadFile(localChangeFiles(change.provider, change.name, change.number).state)
          .recentOps?.find((op) => op.id === opId)?.committed;
        return recent === undefined
          ? undefined
          : { status: "committed", receipt: { committed: recent } };
      },
    );
    if (!("replacedBy" in status)) return status;
    const { replacedBy, ...committed } = status;
    const ref = await replacementRef(change, replacedBy);
    return ref === undefined
      ? committed
      : { ...committed, receipt: { ...committed.receipt, replacedBy: ref } };
  };
  /**
   * A repo read of the change's own repository, in its session's clone (both methods): read by
   * the local session's own producers, with no account.
   */
  const repoRoute: LocalServe = {
    read: async ({ req, res, url, id, body, params, session }) =>
      await serveRepoRead(res, url, req.method, body, {
        ...scopedRepoRead(params, id.display),
        select: async () => session.dir,
        change: id,
        producer: () => session,
        ensureHistory: null,
        rawCache: IMMUTABLE_BYTES_CACHE,
      }),
  };
  /**
   * One note edited (`PATCH`) or removed (`DELETE`), written in the change's lane
   * (`laneRouteChange`), on the admitted session.
   */
  const noteRoute: LocalServe = {
    read: async ({ req, id, body, params, session }) =>
      await noteIdRoute(req.method, laneRouteChange(id, session), params, body),
  };
  /** A local change's conversations, reached through this process's ownership of it. */
  const conversationOwner = (id: LocalChangeId): ConversationOwner => {
    const ledger = owners.getChange(id);
    const stands = (): boolean => ledger !== undefined && owners.getChange(id) === ledger;
    return {
      saved: { change: id.locator, account: null },
      stands,
      hold: () => () => {},
      about: conversations.about(describe(id).capabilities, async () => {
        if (!stands()) throw new NotOwnerError(id);
        const session = await localSessions.open(id);
        return {
          id,
          session,
          review: () => fromProvider(id.provider, () => localReviewPayload(session)),
          artifactRead: (commit) => localHost.artifactRead({ id, session }, commit),
        };
      }),
    };
  };
  /** The routes a local change is served through the local path. */
  const localHandlers: LocalHandlers = {
    ...localAiHandlers(conversations.handlers, localHost, conversationOwner),

    "GET review/ops/:id": {
      serve: {
        unadmitted: async ({ url, id, params }) => localOperationStatus(id, url, params),
      },
      // A write whose answer was lost settles even once its change is no longer served.
      unserved: async ({ url, address, params }) => localOperationStatus(address, url, params),
    },

    // "Recover now": an ownership a write left unresolved is released and the change acquired
    // again, which recovers it. Released before the request is admitted: the write that left it
    // unresolved has answered, so nothing admitted is left for the release to wait on.
    "POST recover": {
      serve: {
        before: async (id) => {
          const held = owners.getChange(id);
          if (held && localSessions.needsRecovery(held)) await owners.release(held.key);
        },
        read: async ({ session: { ledger } }) => ({
          stamp: { epoch: ledger.epoch, revision: ledger.revision },
        }),
      },
    },

    // An operation the change's provider declares (`<provider>/<name>`), run in the change's lane.
    "POST :provider/:operation": {
      serve: { declared: true },
    },

    // Classified only: nothing of a local change is read as anyone.
    "POST asset-urls": {
      serve: {
        unadmitted: async ({ req, body }): Promise<AssetUrlsPayload> => {
          const asked = asAssetUrlsBody(body);
          return { urls: asked.urls.map((text) => accountFreeAssetUrl(text, req.headers.host)) };
        },
      },
    },

    "GET artifact-frame/:token": {
      serve: {
        read: async ({ res, id, params }) => {
          const named = frameTokens.redeem(params[1] ?? "");
          const change = changeKey(id);
          if (
            named === null ||
            named.change !== change ||
            named.incarnation !== LOCAL_FRAME_INCARNATION
          ) {
            return sendJson(res, 404, { error: "no such artifact preview" });
          }
          answerArtifactFrame(res, change, named);
        },
      },
    },

    "GET repo/:owner/:repo/*": { serve: repoRoute },
    "POST repo/:owner/:repo/*": { serve: repoRoute },

    "PATCH notes/:id": { serve: noteRoute },
    "DELETE notes/:id": { serve: noteRoute },

    "GET line-history": {
      serve: {
        read: async ({ res, url, id, session, snapshot }) =>
          await lineHistoryRoute(res, url, null, id, laneRouteChange(id, session), snapshot),
      },
    },

    "POST artifacts/search": {
      serve: {
        unadmitted: async ({ res, id, body }): Promise<ArtifactSearchPayload> =>
          await searchHeldArtifacts(id, body, requestSignal(res)),
      },
    },

    "GET session": {
      serve: { read: async ({ session, mode }) => localSessionPayload(session, mode) },
    },

    "POST highlight/snippets": {
      serve: {
        change: (_entry, _url, body, _scopes, opts): Promise<HighlightSnippetsPayload> =>
          repoRead.highlightSnippetsRoute(body, opts?.signal),
      },
    },

    "POST reviewed": {
      serve: {
        write: async (session, body) => {
          const { path, commit, reviewed, expectedHead, mode } = asReviewedBody(body);
          const { response, committed } = await prefetchedReviewWrite(
            session,
            {
              scope: commit ?? HEAD_SCOPE,
              expectedHead,
              changes: [],
              files: [{ path, reviewed }],
              mode,
            },
            () => localSessions.fresh(session.change),
          );
          return { answer: reviewedAnswer(response, path, false), receipt: { committed } };
        },
      },
    },

    "POST reviewed/bulk": {
      serve: {
        write: async (session, body) => {
          const { paths, commit, reviewed, expectedHead, mode } = asReviewedBulkBody(body);
          const { response, committed } = await prefetchedReviewWrite(
            session,
            {
              scope: commit ?? HEAD_SCOPE,
              expectedHead,
              changes: [],
              files: paths.map((path) => ({ path, reviewed })),
              mode,
            },
            () => localSessions.fresh(session.change),
          );
          return { answer: reviewedBulkAnswer(response, false), receipt: { committed } };
        },
      },
    },

    "POST review/undo": {
      serve: {
        write: async (session, body) => {
          const { transactionId, mode } = asUndoBody(body);
          const { headChanges: _headChanges, ...outcome } = await undoReviewWrite(
            session,
            transactionId,
            mode,
            () => localSessions.fresh(session.change),
          );
          const answer: UndoResult = outcome;
          return { answer, receipt: { committed: outcome.committed } };
        },
      },
    },

    "GET review": {
      serve: {
        read: ({ id, session }) => fromProvider(id.provider, () => localReviewPayload(session)),
      },
    },

    "POST review/comments": {
      serve: {
        write: async (session, body) => {
          const comment = asReviewCommentBody(body);
          const ops = session.source.operations;
          // The change's lane serializes its writes: its pending review needs no lock of its own.
          // The head the comment lands on is the change's as it stands once the comment's turn
          // comes, an operation queued ahead of it included (`fresh`).
          await localSessions.write(
            session,
            async (live) => {
              const { mode, anchorCommit, input } = await preparedComment(live, comment);
              if (mode === "single") {
                await postSingleComment(() => ops.postComment(anchorCommit ?? live.pr.head, input));
              } else {
                const at =
                  anchorCommit !== null && input.subjectType === "LINE" ? anchorCommit : null;
                // Joining an existing review at an earlier commit takes single lines only; starting
                // one there takes ranges too.
                if (at !== null && (await ops.pendingReview()) !== null) {
                  requireJoinableAtCommit(input);
                }
                // Starting the review when there is none and adding the comment: one provider write.
                await session.source.reviewWrites.addComment(input, at);
              }
            },
            { fresh: true },
          );
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "PATCH review/comments": {
      serve: {
        write: async (session, body) => {
          const { id, body: text, base } = asCommentEditBody(body);
          const ops = session.source.operations;
          await localSessions.write(session, async () => {
            await refuseStaleComment(ops, "review-comment", id, base);
            await ops.editComment(id, text);
          });
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "DELETE review/comments": {
      serve: {
        write: async (session, body) => {
          const { id } = asCommentDeleteBody(body);
          await localSessions.write(session, () => session.source.operations.deleteComment(id));
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/replies": {
      serve: {
        write: async (session, body) => {
          const { threadId, body: text } = asThreadReplyBody(body);
          await localSessions.write(session, () => session.source.operations.reply(threadId, text));
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/resolve": {
      serve: {
        write: async (session, body) => {
          const { threadId } = asThreadBody(body);
          await localSessions.write(session, () =>
            session.source.operations.resolveThread(threadId),
          );
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/unresolve": {
      serve: {
        write: async (session, body) => {
          const { threadId } = asThreadBody(body);
          await localSessions.write(session, () =>
            session.source.operations.unresolveThread(threadId),
          );
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/reactions": {
      serve: {
        write: async (session, body) => {
          const { subjectId, content, remove } = asReactionBody(body);
          await localSessions.write(session, () =>
            session.source.operations.react(subjectId, content, !remove),
          );
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/body": {
      serve: {
        write: async (session, body) => {
          const text = asReviewBodyBody(body).body ?? "";
          await localSessions.write(session, async () => {
            try {
              await session.source.reviewWrites.setPendingBody(text);
            } catch (error) {
              // Persistence here is best-effort: the submit route passes the body along anyway.
              if (!(error instanceof ReviewBodyRefusedError)) throw error;
            }
          });
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/submit": {
      serve: {
        write: async (session, body) => {
          const { event, body: text } = asSubmitBody(body);
          const ops = session.source.operations;
          // The change made current first (`fresh`): a session that cannot be refuses the submit
          // before anything is posted, and the anchor below moves on the session served now.
          const { result, ack } = await localSessions.write(
            session,
            async (live) => {
              const blocked = eventBlockedReason(
                await ops.viewer(),
                live.pr.author?.login,
                event,
                live.pr.author?.isBot,
              );
              if (blocked !== null) throw new BadRequest(blocked);
              // Submitting with no pending review (a plain Approve) still goes through one: one
              // provider write either way.
              const submitted = await session.source.reviewWrites
                .submitPending(event, text)
                .catch((error: unknown) => {
                  if (error instanceof EmptyReviewError) throw new BadRequest(error.message);
                  throw error;
                });
              const at = localAck(session);
              // The review just submitted is the viewer's last one now: the anchor moves with it.
              await afterLocalCommit(session, async () => {
                if (await review.rereadLastReview(live)) {
                  eventBroker.publishLastReviewChanged(live.change, {
                    anchor: live.lastReview?.anchor ?? null,
                  });
                }
              });
              return { result: submitted, ack: at };
            },
            { fresh: true },
          );
          // Other tabs of the change read it again.
          eventBroker.publishReviewChanged(session.change);
          const receipt = {
            committed: session.ledger.revision,
            ack: { epoch: processEpoch, revision: ack },
          };
          const answer: SubmitResult = {
            state: result.state,
            ...(result.url === undefined ? {} : { url: result.url }),
            receipt,
          };
          return { answer, receipt };
        },
      },
    },

    "DELETE review": {
      serve: {
        write: async (session) => {
          await localSessions.write(session, () => session.source.reviewWrites.discardPending());
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "POST review/conversation": {
      serve: {
        write: async (session, body) => {
          const { body: text } = asConversationBody(body);
          await localSessions.write(session, () =>
            session.source.operations.postConversationComment(text),
          );
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "PATCH review/conversation": {
      serve: {
        write: async (session, body) => {
          const { id, body: text, base } = asCommentEditBody(body);
          const ops = session.source.operations;
          await localSessions.write(session, async () => {
            await refuseStaleComment(ops, "conversation", id, base);
            await ops.editConversationComment(id, text);
          });
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "DELETE review/conversation": {
      serve: {
        write: async (session, body) => {
          const { id } = asCommentDeleteBody(body);
          await localSessions.write(session, () =>
            session.source.operations.deleteConversationComment(id),
          );
          return acknowledgeLocalWrite(session);
        },
      },
    },

    "GET review/description": {
      serve: {
        read: async ({ id, session }): Promise<DescriptionPayload> => {
          const { epoch, revision } = session.ledger;
          const text = await fromProvider(id.provider, () =>
            session.source.operations.description(),
          );
          return { body: text, stamp: { epoch, revision } };
        },
      },
    },

    // An edit made from a description that has changed since is refused with the current one,
    // as GitHub's is: checked in the change's lane, so no write of its own lands in between.
    "PATCH review/description": {
      serve: {
        write: async (session, body) => {
          const { body: text, base } = asDescriptionBody(body);
          const ops = session.source.operations;
          await localSessions.write(session, async () => {
            const current = await ops.description();
            if (
              base !== undefined &&
              normalizeLineEndings(current) !== normalizeLineEndings(base)
            ) {
              const { epoch, revision } = session.ledger;
              throw new DescriptionConflictError(current, { epoch, revision });
            }
            await ops.setDescription(text);
            await readBack(session.change);
          });
          eventBroker.publishReviewChanged(session.change);
          const stamp = { epoch: session.ledger.epoch, revision: session.ledger.revision };
          const answer: DescriptionPatchResult = { ok: true, body: text, stamp };
          return { answer, receipt: { committed: stamp.revision } };
        },
      },
    },

    // A refresh reads the change again through its provider, in its lane behind its writes,
    // and answers the session it rebuilt, as GitHub's refresh does. Once a release of the
    // ownership it was admitted on begins, its answer is refused (`NotOwnerError`), never served
    // by acquiring the change again.
    "POST refresh": {
      serve: {
        read: async ({ id, session, mode }) => {
          await fromProvider(id.provider, () =>
            localSessions.write(session, () => localSessions.refresh(id)),
          );
          // Released while it read: the rebuilt session was never installed, and there is no other.
          if (session.ledger.closing) throw new NotOwnerError(id);
          // Every window of the change learns it is served from another snapshot now.
          eventBroker.publishSnapshotChanged(id, { snapshotId: session.ledger.session.snapshotId });
          eventBroker.publishReviewChanged(id);
          return localSessionPayload(session, mode);
        },
      },
    },

    "GET checks": {
      serve: {
        read: async ({ session }) =>
          checksAnswer(
            session.ledger.session,
            sessionChecks(session.ledger.session),
            describe(session.change).capabilities,
          ),
      },
    },

    // A mark checks the head it was made at: its turn in the lane starts by making the change's
    // session current (`fresh`).
    "POST marks/batch": {
      serve: {
        write: async (session, body) =>
          markWritten(
            await prefetchedReviewWrite(session, reviewWriteOfBatch(asMarkBatchBody(body)), () =>
              localSessions.fresh(session.change),
            ),
          ),
      },
    },

    "POST marks": {
      serve: {
        write: async (session, body) =>
          markWritten(
            await prefetchedReviewWrite(
              session,
              reviewWriteOfBatch(batchOfMark(asMarkBody(body))),
              () => localSessions.fresh(session.change),
            ),
          ),
      },
    },
  };
  /**
   * Serves a local change's route from its own session: nothing here chooses an identity or takes
   * a lease. Every route but an unadmitted one runs on the session `localSessions.enter` admits,
   * which a release waits for, made current under that admission. A write registers its
   * operation id (`?op=&epoch=`) on the ledger this process holds before the change is entered
   * (`registerOperation`, as a GitHub write's is), and runs in the change's lane.
   */
  const serveLocal = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    id: LocalChangeId,
    { key, params }: ChangeRouted,
    serve: LocalServe,
    early: EarlyBody | null,
    mode: WhitespaceMode,
    snapshot: RouteSnapshot,
  ): Promise<void> => {
    if (early !== null && "error" in early) throw early.error;
    const body = early !== null ? early.body : carriesBody(req.method) ? await readBody(req) : null;
    const request: LocalRequest = {
      req,
      res,
      url,
      id,
      params,
      body,
      mode,
      snapshot: snapshot.asked,
    };
    if ("unadmitted" in serve) return answerRoute(res, await serve.unadmitted(request));
    if ("declared" in serve) {
      const [tail = "", provider, name = ""] = params;
      const declares = changeDispatch.registrationOf(id).declares ?? [];
      if (provider !== id.provider || !declares.includes(name)) {
        throw new UnservedOperationError(`${req.method} ${tail}`);
      }
      return await writeLocal(res, url, id, (session) => runDeclared(session, name, body));
    }
    if ("write" in serve)
      return await writeLocal(res, url, id, (session) => serve.write(session, body));
    if ("before" in serve && serve.before !== undefined) await serve.before(id);
    const { session, end } = await localSessions.enter(id);
    // The snapshot serving the change once the route ran: none to serve once a release began.
    const serving = (): string => {
      if (session.ledger.closing) throw new NotOwnerError(id);
      return session.ledger.session.snapshotId;
    };
    try {
      requireSnapshot(snapshot.bound, () => session.snapshotId);
      let answer: unknown;
      try {
        answer =
          "read" in serve
            ? await serve.read({ ...request, session })
            : await serve.change(
                laneRouteChange(id, session),
                url,
                body,
                await localHost.prepareScopes(id, session, url, body, key),
                { signal: requestSignal(res) },
              );
      } catch (error) {
        requireSnapshot(snapshot.bound, serving);
        throw error;
      }
      requireSnapshot(snapshot.bound, serving);
      return answerRoute(res, answer);
    } finally {
      end();
    }
  };
  /**
   * Runs `run`, a local change's write, under its operation id: registered on the ledger this
   * process holds for the change (a retry after a lost answer is answered from the registry,
   * not run again), then on the session the change is entered with, until it settles.
   */
  const writeLocal = async (
    res: ServerResponse,
    url: URL,
    id: LocalChangeId,
    run: (session: LocalSession) => Promise<LocalWritten>,
  ): Promise<void> => {
    const opId = url.searchParams.get("op");
    const epochParam = url.searchParams.get("epoch");
    const op =
      opId !== null && epochParam !== null
        ? registerOperation(res, owners.getChange(id), opId, epochParam)
        : undefined;
    if (op === null) return;
    // Refused explicitly, never by a sweep of ids left pending: a write left unresolved on disk
    // keeps its id pending on purpose (`settleOperation`).
    let admitted: AdmittedLocalSession;
    try {
      admitted = await localSessions.enter(id);
    } catch (error) {
      op?.ops.refuse(op.id);
      throw error;
    }
    const { session, end } = admitted;
    try {
      if (op !== undefined && session.ledger !== op.ledger) {
        // The ownership the id was registered under ended before the write was admitted.
        op.ops.refuse(op.id);
        return sendStaleEpoch(res, session.ledger.epoch);
      }
      // The operation id settles on the write's own outcome (a `CommittedError` included),
      // before a provider's failure is attributed to it.
      const { answer, afterAnswer } = await fromProvider(id.provider, () =>
        settleOperation(op, { session }, carriedReceipt, () =>
          storeCommitted(session, () => run(session)),
        ),
      );
      sendJson(res, 200, answer);
      afterAnswer?.();
    } finally {
      end();
    }
  };
  const serve: LocalChanges["serve"] = async (request, routed, id) => {
    const { req, res, url, tail } = request;
    // The whitespace mode a local session read or refresh answers in: the request's, as it came.
    const mode = currentWhitespaceMode();
    const { capabilities } = describe(id);
    const snapshot = admitRoute(url, id, routed, capabilities);
    const reading = readEarly(req, routed, capabilities);
    const early = reading && (await reading);
    const neutral = services.handlers[routed.key];
    const serving = neutral ? { change: neutral } : localHandlers[routed.key]?.serve;
    // Not served on a local change: its session tells the client not to offer it.
    if (!serving) throw new UnservedOperationError(`${req.method} ${tail}`);
    return await serveLocal(req, res, url, id, routed, serving, early, mode, snapshot);
  };

  const serveUnserved: LocalChanges["serveUnserved"] = async ({ res, url }, routed, address) => {
    const unserved = localHandlers[routed.key]?.unserved;
    if (!unserved) throw new Error(`${routed.key} answers no change its provider does not serve`);
    return answerRoute(res, await unserved({ url, address, params: routed.params }));
  };

  return {
    handlers: localHandlers,
    serve,
    serveUnserved,
    open: (id) => localSessions.open(id),
    describe,
    activity: localActivity,
    identity: localIdentity,
    offers: localChangeOffers,
    needsRecovery: (ledger) => localSessions.needsRecovery(ledger),
    start: () => {
      for (const provider of providers.keys()) void pruneRetired(provider);
    },
    // Nothing of its own to stop: what it listens to is let go with the server's scope, and the
    // changes it holds are released with every other (`PrOwners.closeAll`).
    close: async () => {},
  };
};
