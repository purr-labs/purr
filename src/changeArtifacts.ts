// The artifacts of a change, read through the provider operations its host names
// (`ChangeHost.artifactRead`), and the preview tokens its HTML artifacts are framed by.

import type { ServerResponse } from "node:http";
import type {
  ArtifactContentPayload,
  ArtifactSearchBody,
  ArtifactSearchPayload,
  ArtifactsPayload,
} from "@purr/api-types";
import {
  ARTIFACT_FRAME_EXPIRED_HTML,
  ARTIFACT_FRAME_HEADERS,
  insertFrameHelper,
  isFrameToken,
  type FrameToken,
} from "./artifacts/frame.ts";
import { MAX_LISTED_ARTIFACTS } from "./artifacts/load.ts";
import { loadAndSearchArtifacts, searchArtifacts } from "./artifacts/search.ts";
import type { ArtifactService } from "./artifacts/service.ts";
import type { RelationContext } from "./artifacts/summaries.ts";
import {
  ARTIFACT_CONTENT_PATH_END,
  type NeutralHandlers,
  type RouteChange,
} from "./changeRoutes.ts";
import * as diffSearch from "./diffSearch.ts";
import { changeKey, type ChangeKey, type ChangeRef } from "./providers/dispatch.ts";
import type { Session } from "./review.ts";
import { isRecord, scopeFor } from "./routeReads.ts";
import { BadRequest } from "./scope.ts";
import { resolvedHeadScope } from "./scopeResolver.ts";
import { createSignedTokens } from "./signedTokens.ts";

/** An artifact's key, as its content route names it. */
const ARTIFACT_KEY = /^[0-9A-Za-z_-]{1,64}$/;
/** An artifact version's fingerprint, as the server mints it (`artifactFingerprint`). */
const ARTIFACT_FINGERPRINT = /^[A-Za-z0-9_-]{22}$/;

/** An artifact search's body (`ArtifactSearchBody`), its query validated as code search's is. */
const asArtifactSearchBody = (
  body: unknown,
): { versions: ArtifactSearchBody["versions"]; query: diffSearch.ParsedQuery } => {
  if (!isRecord(body) || !Array.isArray(body.versions) || !isRecord(body.query)) {
    throw new BadRequest("expected { versions, query }", "invalid-body");
  }
  if (body.versions.length > MAX_LISTED_ARTIFACTS) {
    throw new BadRequest(`at most ${MAX_LISTED_ARTIFACTS} versions`, "invalid-body");
  }
  // Each version once, however often it is named: a repeat would be matched and counted again.
  // oxlint-disable-next-line purr/no-adhoc-state -- index: one request's versions by name, dropped with it
  const versions = new Map<string, ArtifactSearchBody["versions"][number]>();
  for (const version of body.versions as readonly unknown[]) {
    if (
      !isRecord(version) ||
      typeof version.key !== "string" ||
      !ARTIFACT_KEY.test(version.key) ||
      typeof version.fingerprint !== "string" ||
      !ARTIFACT_FINGERPRINT.test(version.fingerprint)
    ) {
      throw new BadRequest(
        "a version is an artifact's key and that version's fingerprint",
        "invalid-body",
      );
    }
    const { key, fingerprint } = version;
    versions.set(`${key} ${fingerprint}`, { key, fingerprint });
  }
  const { text, matchCase, wholeWord, regex } = body.query;
  if (
    typeof text !== "string" ||
    typeof matchCase !== "boolean" ||
    typeof wholeWord !== "boolean" ||
    typeof regex !== "boolean"
  ) {
    throw new BadRequest("query must be { text, matchCase, wholeWord, regex }", "invalid-body");
  }
  return {
    versions: [...versions.values()],
    query: diffSearch.parseQuery({ text, matchCase, wholeWord, regex }),
  };
};

/** `ArtifactSearchBody` searched among the versions the store holds, on change `id`. */
export type SearchHeldArtifacts = (
  id: ChangeRef,
  body: unknown,
  signal: AbortSignal,
) => Promise<ArtifactSearchPayload>;

/**
 * What an artifact of `session`'s change is judged against, with `commit` as C, where the host's
 * latest head is `upstreamHead` (null when nothing polls one).
 */
export const relationContext = (
  session: Session,
  commit: string,
  upstreamHead: string | null,
): RelationContext => ({
  commit,
  displayedHead: resolvedHeadScope(session).right,
  sessionCommits: session.pr.commits.map((c) => c.oid),
  commitsComplete: !session.commitsPaging,
  upstreamHead,
});

export type AnswerArtifactFrame = ReturnType<typeof createChangeArtifacts>["answerArtifactFrame"];

