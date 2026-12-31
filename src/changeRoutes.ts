// The routes on a change: what each one is (what it needs, what is checked of it, and the order
// it is tried in), and the types of the handlers that serve them. Who serves a route is in the
// handler tables a server gives (`NeutralHandlers`, `GitHubHandlers`, `LocalHandlers`). Nothing
// here reads the server, so a module of handlers can be written against this one alone.

import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  CommitView,
  ProviderCapabilities,
  ProviderCapability,
  WhitespaceMode,
  WriteReceipt,
} from "@purr/api-types";
import type { Account, Lease } from "./account/account.ts";
import type { RelationContext } from "./artifacts/summaries.ts";
import type { CacheAccount } from "./cache.ts";
import type { GitHub } from "./github.ts";
import type { BindingIncarnation, IdentityContext } from "./identityContexts.ts";
import type { OperationRegistry } from "./operations.ts";
import type {
  ChangeId,
  ChangeRef,
  LocalChangeAddress,
  LocalChangeId,
} from "./providers/dispatch.ts";
import type { ChangeOperations } from "./providers/operations.ts";
import type { LocalSession, Session } from "./review.ts";
import { BadRequest } from "./scope.ts";
import type { ResolvedScope, ScopeDeps } from "./scopeResolver.ts";
import type { PrRef, SessionEntry } from "./sessions.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Thrown when a request carries an out-of-date snapshot id; mapped to HTTP 409 { code: "snapshot-changed", snapshotId }. */
export class SnapshotChangedError extends Error {
  readonly snapshotId: string;
  constructor(snapshotId: string, message = "snapshot changed") {
    super(message);
    this.name = "SnapshotChangedError";
    this.snapshotId = snapshotId;
  }
}

/**
 * Every place a request can name a scope (design 2026-09-29 §3). A route
 * declares which of these it takes (`ROUTE_SCOPES`); the request step
 * resolves exactly those, so a revision or commit parameter of another
 * route (a line map's `from`/`to`) is never read as a scope. A reviewed
 * toggle's `commit` is the scope the check is written in.
 */
export type ScopeParam =
  | "query.commit"
  | "query.scope"
  | "query.since"
  | "query.from+to"
  | "body.scope"
  | "body.commit";

/** What the request step hands a route: its declared scopes, resolved. */
export interface RequestScopes {
  declared: readonly ScopeParam[];
  resolved: Partial<Record<ScopeParam, ResolvedScope>>;
  raw: Partial<Record<ScopeParam, string>>;
}

type PrRouteHandler = (
  entry: SessionEntry,
  ref: PrRef,
  url: URL,
  body: unknown,
  scopes: RequestScopes,
  op: { ops: OperationRegistry; id: string } | undefined,
  req: IncomingMessage,
  gh?: GitHub,
  lease?: Lease,
  opts?: {
    rebuilt?: boolean;
    signal?: AbortSignal;
    /** The identity the request resolved, once, at its entry. */
    served?: IdentityContext;
  },
) => unknown;

/** What an artifact route reads a change through, and judges it against. */
export interface ArtifactRead {
  /** Its provider's operations. */
  readonly ops: ChangeOperations;
  /**
   * The account serving it, whose change while it reads keeps what it read out of the cache; none
   * for a change that needs none, cached whatever becomes of any account.
   */
  readonly account: CacheAccount | undefined;
  readonly ctx: RelationContext;
}

/**
 * What a neutral handler needs to know about where its change comes from: the one way it reaches
 * a host. Each provider that serves changes gives its own.
 */
export interface ChangeHost {
  /** What `session`'s since and commit scopes resolve with; none where resolving needs no identity. */
  scopeDeps(session: Session): ScopeDeps | undefined;
  /**
   * What every request on a change needs before its handler reads it (`route` names the scope
   * parameters it takes): `session` reconciled with its clone, and every scope and revision the
   * request names resolved.
   */
  prepareScopes(
    change: ChangeRef,
    session: Session,
    url: URL,
    body: unknown,
    route: string,
  ): Promise<RequestScopes>;
  /** Has the history a clone of `session`'s lacks downloaded, when it is read on demand. */
  ensureHistory(session: Session): void;
  /**
   * How `change`'s artifacts are read, and judged with `commit` as C: always the displayed
   * review's commit (spec §5.2), the scope's or the session's head, never the host's live head,
   * which is only the upstream head a version can be newer than.
   */
  artifactRead(change: Pick<RouteChange, "id" | "session">, commit: string): ArtifactRead;
  /**
   * The binding incarnation preview tokens carry (`LOCAL_FRAME_INCARNATION` where changes have no
   * bindings); throws `BindingGoneError` when `change` has none now.
   */
  previewIncarnation(change: ChangeRef): BindingIncarnation["incarnation"];
}

