// The handlers that serve any provider's change, whoever hosts it: its diff, moves, blame,
// history, commits, files and search here, and its highlighting and symbols, notes and marks,
// artifacts and dependencies in the modules beside this one. A handler reaches the change's host
// only through the change it is given (`RouteChange.host`), so one set, made once, serves the
// changes of every host at once: nothing here holds an account, a session registry or a host.

import { createHash } from "node:crypto";
import {
  MAX_DIFF_BULK_PATHS,
  type BlamePayload,
  type BlobLinesPayload,
  type BlobPayload,
  type CommitDetailPayload,
  type DiffBulkPayload,
  type DiffResponse,
  type DiffShapePayload,
  type HistoryPayload,
  type LineMapPayload,
  type MoveComparisonResponse,
  type MovedSinceReviewPayload,
  type MovesResponse,
  type NextCommitPayload,
  type PatchPayload,
  type RangeViewPayload,
  type SameEditsPayload,
  type SearchResponse,
} from "@purr/api-types";
import type { FrameToken } from "./artifacts/frame.ts";
import type { ArtifactService } from "./artifacts/service.ts";
import {
  createChangeArtifacts,
  type AnswerArtifactFrame,
  type SearchHeldArtifacts,
} from "./changeArtifacts.ts";
import { createDependencyHandlers } from "./changeDependencies.ts";
import { noteHandlers } from "./changeNotes.ts";
import type { NeutralHandlers } from "./changeRoutes.ts";
import {
  createChangeSymbols,
  type ChangeSymbolsDeps,
  type RepoReadServices,
} from "./changeSymbols.ts";
import type { InsightService } from "./dependencies/insight.ts";
import * as diffSearch from "./diffSearch.ts";
import * as git from "./git.ts";
import * as marks from "./marks.ts";
import { movedSinceReview } from "./movedSinceReview.ts";
import type { ChangeRef } from "./providers/dispatch.ts";
import { createReadCollector, withReadCollector } from "./readCollector.ts";
import { createRepoReads, type ServeRepoRead } from "./repoReads.ts";
import * as review from "./review.ts";
import { sameEditsFor, sideRangesOf } from "./sameEditService.ts";
import type { Session } from "./review.ts";
import {
  blobPayloadAt,
  isRecord,
  isWhitespaceHidden,
  linesOrRefuse,
  NotFound,
  refuseTooLargeForView,
  requireContext,
  requireIgnoreRevs,
  requireKnownPath,
  requireKnownRev,
  requireLineRange,
  requireRepoPath,
  requireString,
  requireStringArray,
  resolveRev,
  scopeFor,
} from "./routeReads.ts";
import { BadRequest } from "./scope.ts";
import { identityOf, resolvedScope, ScopeNotResolvedError } from "./scopeResolver.ts";
import type { SignedTokens } from "./signedTokens.ts";
import { currentWhitespaceMode } from "./whitespaceMode.ts";

/** Thrown when move comparison detection is still in flight; mapped to HTTP 409 { pending: true }. */
export class MoveComparisonPendingError extends Error {
  constructor(message = "detection pending") {
    super(message);
    this.name = "MoveComparisonPendingError";
  }
}

/**
 * What the neutral handlers are made with: services a process has one of, whichever hosts its
 * changes are on. What depends on a change's host is asked of the change (`ChangeHost`).
 */
export interface ChangeServicesDeps extends ChangeSymbolsDeps {
  /** The artifacts read so far, by the change they are on. */
  readonly artifacts: ArtifactService;
  /** Where a change's package facts come from: its provider's own, else the public sources. */
  readonly insightFor: (change: ChangeRef) => InsightService;
}

export interface ChangeServices {
  /** The routes any change is served through, whichever provider serves it. */
  readonly handlers: NeutralHandlers;
  /** The tokens HTML artifacts' frame URLs carry: minted here, redeemed by the frame routes. */
  readonly frameTokens: SignedTokens<FrameToken>;
  /** Searches the artifacts held of a change: no session is opened, nothing asked of its host. */
  readonly searchHeldArtifacts: SearchHeldArtifacts;
  /** Answers a frame token's artifact version, once its change and incarnation are checked. */
  readonly answerArtifactFrame: AnswerArtifactFrame;
  readonly repoRead: RepoReadServices;
  /** Serves a read of a repository in one of its clones, for a change or for none. */
  readonly serveRepoRead: ServeRepoRead;
  /** Has the highlighter remember the files a session's own diffs already named. */
  readonly rememberSessionShapes: (session: Session) => void;
}