export const createChangeArtifacts = (artifacts: ArtifactService) => {
  /** The tokens HTML artifacts' frame URLs carry (`artifact-frame/:token`): purr's, never a host's. */
  const frameTokens = createSignedTokens(isFrameToken);

  /**
   * How content read on change `id` mints its preview tokens: bound to the change and the binding
   * incarnation it is read under (`ChangeHost.previewIncarnation`; a scoped read's, as it stands:
   * its answer is refused if that moves before it is delivered).
   */
  const previewMinter = ({
    id,
    host,
  }: RouteChange): ((fingerprint: string, key: string) => string) => {
    const incarnation = host.previewIncarnation(id);
    const change = changeKey(id);
    return (fingerprint, key) => frameTokens.mint({ change, incarnation, key, fingerprint });
  };

  /**
   * Searches change `id`'s artifacts among the versions the store holds. It takes the change's
   * key and nothing else, so no session is opened and nothing is asked of its host.
   */
  const searchHeld: SearchHeldArtifacts = async (id, body, signal) => {
    const { versions, query } = asArtifactSearchBody(body);
    return await searchArtifacts(artifacts.body, changeKey(id), versions, query, signal);
  };

  /**
   * Answers frame token `named` once its change (`change`, the request's own) and incarnation are
   * checked: the stored version as a sandboxed document, or the expired page once the store no
   * longer holds it. Nothing is asked of GitHub.
   */
  const answerArtifactFrame = (res: ServerResponse, change: ChangeKey, named: FrameToken): void => {
    // Looked up in the token's own change only: another PR's version is "expired", like an
    // evicted one, and never says it exists elsewhere.
    const stored = artifacts.body(change, named.fingerprint);
    // An omitted body (over the served limit) is never minted a token; were one asked for, it
    // answers as gone rather than as an empty document.
    if (stored === undefined || stored.id !== named.key || stored.omittedBody !== undefined) {
      res.writeHead(410, { "content-type": "text/html; charset=utf-8", ...ARTIFACT_FRAME_HEADERS });
      res.end(ARTIFACT_FRAME_EXPIRED_HTML);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...ARTIFACT_FRAME_HEADERS });
    res.end(insertFrameHelper(stored.body));
  };

  const handlers = {
    /**
     * The scope's artifacts (spec §5.3): C's versions joined with each one's newest. C is the
     * scope's commit (its `to` for a range; the session's head for `All changes`).
     */
    "GET artifacts": async (change, _url, _body, scopes): Promise<ArtifactsPayload> => {
      const C = scopeFor(change.session, scopes, "query.scope").right;
      const read = change.host.artifactRead(change, C);
      return await artifacts.scoped(read.ops, changeKey(change.id), read.ctx, read.account);
    },

    /** Discovery: each artifact's newest version, judged against the displayed head. */
    "GET artifacts/newest": async (change): Promise<ArtifactsPayload> => {
      const read = change.host.artifactRead(change, resolvedHeadScope(change.session).right);
      return await artifacts.newest(read.ops, changeKey(change.id), read.ctx, read.account);
    },

    /** Reads the change's newest list again, and searches the versions named as its pages come. */
    "POST artifacts/load": async (
      change,
      _url,
      body,
      _scopes,
      { signal },
    ): Promise<ArtifactSearchPayload> => {
      const { versions, query } = asArtifactSearchBody(body);
      const read = change.host.artifactRead(change, resolvedHeadScope(change.session).right);
      const key = changeKey(change.id);
      return await loadAndSearchArtifacts(
        (onPage) => artifacts.reload(read.ops, key, onPage, read.account),
        key,
        versions,
        query,
        signal,
      );
    },
    /** One exact version's content, by its fingerprint; a version gone upstream answers 409. */
    "GET artifacts/:key/content": async (
      change,
      url,
      _body,
      scopes,
    ): Promise<ArtifactContentPayload> => {
      // The tail its `match` admitted ends the path: a change handle is given no captures.
      const key = ARTIFACT_CONTENT_PATH_END.exec(url.pathname)?.[1];
      const fingerprint = url.searchParams.get("fingerprint") ?? "";
      if (key === undefined) throw new BadRequest("not an artifact key");
      if (!ARTIFACT_FINGERPRINT.test(fingerprint)) {
        throw new BadRequest("fingerprint must be an artifact version's fingerprint");
      }
      const C = scopeFor(change.session, scopes, "query.scope").right;
      const read = change.host.artifactRead(change, C);
      return await artifacts.content(
        read.ops,
        changeKey(change.id),
        read.ctx,
        key,
        fingerprint,
        previewMinter(change),
        read.account,
      );
    },
  } satisfies NeutralHandlers;

  return { handlers, frameTokens, answerArtifactFrame, searchHeld };
};