/** The change a change route serves, as either provider's path opened it. */
export interface RouteChange {
  /** The change, as events and caches name it. */
  readonly id: ChangeRef;
  /** What its rows show as its owner and repository: display only, never a key. */
  readonly display: { readonly owner: string; readonly repo: string };
  readonly session: Session;
  /** The commit views its session serves (GitHub's entry keeps them; a local change computes them). */
  commitViews(mode: WhitespaceMode): Promise<CommitView[]>;
  /**
   * Runs `run`, a write of purr's own state of the change (a note), as the change's writes run:
   * a local change's in its write lane, behind its recovery barrier (`localSessions.write`); a
   * GitHub PR's in its review write lane (`serialized`), which every session of the PR shares.
   */
  write<T>(run: () => T | Promise<T>): Promise<T>;
  /** The host it is served from, or the provider that needs none. */
  readonly host: ChangeHost;
}

/**
 * A route any change is served through, whichever provider serves it: it reads or writes purr's
 * own work on the change's session and clone, or reads through the change's host
 * (`RouteChange.host`), never a provider of its own choosing.
 */
export type ChangeHandle = (
  change: RouteChange,
  url: URL,
  body: unknown,
  scopes: RequestScopes,
  opts: { signal?: AbortSignal },
) => unknown;

/** What a GitHub route served on its request is given, once the PR's identity is resolved. */
export interface GitHubRequest {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly ref: PrRef;
  /** The route's match on its tail: the tail, then what its pattern captured. */
  readonly params: readonly string[];
  readonly body: unknown;
  /** The identity the request resolved; refused when it resolved none. */
  readonly served: () => IdentityContext;
  /** A scoped read's binding incarnation, as it stood when the read was admitted. */
  readonly scopedRead: BindingIncarnation | null;
  /** Refuses a raw read whose `?incarnation=` is not its binding's live one. */
  readonly checkRawIncarnation: () => void;
  /** The PR's session, opened, tracked and admitted until the response ends. */
  readonly openSession: () => Promise<SessionEntry>;
  /** The lease a leased route (`ChangeRouteEntry.lease`) was admitted under. */
  readonly admission: { lease: Lease; github: GitHub } | undefined;
  /** Answers the asset at `target` read as `as`. */
  readonly answerAsset: (target: URL, as: Account, cacheControl: string) => Promise<void>;
  /** Stamps the answer with `account`'s revision. */
  readonly stamp: (account: Account) => void;
  /** The snapshot the request was made against (`RouteSnapshot.asked`). */
  readonly snapshot: string | null;
}

/** What a local change's route is given: its request, its change, and how it is read. */
export interface LocalRequest {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly id: LocalChangeId;
  /** The route's match on its tail: the tail, then what its pattern captured. */
  readonly params: readonly string[];
  readonly body: unknown;
  /** The whitespace mode a session read or a refresh answers in: the request's, as it came. */
  readonly mode: WhitespaceMode;
  /** The snapshot the request was made against (`RouteSnapshot.asked`). */
  readonly snapshot: string | null;
}

/**
 * The snapshot a request on a snapshot-binding route was made against (`?snapshot=`), as the
 * entry reads it: `asked` on every such route, null when the request named none; `bound` the
 * same where its provider's path checks it around the route (`SNAPSHOT_BOUND_ROUTES`), null
 * where the route binds its own way (a stream, bytes) and checks `asked` itself.
 */
export interface RouteSnapshot {
  readonly asked: string | null;
  readonly bound: string | null;
}

/**
 * Refuses a request made against snapshot `asked` once the change is served from another
 * (`current`; none once its session is gone): the one check of a snapshot-bound request, on every
 * provider's path. A request that named none is never refused, and `current` never read.
 */
export const requireSnapshot = (asked: string | null, current: () => string | undefined): void => {
  if (asked === null) return;
  const served = current();
  if (served !== asked) throw new SnapshotChangedError(served ?? "");
};

/** A local write's response, and the receipt its operation id records. */
export type LocalWritten = {
  answer: unknown;
  receipt: WriteReceipt;
  /** What runs once the answer is out, bearing on nothing it says (a replacement's settlement). */
  afterAnswer?: () => void;
};