export const createChangeServices = (deps: ChangeServicesDeps): ChangeServices => {
  const { moves: moveService, highlightSides } = deps;
  const { handlers: symbolHandlers, repoRead, rememberSessionShapes } = createChangeSymbols(deps);
  const { rememberDiffResponses, rememberSearchBlobs } = repoRead;
  const serveRepoRead = createRepoReads({ repoRead, moves: moveService, highlightSides });
  const {
    handlers: artifactHandlers,
    frameTokens,
    answerArtifactFrame,
    searchHeld: searchHeldArtifacts,
  } = createChangeArtifacts(deps.artifacts);

  const handlers: NeutralHandlers = {
    "GET diff": async ({ session }, url, body, scopes) => {
      const diff = await review.diffFor(session, {
        scope: scopeFor(session, scopes, "query.commit"),
        path: url.searchParams.get("path")
          ? requireRepoPath(url.searchParams.get("path"))
          : undefined,
        context: requireContext(url.searchParams.get("context")),
        ignoreWhitespace: isWhitespaceHidden(url.searchParams.get("ws")),
      });
      rememberDiffResponses(session.dir, [diff], session);
      return diff;
    },

    "GET patch": async ({ session }, url, body, scopes): Promise<PatchPayload> => {
      const path = requireRepoPath(url.searchParams.get("path"));
      return await review.patchFor(session, {
        scope: scopeFor(session, scopes, "query.commit"),
        path,
      });
    },

    // Every file's change regions and line lengths for a scope: the folder
    // view's estimate of how tall never-rendered sections render.
    "GET shape": ({ session }, url, body, scopes): Promise<DiffShapePayload> =>
      review.shapeFor(session, {
        scope: scopeFor(session, scopes, "query.commit"),
        ignoreWhitespace: isWhitespaceHidden(url.searchParams.get("ws")),
      }),

    "GET same-edits": ({ session }, url, body, scopes, opts): Promise<SameEditsPayload> =>
      sameEditsFor(session, {
        scope: scopeFor(session, scopes, "query.scope"),
        path: requireRepoPath(url.searchParams.get("path")),
        lines: url.searchParams.has("lines")
          ? sideRangesOf(url.searchParams.get("lines") ?? "")
          : null,
        mode: isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown",
        signal: opts?.signal,
      }),

    // Many files' diffs in one request (the idle prefetch's batch): for each
    // path exactly what GET diff?path= answers, from one git diff.
    "POST diff/bulk": async (entry, url, body, scopes): Promise<DiffBulkPayload> => {
      if (!isRecord(body)) throw new BadRequest("expected { paths, context }");
      const paths = requireStringArray(body.paths, "paths").map((p) => requireRepoPath(p, "paths"));
      if (paths.length > MAX_DIFF_BULK_PATHS) {
        throw new BadRequest(`at most ${MAX_DIFF_BULK_PATHS} paths per request`);
      }
      for (const path of paths) await requireKnownPath(entry, path);
      if (body.context !== undefined && typeof body.context !== "number") {
        throw new BadRequest("context must be a non-negative integer");
      }
      const context = requireContext(body.context === undefined ? null : String(body.context));
      const diffs = await review.diffsFor(entry.session, {
        scope: scopeFor(entry.session, scopes, "body.commit"),
        paths,
        context,
        ignoreWhitespace: body.ws === "hide",
      });
      rememberDiffResponses(entry.session.dir, diffs, entry.session);
      return { diffs };
    },

    "GET moves": async ({ session, id }, url, body, scopes): Promise<MovesResponse> => {
      const whitespaceMode = isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown";
      const { left: base, right: head } = scopeFor(session, scopes, "query.commit");
      return await moveService.getMoves({
        repoDir: session.dir,
        baseRev: base,
        headRev: head,
        whitespaceMode,
        // The service cannot infer this: it sees a directory, not a pull request. Without
        // it the published event carries number 0, which no client will ever match.
        prRef: id,
        // The client's own spelling: it matches abbreviated since events by it.
        scopeParam: scopes.raw["query.commit"] ?? "head",
      });
    },

    "GET moves/compare": async (
      { session, id: change },
      url,
      body,
      scopes,
    ): Promise<MoveComparisonResponse> => {
      const id = url.searchParams.get("id");
      const base = url.searchParams.get("base");
      const head = url.searchParams.get("head");
      if (!id || !base || !head) {
        throw new BadRequest("id, base, and head query parameters are required");
      }
      const whitespaceMode = isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown";
      const { left: baseRev, right: headRev } = scopeFor(session, scopes, "query.commit");
      return await moveService.getMoveComparison({
        repoDir: session.dir,
        baseRev,
        headRev,
        id,
        expectedBase: base,
        expectedHead: head,
        whitespaceMode,
        // The change's own moves, in its cache namespace, published under its own id.
        prRef: change,
        scopeParam: scopes.raw["query.commit"] ?? "head",
      });
    },

    "GET moves/since-review": ({ session }, url): Promise<MovedSinceReviewPayload> =>
      movedSinceReview(
        session,
        moveService,
        isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown",
      ),

    "GET moves/since-review/compare": async ({ session }, url): Promise<MoveComparisonResponse> => {
      const id = url.searchParams.get("id");
      if (!id) {
        throw new BadRequest("id query parameter is required");
      }
      const payload = await movedSinceReview(session, moveService);
      const witness = payload.moves.find((m) => m.id === id);
      if (!witness) {
        throw new NotFound(`witness not found: ${id}`);
      }
      const cached = await moveService.peek({
        repoDir: session.dir,
        baseRev: witness.reviewedAt,
        headRev: witness.comparison.head,
        prRef: review.eventChangeOf(session),
      });
      if (!cached) {
        throw new MoveComparisonPendingError();
      }
      const move = cached.moves.find(
        (m) =>
          createHash("sha256")
            .update(`${witness.reviewedAt}\0${witness.comparison.head}\0${m.id}`)
            .digest("hex") === id,
      );
      if (!move) {
        throw new NotFound(`move not found for witness: ${id}`);
      }
      if (
        move.kind !== "exact" ||
        move.groupId !== undefined ||
        move.source.startColumn !== undefined ||
        move.source.endColumn !== undefined ||
        move.target.startColumn !== undefined ||
        move.target.endColumn !== undefined
      ) {
        throw new NotFound(`move is no longer eligible: ${id}`);
      }
      return await moveService.buildMoveComparison({
        repoDir: session.dir,
        baseRev: witness.reviewedAt,
        headRev: witness.comparison.head,
        move,
      });
    },

    // One route for both multi-commit scopes: `?from=&to=` is the rail's
    // commit span (`from^..to`), `?since=` the last-review anchor
    // (`since..head`, exclusive) — same payload, same client-side cache.
    "GET range": async (entry, url, body, scopes): Promise<RangeViewPayload> => {
      const mode = currentWhitespaceMode();
      let currentScopes = scopes;
      let preparedSession = entry.session;
      for (let attempt = 0; attempt < 3; attempt++) {
        const resolved =
          currentScopes.resolved["query.since"] ?? currentScopes.resolved["query.from+to"];
        if (!resolved) throw new BadRequest("from and to are required");
        const scope = resolved.scope;
        await marks.prepareUntilStable(preparedSession, () =>
          marks.prefetchLineMaps(preparedSession, [resolved], [], mode),
        );
        try {
          const { value, stamp } = await entry.session.ledger.read(async (s) => {
            const collector = createReadCollector();
            return withReadCollector(collector, async () => {
              const r = await resolvedScope(s, scope);
              const view = await review.rangeView(s, r, mode);
              const identity = await identityOf(s, scope);
              return {
                ...view,
                identity,
                complete: !collector.incomplete,
              };
            });
          });
          return { ...value, stamp };
        } catch (error) {
          if (
            error instanceof ScopeNotResolvedError &&
            entry.session.ledger.session !== preparedSession
          ) {
            preparedSession = entry.session.ledger.session;
            currentScopes = await entry.host.prepareScopes(
              entry.id,
              preparedSession,
              url,
              body,
              "GET range",
            );
            continue;
          }
          throw error;
        }
      }
      throw new Error("retry limit reached");
    },

    "GET blame": async (entry, url): Promise<BlamePayload> => {
      const path = await requireKnownPath(entry, url.searchParams.get("path"));
      entry.host.ensureHistory(entry.session);
      const rev = await requireKnownRev(entry.session, url.searchParams.get("rev"));
      const isAll = url.searchParams.get("all") === "true";
      let from: number;
      let to: number;
      if (isAll) {
        await refuseTooLargeForView(rev, path, entry.session.dir);
        const fileLines = git.blobLineArray(await git.fileContentAt(rev, path, entry.session.dir));
        from = 1;
        to = Math.max(1, fileLines.length);
      } else {
        const range = requireLineRange(url.searchParams.get("from"), url.searchParams.get("to"));
        from = range.from;
        to = range.to;
      }
      const ignoreRevs = requireIgnoreRevs(url.searchParams.get("ignoreRevs"));
      try {
        return await review.blameFor(entry.session, { path, rev, from, to, ignoreRevs });
      } catch (error) {
        if (error instanceof git.BlameError) throw new BadRequest(error.message);
        throw error;
      }
    },

    // How one blob's line numbers map onto another's — what the client uses
    // to place a review thread (anchored to a line of a specific blob) onto a
    // diff whose sides are OTHER blobs (a commit scope, a range, a since
    // scope, or head for an outdated thread). Both revs are validated like
    // blame's: a thread's `originalCommit` that a force-push removed from the
    // PR is rejected here, and the client treats that thread as unplaceable
    // rather than guessing.
    "GET linemap": async (entry, url): Promise<LineMapPayload> =>
      review.lineMapFor(entry.session, {
        fromRev: await requireKnownRev(entry.session, url.searchParams.get("from")),
        fromPath: await requireKnownPath(entry, url.searchParams.get("fromPath")),
        toRev: await requireKnownRev(entry.session, url.searchParams.get("to")),
        toPath: await requireKnownPath(entry, url.searchParams.get("toPath")),
      }),

    // A slice of one blob's lines — the synthetic context rows the diff pane
    // splices in around a review thread whose placed line the context setting
    // (or `-w`) left out of the rendered hunks. Same validation as blame's:
    // a PR rev (or `<oid>^`), a PR path, a bounded 1-based range.
    "GET lines": async (entry, url): Promise<BlobLinesPayload> => {
      const path = await requireKnownPath(entry, url.searchParams.get("path"));
      const rev = await requireKnownRev(entry.session, url.searchParams.get("rev"));
      const { from, to } = requireLineRange(
        url.searchParams.get("from"),
        url.searchParams.get("to"),
      );
      return linesOrRefuse(review.blobLinesFor(entry.session, { rev, path, from, to }));
    },

    "GET history": async (entry, url): Promise<HistoryPayload> => {
      const path = await requireKnownPath(entry, url.searchParams.get("path"));
      entry.host.ensureHistory(entry.session);
      const rev = await requireKnownRev(entry.session, url.searchParams.get("rev"));
      try {
        return await review.historyFor(entry.session, path, rev);
      } catch (error) {
        if (error instanceof git.HistoryError) throw new BadRequest(error.message);
        throw error;
      }
    },

    "GET blob": async (entry, url): Promise<BlobPayload> => {
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(entry.session.dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      return blobPayloadAt(entry.session.dir, {
        owner: entry.display.owner,
        repo: entry.display.repo,
        rev,
        resolved,
        path,
      });
    },

    "GET commit": async (entry, url): Promise<CommitDetailPayload> => {
      const oid = requireString(url.searchParams.get("oid"), "oid");
      const resolved = (
        await git.gitOrNull(
          ...git.inDir(entry.session.dir, ["rev-parse", "--verify", `${oid}^{commit}`]),
        )
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const detail = await review.commitDetailFor(
        entry.session.dir,
        resolved,
        entry.display.owner,
        entry.display.repo,
        url.searchParams.get("parent"),
      );
      highlightSides.rememberSpan(entry.session.dir, detail.parent ?? "", detail.oid, detail.files);
      return detail;
    },

    "GET commit/next": async (entry, url): Promise<NextCommitPayload> => {
      const oid = requireString(url.searchParams.get("oid"), "oid");
      const resolved = (
        await git.gitOrNull(
          ...git.inDir(entry.session.dir, ["rev-parse", "--verify", `${oid}^{commit}`]),
        )
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      // Toward the PR's head.
      return { next: await review.commitAfter(entry.session.dir, resolved, entry.session.head) };
    },

    "GET commit/diff": async (entry, url): Promise<DiffResponse> => {
      const oid = requireString(url.searchParams.get("oid"), "oid");
      const resolved = (
        await git.gitOrNull(
          ...git.inDir(entry.session.dir, ["rev-parse", "--verify", `${oid}^{commit}`]),
        )
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const path = url.searchParams.get("path")
        ? requireRepoPath(url.searchParams.get("path"))
        : undefined;
      const context = requireContext(url.searchParams.get("context"));
      const ignoreWhitespace = isWhitespaceHidden(url.searchParams.get("ws"));
      const diff = await review.commitDiffFor(entry.session.dir, resolved, {
        path,
        context,
        ignoreWhitespace,
        parent: url.searchParams.get("parent"),
      });
      rememberDiffResponses(entry.session.dir, [diff], entry.session);
      return diff;
    },

    "GET search": async ({ session }, url, body, scopes, opts): Promise<SearchResponse> => {
      const response = await diffSearch.runSearch(
        diffSearch.searchSourcesFor(
          session,
          scopeFor(session, scopes, "query.scope"),
          isWhitespaceHidden(url.searchParams.get("ws")),
        ),
        diffSearch.searchOptionsOf(url.searchParams),
        opts?.signal,
      );
      rememberSearchBlobs(session.dir, response);
      return response;
    },

    ...symbolHandlers,
    ...noteHandlers,
    ...artifactHandlers,
    ...createDependencyHandlers(deps.insightFor),
  };

  return {
    handlers,
    frameTokens,
    answerArtifactFrame,
    searchHeldArtifacts,
    repoRead,
    serveRepoRead,
    rememberSessionShapes,
  };
};