/** How GitHub's path serves a route, once the PR's identity is resolved. */
export type GitHubServe =
  /** On the PR's session, opened and admitted for the request. */
  | { readonly session: PrRouteHandler }
  /** The route any change is served through, on the PR's session. */
  | { readonly change: ChangeHandle }
  /** On the request itself: the route opens nothing unless it asks (`GitHubRequest.openSession`). */
  | { readonly direct: (request: GitHubRequest) => Promise<void> };

/** How a local change's path serves a route. Every one but `unadmitted` runs admitted. */
export type LocalServe =
  /** The route any change is served through, on the change's session. */
  | { readonly change: ChangeHandle }
  /**
   * On the admitted session: a read, a refresh, or a write of purr's own state of the change
   * through its lane (`laneRouteChange`); `before` runs before it is admitted.
   */
  | {
      readonly read: (request: LocalRequest & { session: LocalSession }) => Promise<unknown>;
      readonly before?: (id: LocalChangeId) => Promise<void>;
    }
  /** A write, under its operation id, in the change's lane. */
  | { readonly write: (session: LocalSession, body: unknown) => Promise<LocalWritten> }
  /** The operation the tail names, when the change's provider declares it. */
  | { readonly declared: true }
  /** Answered from the change's ownership records alone: nothing is acquired or admitted. */
  | { readonly unadmitted: (request: LocalRequest) => Promise<unknown> };

/** What a route's body can ask for that only some providers offer, read from the body alone. */
interface BodyNeed {
  readonly capability: ProviderCapability;
  readonly asked: (body: unknown) => boolean;
}

/**
 * What a change's session or ref says that keeps the client from offering a route no capability
 * gates: its status is polled (`statusPolled`), it has a connection an outbox entry waits on
 * (`connection`), or it needs an account (`needsAccount`).
 */
export type OfferedWhen = "polled" | "connected" | "account";

/** The names of the local providers a running server registered. */
export interface RegisteredProviders {
  has(name: string): boolean;
}

/**
 * One route on a change: what it needs, what kind of request it is, and how each provider's path
 * serves it. The first two are the route's own (`ChangeRouteMeta`, held in `CHANGE_ROUTES`); who
 * serves it is in the handler tables.
 */
interface ChangeRouteEntry {
  /**
   * The capabilities it exists only with: for a change whose provider lacks one, it answers 404
   * `unsupported` before anything is resolved, read, opened or asked of any provider. A change is
   * advertised a capability only where every route needing it is served (`localCapabilities`).
   */
  readonly needs?: readonly ProviderCapability[];
  /** What its body can ask for beyond `needs` (a review-mode comment, an enqueue). */
  readonly bodyNeeds?: BodyNeed;
  /**
   * Checks the request against the change it names, from the change's id and the route's match
   * alone: a request it refuses is answered before anything is acquired, opened or admitted.
   */
  readonly validate?: (id: ChangeId, params: readonly string[]) => void;
  /**
   * A PR mutation, admitted only as the PR's bound identity: `"github"` posts to GitHub (a
   * re-routed or guessed tab asks once first), `"purr"` changes only purr's own state.
   */
  readonly mutation?: "github" | "purr";
  /** A review write: registered under its operation id (`?op=&epoch=`) and admitted on its ledger. */
  readonly write?: true;
  /**
   * A scoped read: served on a GitHub PR by its binding as it stands (`incarnationOf`), never by
   * resolving one; one with none is refused (`BindingGoneError`).
   */
  readonly scopedRead?: true;
  /**
   * Opening the session for it starts no refresh of a stale viewer state, which asks GitHub: it
   * is a read made as a query is typed or its results are gone through. The next other read of
   * the PR starts one, as does the poller.
   */
  readonly quiet?: true;
  /** Admitted under a lease of the PR's identity once its body is read, though no PR write. */
  readonly lease?: true;
  /** Answered whatever identity the request resolves, from ownership records alone. */
  readonly identityFree?: true;
  /** For a route a local change is not served that no capability gates: what hides it. */
  readonly offeredWhen?: OfferedWhen;
  /**
   * A pattern route's match on a tail: the tail, then its captures; null when it does not match.
   * `providers` are the running server's registered local providers.
   */
  readonly match?: (tail: string, providers: RegisteredProviders) => readonly string[] | null;
  readonly github?: GitHubServe;
  readonly local?: LocalServe;
  /**
   * Served on a registered local provider's change it does not serve now, from the change's
   * records alone (its address, never a handle, session or display): a route without it answers
   * such a change's refusal.
   */
  readonly unserved?: (request: UnservedRequest) => Promise<unknown>;
}

/** A request on a registered local provider's change it does not serve (`ChangeRouteEntry.unserved`). */
export interface UnservedRequest {
  readonly url: URL;
  readonly address: LocalChangeAddress;
  readonly params: readonly string[];
}

/** What a route is, without how anyone serves it. */
export type ChangeRouteMeta = Omit<ChangeRouteEntry, "github" | "local" | "unserved">;

/** `GET /api/pr/<change>/asset/:token`: an asset read through a URL minted for the PR. */
const ASSET_TAIL = /^asset\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;
/** `GET /api/pr/<change>/artifact-frame/:token`: an HTML artifact's sandboxed frame document. */
const ARTIFACT_FRAME_TAIL = /^artifact-frame\/([A-Za-z0-9_.-]{1,2048})$/;
/** An artifact's key, as an artifact content route names it. */
const ARTIFACT_KEY = "([0-9A-Za-z_-]{1,64})";
/** `GET /api/pr/<change>/artifacts/:key/content`: one artifact version's content. */
const ARTIFACT_CONTENT_TAIL = new RegExp(`^artifacts/${ARTIFACT_KEY}/content$`);
/** The same route where it ends a request's path: its handler is given no captures. */
export const ARTIFACT_CONTENT_PATH_END = new RegExp(`/artifacts/${ARTIFACT_KEY}/content$`);
/** `…/repo/:owner/:repo/<tail>`: a repo route's read (`REPOS_TAIL`), scoped to a change. */
const REPO_TAIL = /^repo\/([\w.-]+)\/([\w.-]+)\/(.+)$/;

/**
 * A scoped repo read's repository and route tail, from its `REPO_TAIL` match: refused unless the
 * repository is the change's own (`display`), so a change never reads another repository.
 */
export const scopedRepoRead = (
  [, ownerRaw = "", repoRaw = "", tail = ""]: readonly string[],
  display: { owner: string; repo: string },
): { owner: string; repo: string; tail: string } => {
  const owner = ownerRaw.toLowerCase();
  const repo = repoRaw.toLowerCase();
  if (owner !== display.owner.toLowerCase() || repo !== display.repo.toLowerCase()) {
    throw new BadRequest(`${ownerRaw}/${repoRaw} is not this change's repository`, "repo-mismatch");
  }
  return { owner, repo, tail };
};

/** `GET …/review/ops/<id>`: a write operation's recorded outcome. */
const OP_ID_TAIL = /^review\/ops\/([^/]+)$/;
/** `PATCH`/`DELETE …/notes/<id>`: one note edited or removed. */
const NOTE_ID_TAIL = /^notes\/([^/]+)$/;
/** `POST …/<provider>/<name>`: a local provider's declared operation. */
const DECLARED_TAIL = /^([^/]+)\/([^/]+)$/;
/** `GET /api/pr/<change>/user/:login`: the hovercard read as the PR's identity. */
const USER_TAIL = /^user\/([^/]+)$/;

/** A conversation with a model, by id. */
const AI_TAIL = /^ai\/conversations\/([^/]+)$/;
const AI_SEEN_TAIL = /^ai\/conversations\/([^/]+)\/seen$/;
const AI_TURNS_TAIL = /^ai\/conversations\/([^/]+)\/turns$/;
/** One of its turns. */
const AI_STREAM_TAIL = /^ai\/conversations\/([^/]+)\/turns\/([^/]+)\/stream$/;
const AI_STOP_TAIL = /^ai\/conversations\/([^/]+)\/turns\/([^/]+)\/stop$/;

/** `pattern`'s match on a tail, as a pattern route's `match`. */
const matching =
  (pattern: RegExp) =>
  (tail: string): readonly string[] | null =>
    pattern.exec(tail);

/** The mode a review comment request posts in: a review comment unless it asks for a single one. */
export const commentModeOf = <M>(comment: { readonly mode?: M }): M | "review" =>
  comment.mode ?? "review";

/** A review-mode comment joins a pending review. Read, not validated: the route validates it. */
const COMMENT_BODY_NEEDS: BodyNeed = {
  capability: "batchedReview",
  asked: (body) => isRecord(body) && commentModeOf(body) === "review",
};

/** An enqueue joins a merge queue. */
const MERGE_BODY_NEEDS: BodyNeed = {
  capability: "mergeQueue",
  asked: (body) => isRecord(body) && body.action === "enqueue",
};

/** A repo read of the change's own repository, in its session's clone (both methods). */
const repoRoute: ChangeRouteMeta = {
  match: matching(REPO_TAIL),
  scopedRead: true,
  quiet: true,
  // A local change's repository is the one its id names. A GitHub PR's is where its session
  // opened, which a renamed or transferred repository moved it to: checked once it is open.
  validate: (id, params) => {
    if (id.kind === "local") scopedRepoRead(params, id.display);
  },
};
/** One note edited (`PATCH`) or removed (`DELETE`). */
const noteRoute: ChangeRouteMeta = { match: matching(NOTE_ID_TAIL) };
/** The tab's identity for a PR: read, answered, or its remembered choice forgotten. */
const actingRoute: ChangeRouteMeta = { offeredWhen: "account" };

/**
 * Every route on a change, by `METHOD tail` (a pattern route's key names its captures): what each
 * needs, and what kind of request it is. The one table dispatch (`matchChangeRoute`) and the
 * route census (`changeRouteCensus`) read. Pattern routes are tried in the order written here.
 */
export const CHANGE_ROUTES = {
  // A write operation's recorded outcome, from the change's ownership records.
  "GET review/ops/:id": { match: matching(OP_ID_TAIL), identityFree: true },
  "POST recover": {},
  // Named by a registered provider alone: under any other name the tail is no route.
  "POST :provider/:operation": {
    match: (tail, providers) => {
      const named = DECLARED_TAIL.exec(tail);
      return named !== null && providers.has(named[1] ?? "") ? named : null;
    },
  },
  "POST asset-urls": { scopedRead: true },
  "GET asset/:token": { match: matching(ASSET_TAIL), scopedRead: true, offeredWhen: "account" },
  "GET artifact-frame/:token": {
    needs: ["artifacts"],
    match: matching(ARTIFACT_FRAME_TAIL),
    scopedRead: true,
    offeredWhen: "account",
  },
  "GET repo/:owner/:repo/*": repoRoute,
  "POST repo/:owner/:repo/*": repoRoute,
  // A hovercard read as the PR's identity: never another's, and never once its binding ended.
  "GET user/:login": { match: matching(USER_TAIL), needs: ["people"], scopedRead: true },
  "PATCH notes/:id": noteRoute,
  "DELETE notes/:id": noteRoute,
  "GET line-history": { scopedRead: true },
  // Served by the change's binding as it stands. One that changes something names the account,
  // identity and binding it acts in, or is refused (`admitConversation`).
  "GET ai/conversations": { scopedRead: true },
  "POST ai/conversations": { scopedRead: true },
  "DELETE ai/conversations": { scopedRead: true },
  "POST ai/places": { scopedRead: true },
  "GET ai/walkthrough": { scopedRead: true },
  "GET ai/conversations/:id": { match: matching(AI_TAIL), scopedRead: true },
  "DELETE ai/conversations/:id": { match: matching(AI_TAIL), scopedRead: true },
  "POST ai/conversations/:id/seen": { match: matching(AI_SEEN_TAIL), scopedRead: true },
  "POST ai/conversations/:id/turns": { match: matching(AI_TURNS_TAIL), scopedRead: true },
  "POST ai/conversations/:id/turns/:turn/stop": { match: matching(AI_STOP_TAIL), scopedRead: true },
  "GET ai/conversations/:id/turns/:turn/stream": {
    match: matching(AI_STREAM_TAIL),
    scopedRead: true,
  },
  // A file's bytes at a commit, read as the PR's binding. A change that needs no account reads
  // them through its repo route.
  "GET raw": { scopedRead: true, offeredWhen: "account" },
  // The tab's identity: no session, no clone, no GitHub request beyond loading a newly pinned
  // account's credential (spec §8.2). `PUT` answers (and may remember the answer for the repo
  // or owner, spec §7); `DELETE …/acting/remembered` forgets the remembered choice. Neither is
  // a PR write: nothing posts to GitHub.
  "GET acting": actingRoute,
  "PUT acting": actingRoute,
  "DELETE acting/remembered": actingRoute,
  // An attachment is a PR write (spec §8.3): admitted as the PR's identity, at its revision,
  // and uploaded through its client. It needs no session, only the PR's repo. Not held by a
  // re-route notice: the asset shows only once a comment embedding it posts (and that write
  // asks), the identities are one person, and an upload needs only access to the repo.
  "POST attachments": { needs: ["attachments"], lease: true },
  "GET merge": { needs: ["merge"] },
  "GET merge/operations": { needs: ["merge"] },
  "POST merge/ack": { needs: ["merge"] },
  "GET session": {},
  "GET commit-checks": { needs: ["commitChecks"] },
  "GET diff": {},
  "GET patch": {},
  "GET shape": {},
  "GET same-edits": {},
  "POST diff/bulk": {},
  "GET moves": {},
  "GET moves/compare": {},
  "GET moves/since-review": {},
  "GET moves/since-review/compare": {},
  "GET range": {},
  "GET blame": {},
  "GET linemap": {},
  "GET lines": { quiet: true },
  "GET highlight": { quiet: true },
  "POST highlight/bulk": { quiet: true },
  "POST highlight/snippets": {},
  "GET symbols": {},
  "GET definition": {},
  "GET definitions": { quiet: true },
  "GET rabbit-hole": {},
  "GET history": {},
  "GET blob": {},
  "GET commit": {},
  "GET commit/next": {},
  "GET commit/diff": {},
  "GET search": { quiet: true },
  "POST reviewed": { write: true },
  "POST reviewed/bulk": { write: true },
  "POST review/undo": { write: true },
  "GET sync-status": { needs: ["reviewedFiles"] },
  "GET review": {},
  "POST review/comments": { bodyNeeds: COMMENT_BODY_NEEDS, mutation: "github", write: true },
  "PATCH review/comments": { mutation: "github", write: true },
  "DELETE review/comments": { mutation: "github", write: true },
  "POST review/replies": { mutation: "github", write: true },
  "POST review/resolve": { mutation: "github", write: true },
  "POST review/unresolve": { mutation: "github", write: true },
  "POST review/reactions": { needs: ["reactions"], mutation: "github", write: true },
  "POST review/body": { needs: ["batchedReview"], mutation: "github", write: true },
  "POST review/submit": { needs: ["batchedReview"], mutation: "github", write: true },
  "DELETE review": { needs: ["batchedReview"], mutation: "github", write: true },
  "POST review/conversation": { mutation: "github", write: true },
  "PATCH review/conversation": { mutation: "github", write: true },
  "DELETE review/conversation": { mutation: "github", write: true },
  "PATCH review/reviews": { needs: ["reviewEdits"], mutation: "github", write: true },
  "POST outbox/adopt": { mutation: "github", write: true, offeredWhen: "connected" },
  "POST outbox/discard": { mutation: "purr", write: true, offeredWhen: "connected" },
  "POST outbox/requeue": { mutation: "github", write: true, offeredWhen: "connected" },
  "GET review/description": {},
  "PATCH review/description": { mutation: "github", write: true },
  "POST refresh": {},
  "GET status": { offeredWhen: "polled" },
  "GET checks": {},
  "GET annotations": { needs: ["ciAnnotations"] },
  "GET dependencies": {},
  "GET artifacts": { needs: ["artifacts"] },
  "GET artifacts/newest": { needs: ["artifacts"] },
  // Searches the versions named among those purr holds. Never reaches GitHub, so no provider's
  // path opens the change's session for it: opening a PR's can refresh the viewer's state.
  "POST artifacts/search": { needs: ["artifacts"], scopedRead: true },
  "POST artifacts/load": { needs: ["artifacts"], scopedRead: true },
  "GET artifacts/:key/content": {
    needs: ["artifacts"],
    match: matching(ARTIFACT_CONTENT_TAIL),
    scopedRead: true,
  },
  "GET dependency-insight": {},
  "POST dependency-screen": {},
  "POST merge": { needs: ["merge"], bodyNeeds: MERGE_BODY_NEEDS, mutation: "github" },
  "POST merge/delete-branch": { needs: ["merge"], mutation: "github" },
  "POST merge/enable-auto": { needs: ["merge", "autoMerge"], mutation: "github" },
  "POST merge/disable-auto": { needs: ["merge", "autoMerge"], mutation: "github" },
  "POST merge/dequeue": { needs: ["merge", "mergeQueue"], mutation: "github" },
  "POST merge/update-branch": { needs: ["merge", "updateFromBase"], mutation: "github" },
  "POST merge/rebase-stack": { needs: ["merge", "nativeStacks"], mutation: "github" },
  "POST review/reviewers/request": { needs: ["reviewRequests"], mutation: "github" },
  "POST review/reviewers": { needs: ["reviewRequests"], mutation: "github" },
  "DELETE review/reviewers": { needs: ["reviewRequests"], mutation: "github" },
  "POST review/assignees": { needs: ["assignees"], mutation: "github" },
  "POST review/draft": { needs: ["draftEdits"], mutation: "github" },
  "POST review/state": { needs: ["closeReopen"], mutation: "github" },
  "DELETE review/assignees": { needs: ["assignees"], mutation: "github" },
  "GET mentionable": { needs: ["people"] },
  "GET notes": {},
  "POST notes": {},
  "GET marks": {},
  "POST marks/batch": { write: true },
  "POST marks": { write: true },
} satisfies Readonly<Record<string, ChangeRouteMeta>>;

export type ChangeRouteKey = keyof typeof CHANGE_ROUTES;

/** The routes one handler serves on every provider's change: it knows no host. */
export type NeutralHandlers = { readonly [K in ChangeRouteKey]?: ChangeHandle };
/**
 * The routes GitHub's path serves with a handler of its own: listed apart from the handlers, which
 * exist only once a host's engine does.
 */
const GITHUB_ROUTES = [
  "GET review/ops/:id",
  "POST asset-urls",
  "GET asset/:token",
  "GET artifact-frame/:token",
  "GET repo/:owner/:repo/*",
  "POST repo/:owner/:repo/*",
  "GET user/:login",
  "PATCH notes/:id",
  "DELETE notes/:id",
  "GET line-history",
  "GET ai/conversations",
  "POST ai/conversations",
  "DELETE ai/conversations",
  "POST ai/places",
  "GET ai/walkthrough",
  "GET ai/conversations/:id",
  "DELETE ai/conversations/:id",
  "POST ai/conversations/:id/seen",
  "POST ai/conversations/:id/turns",
  "POST ai/conversations/:id/turns/:turn/stop",
  "GET ai/conversations/:id/turns/:turn/stream",
  "GET raw",
  "GET acting",
  "PUT acting",
  "DELETE acting/remembered",
  "POST attachments",
  "GET merge",
  "GET merge/operations",
  "POST merge/ack",
  "POST artifacts/search",
  "GET session",
  "GET commit-checks",
  "POST highlight/snippets",
  "POST reviewed",
  "POST reviewed/bulk",
  "POST review/undo",
  "GET sync-status",
  "GET review",
  "POST review/comments",
  "PATCH review/comments",
  "DELETE review/comments",
  "POST review/replies",
  "POST review/resolve",
  "POST review/unresolve",
  "POST review/reactions",
  "POST review/body",
  "POST review/submit",
  "DELETE review",
  "POST review/conversation",
  "PATCH review/conversation",
  "DELETE review/conversation",
  "PATCH review/reviews",
  "POST outbox/adopt",
  "POST outbox/discard",
  "POST outbox/requeue",
  "GET review/description",
  "PATCH review/description",
  "POST refresh",
  "GET status",
  "GET checks",
  "GET annotations",
  "POST merge",
  "POST merge/delete-branch",
  "POST merge/enable-auto",
  "POST merge/disable-auto",
  "POST merge/dequeue",
  "POST merge/update-branch",
  "POST merge/rebase-stack",
  "POST review/reviewers/request",
  "POST review/reviewers",
  "DELETE review/reviewers",
  "POST review/assignees",
  "POST review/draft",
  "POST review/state",
  "DELETE review/assignees",
  "GET mentionable",
  "POST marks/batch",
  "POST marks",
] as const satisfies readonly ChangeRouteKey[];
type GitHubRouteKey = (typeof GITHUB_ROUTES)[number];
/** `GITHUB_ROUTES` as the route census takes a handler table. */
export const GITHUB_ROUTE_TABLE: Readonly<Partial<Record<ChangeRouteKey, true>>> =
  Object.fromEntries(GITHUB_ROUTES.map((key) => [key, true]));
/** A handler for each of `GITHUB_ROUTES`, and for no other route. */
export type GitHubHandlers = { readonly [K in GitHubRouteKey]: GitHubServe } & {
  readonly [K in Exclude<ChangeRouteKey, GitHubRouteKey>]?: undefined;
};
/**
 * The routes a local change's path serves with a handler of its own (`serve`), and those a change
 * its provider does not serve now is still answered on (`ChangeRouteEntry.unserved`).
 */
export type LocalHandlers = {
  readonly [K in ChangeRouteKey]?: { serve?: LocalServe; unserved?: ChangeRouteEntry["unserved"] };
};

const isChangeRouteKey = (key: string): key is ChangeRouteKey => Object.hasOwn(CHANGE_ROUTES, key);

/** Every route with its key, in the table's order. */
const ROUTES: readonly (readonly [ChangeRouteKey, ChangeRouteMeta])[] = Object.keys(CHANGE_ROUTES)
  .filter(isChangeRouteKey)
  .map((key) => [key, CHANGE_ROUTES[key]] as const);

/** The pattern routes, tried in order once no route's key is the tail. */
const PATTERN_ROUTES = ROUTES.filter(([, meta]) => meta.match !== undefined);

/** A change route as `matchChangeRoute` finds it: its key, what it is, and its match on the tail. */
export interface ChangeRouted {
  readonly key: ChangeRouteKey;
  readonly meta: ChangeRouteMeta;
  readonly params: readonly string[];
}

/**
 * The route `method` and `tail` name on a change, its key in `CHANGE_ROUTES`, and its match on
 * the tail (the tail, then a pattern's captures); null when no route is named so. `providers`
 * decide whether a tail names a declared operation, from the tail alone.
 */
export const matchChangeRoute = (
  method: string | undefined,
  tail: string,
  providers: RegisteredProviders,
): ChangeRouted | null => {
  const key = `${method} ${tail}`;
  if (isChangeRouteKey(key)) {
    const meta: ChangeRouteMeta = CHANGE_ROUTES[key];
    if (meta.match === undefined) return { key, meta, params: [tail] };
  }
  for (const [pattern, meta] of PATTERN_ROUTES) {
    if (!pattern.startsWith(`${method} `)) continue;
    const params = meta.match?.(tail, providers) ?? null;
    if (params !== null) return { key: pattern, meta, params };
  }
  return null;
};

/** One change route as the route census reads it: what it needs, and which paths serve it. */
export interface ChangeRouteCensus {
  /** `METHOD tail`; a pattern route's tail names its captures. */
  readonly key: string;
  readonly needs: readonly ProviderCapability[];
  /** What its body can ask for beyond `needs`. */
  readonly bodyNeeds: ProviderCapability | undefined;
  readonly github: boolean;
  readonly local: boolean;
  readonly offeredWhen: OfferedWhen | undefined;
}

/** Whether a local change is served route `key`, by a neutral handler or its path's own. */
const servedOnLocal = (
  key: ChangeRouteKey,
  by: { neutral: NeutralHandlers; local: LocalHandlers },
): boolean => by.neutral[key] !== undefined || by.local[key]?.serve !== undefined;

/**
 * What a local change is served of its provider's `column`: it, less any capability some route
 * needing it has no local handler for, so the client never offers a surface that would only fail.
 */
export const localCapabilities = (
  column: ProviderCapabilities,
  by: { neutral: NeutralHandlers; local: LocalHandlers },
): ProviderCapabilities => {
  const capabilities: Record<ProviderCapability, boolean> = { ...column };
  for (const [key, { needs = [], bodyNeeds }] of ROUTES) {
    if (servedOnLocal(key, by)) continue;
    for (const name of needs) capabilities[name] = false;
    if (bodyNeeds !== undefined) capabilities[bodyNeeds.capability] = false;
  }
  return capabilities;
};

/**
 * Every route and which paths the handler tables `by` serve it on, a neutral handler counting for
 * both. Refused when a route has a neutral handler and a provider's own, which would leave one of
 * them never run, or when no table serves it.
 */
export const changeRouteCensus = (by: {
  neutral: NeutralHandlers;
  github: Readonly<Partial<Record<ChangeRouteKey, unknown>>>;
  local: LocalHandlers;
}): readonly ChangeRouteCensus[] =>
  ROUTES.map(([key, meta]) => {
    const neutral = by.neutral[key] !== undefined;
    if (neutral && (by.github[key] !== undefined || by.local[key] !== undefined)) {
      throw new Error(`change route ${key} has a neutral handler and a provider's own`);
    }
    const github = neutral || by.github[key] !== undefined;
    const local = servedOnLocal(key, by);
    if (!github && !local) throw new Error(`change route ${key} has no handler`);
    return {
      key,
      needs: meta.needs ?? [],
      bodyNeeds: meta.bodyNeeds?.capability,
      github,
      local,
      offeredWhen: meta.offeredWhen,
    };
  });
