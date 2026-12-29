// The reads of a repository in one of its clones (`…/repo/:owner/:repo/<tail>`): a revision's
// files, blame, history, moves, symbols and search. The caller says which clone, which change
// keys what is cached, and how a clone's missing history is downloaded, so nothing here knows a
// host.

import type { ServerResponse } from "node:http";
import { extname, posix } from "node:path";
import type {
  BlamePayload,
  BlobPayload,
  HistoryPayload,
  LineBeforePayload,
  MovesResponse,
  NextCommitPayload,
} from "@purr/api-types";
import type { ChangeSymbolsDeps, RepoReadServices } from "./changeSymbols.ts";
import { correspondenceService } from "./correspondenceService.ts";
import * as diffSearch from "./diffSearch.ts";
import { publishFormattingUpdated } from "./events.ts";
import * as git from "./git.ts";
import { repoGitDir } from "./cloneLayout.ts";
import { MIME, requestSignal, sendJson, sendUntrustedBytes } from "./http.ts";
import { lineBefore } from "./lineHistory.ts";
import type { ProducerSession } from "./lineHistoryProducer.ts";
import {
  LineHistoryParamError,
  parseLineHistoryParams,
  serveLineHistory,
  type LineHistoryParams,
} from "./lineHistoryRoute.ts";
import type { ChangeRef } from "./providers/dispatch.ts";
import * as review from "./review.ts";
import {
  blobPayloadAt,
  isWhitespaceHidden,
  linesOrRefuse,
  refuseTooLargeForView,
  requireContext,
  requireIgnoreRevs,
  requireLineRange,
  requireRepoPath,
  requireString,
  resolveCommit,
  resolveRev,
} from "./routeReads.ts";
import { BadRequest } from "./scope.ts";

/** All of a "Blame before this change" lookup's git calls together. */
const LINE_BEFORE_MS = 10_000;

/** A raw file's bytes at a commit, read for no binding: they never change. */
export const IMMUTABLE_BYTES_CACHE = "private, immutable, max-age=31536000";

export type ServeRepoRead = ReturnType<typeof createRepoReads>;

export const createRepoReads = ({
  repoRead,
  moves: moveService,
  highlightSides,
}: Pick<ChangeSymbolsDeps, "moves" | "highlightSides"> & { repoRead: RepoReadServices }) => {
  /**
   * A repo read in the clone `read.select` answers, of `owner/repo`:
   * `/api/hosts/:host/repos/:owner/:repo/<tail>`, or a PR's scoped `…/repo/:owner/:repo/<tail>`.
   * `change` keys its move and formatting caches, and `producer` answers the session its line
   * history is read for.
   */
  const serveRepoRead = async (
    res: ServerResponse,
    url: URL,
    method: string | undefined,
    body: unknown,
    read: {
      owner: string;
      repo: string;
      tail: string;
      /** The clone the read runs in; null when there is none. */
      select: () => Promise<string | null>;
      change: ChangeRef;
      producer: (dir: string) => ProducerSession;
      /**
       * Has the history the selected clone lacks downloaded, on demand, when it is shallow
       * (`dir`: the clone as git reads it); null: never downloaded here (a local change's clone).
       */
      ensureHistory: ((selected: string, dir: string) => Promise<void>) | null;
      /** A raw file's `Cache-Control`. */
      rawCache: string;
      /** Checks a raw file's optional `incarnation` query parameter against the live binding. */
      checkRawIncarnation?: () => void;
    },
  ): Promise<void> => {
    const {
      owner,
      repo,
      tail,
      select,
      change,
      producer,
      ensureHistory,
      rawCache,
      checkRawIncarnation,
    } = read;
    // Highlighting snippets the request carries reads no clone.
    if (method === "POST" && tail === "highlight/snippets") {
      const payload = await repoRead.highlightSnippetsRoute(body, requestSignal(res));
      if (res.headersSent || res.writableEnded) return;
      return sendJson(res, 200, payload);
    }
    const selected = await select();
    if (!selected) {
      return sendJson(res, 404, { error: `no clone found for ${owner}/${repo}` });
    }
    // Ownership and the deepen lane go by the path as selected; every read runs at
    // `repoGitDir`'s, so the git launcher classifies the clone by where it really is.
    const dir = repoGitDir(selected);
    if (
      ensureHistory !== null &&
      (tail === "blame" || tail === "history" || tail === "line-history" || tail === "line-before")
    ) {
      await ensureHistory(selected, dir);
    }

    if (method === "POST") {
      if (tail === "highlight/bulk") {
        return sendJson(res, 200, await repoRead.highlightBulkSides(dir, body));
      }
      return sendJson(res, 404, { error: `unknown route: ${tail}` });
    }

    if (tail === "highlight") {
      return sendJson(res, 200, await repoRead.highlightOneSide(dir, url));
    }

    if (tail === "blocks") {
      return sendJson(res, 200, await repoRead.blocksOneSide(dir, url));
    }

    if (tail === "definition") {
      const payload = await repoRead.repoDefinitionRoute(dir, url, requestSignal(res));
      if (res.headersSent || res.writableEnded) return;
      return sendJson(res, 200, payload);
    }

    if (tail === "definitions") {
      const payload = await repoRead.repoDefinitionsRoute(dir, url, requestSignal(res));
      if (res.headersSent || res.writableEnded) return;
      return sendJson(res, 200, payload);
    }

    if (tail === "rabbit-hole") {
      const payload = await repoRead.repoRabbitHoleRoute(dir, url, requestSignal(res));
      if (res.headersSent || res.writableEnded) return;
      return sendJson(res, 200, payload);
    }

    if (tail === "search") {
      // A commit searches what its commit view renders: its diff against
      // `parent` (as the commit routes take it), and its tree.
      const signal = requestSignal(res);
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const commit = await resolveCommit(dir, rev);
      if (!commit) throw new BadRequest(`unknown commit: ${rev}`);
      const response = await diffSearch.runSearch(
        await diffSearch.commitSearchSourcesFor(dir, commit, {
          ws: isWhitespaceHidden(url.searchParams.get("ws")),
          parent: url.searchParams.get("parent"),
        }),
        diffSearch.searchOptionsOf(url.searchParams),
        signal,
      );
      repoRead.rememberSearchBlobs(dir, response);
      if (res.headersSent || res.writableEnded) return;
      return sendJson(res, 200, response);
    }

    if (tail === "blob") {
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      const payload: BlobPayload = await blobPayloadAt(dir, { owner, repo, rev, resolved, path });
      return sendJson(res, 200, payload);
    }

    if (tail === "line-before") {
      const controller = new AbortController();
      res.on("close", () => controller.abort(new Error("the request closed")));
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const line = Number(url.searchParams.get("line"));
      if (!Number.isSafeInteger(line) || line < 1) throw new BadRequest("line must be ≥ 1");
      // Only a commit has a parent to look in.
      const resolved = (
        await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${rev}^{commit}`]))
      )?.trim();
      if (!resolved) throw new BadRequest(`not a commit: ${rev}`);
      const payload: LineBeforePayload = await lineBefore(
        {
          dir,
          deep: false,
          prCommits: new Set(),
          ignored: new Set(),
          shallowRoots: await git.shallowRoots(dir),
          signal: controller.signal,
          deadline: Date.now() + LINE_BEFORE_MS,
          correspond: correspondenceService(),
        },
        resolved,
        path,
        line,
      );
      return sendJson(res, 200, payload);
    }

    if (tail === "blame") {
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      const isAll = url.searchParams.get("all") === "true";
      let from = 1;
      let to = 1;
      if (isAll) {
        await refuseTooLargeForView(resolved, path, dir);
        const fileLines = git.blobLineArray(await git.fileContentAt(resolved, path, dir));
        to = Math.max(1, fileLines.length);
      } else {
        const range = requireLineRange(url.searchParams.get("from"), url.searchParams.get("to"));
        from = range.from;
        to = range.to;
      }
      const ignoreRevs = requireIgnoreRevs(url.searchParams.get("ignoreRevs"));
      let blame: git.StandardBlame;
      try {
        blame = await git.standardBlame(dir, resolved, path, { from, to }, { ignoreRevs });
      } catch (error) {
        if (error instanceof git.BlameError) throw new BadRequest(error.message);
        throw error;
      }
      const historyScope = await git.cloneHistoryOf(dir);
      const payload: BlamePayload = {
        path,
        rev: resolved,
        from,
        to,
        ...blame,
        history: historyScope,
      };
      return sendJson(res, 200, payload);
    }

    if (tail === "lines") {
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      const { from, to } = requireLineRange(
        url.searchParams.get("from"),
        url.searchParams.get("to"),
      );
      const options = { rev, path, from, to };
      const payload = await linesOrRefuse(
        review
          .readBlobLines(dir, { ...options, rev: resolved })
          .then((lines) =>
            "range" in lines
              ? { ...lines.range, rev }
              : review.sliceBlobLines(lines.whole, options),
          ),
      );
      return sendJson(res, 200, payload);
    }

    if (tail === "raw") {
      checkRawIncarnation?.();
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      const buf = await git.rawBlob(resolved, path, dir);
      checkRawIncarnation?.();
      if (buf === null) {
        return sendJson(res, 404, { error: `file not found at ${rev}: ${path}` });
      }
      const contentType = MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
      sendUntrustedBytes(res, buf, contentType, rawCache, posix.basename(path));
      return;
    }

    if (tail === "history") {
      const path = requireRepoPath(url.searchParams.get("path"));
      const rev = requireString(url.searchParams.get("rev"), "rev");
      const resolved = await resolveRev(dir, rev);
      if (!resolved) throw new BadRequest(`unknown revision: ${rev}`);
      try {
        const { commits, truncated, history } = await git.fileHistory(resolved, path, dir);
        return sendJson(res, 200, {
          path,
          commits,
          truncated,
          history,
        } satisfies HistoryPayload);
      } catch (error) {
        if (error instanceof git.HistoryError) throw new BadRequest(error.message);
        throw error;
      }
    }

    if (tail === "line-history") {
      const rawRev = requireString(url.searchParams.get("rev"), "rev");
      const rev = await resolveRev(dir, rawRev);
      if (!rev) throw new BadRequest(`unknown revision: ${rawRev}`);
      const path = requireRepoPath(url.searchParams.get("path"));
      let params: LineHistoryParams;
      try {
        params = parseLineHistoryParams(url, rev, path);
      } catch (error) {
        if (error instanceof LineHistoryParamError) throw new BadRequest(error.message);
        throw error;
      }
      try {
        return await serveLineHistory(res, producer(dir), params, {
          correspond: correspondenceService(),
        });
      } catch (error) {
        if (error instanceof git.BlameConfigError && !res.headersSent) {
          throw new BadRequest(error.message);
        }
        throw error;
      }
    }

    const commitMovesCompareMatch = /^commits\/([0-9a-f]{7,64})\/moves\/compare$/.exec(tail);
    if (commitMovesCompareMatch?.[1]) {
      const oid = commitMovesCompareMatch[1];
      const resolved = (
        await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${oid}^{commit}`]))
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const id = url.searchParams.get("id");
      const base = url.searchParams.get("base");
      const head = url.searchParams.get("head");
      if (!id || !base || !head) {
        throw new BadRequest("id, base, and head query parameters are required");
      }
      const { parent } = await review.commitParentFor(
        dir,
        resolved,
        url.searchParams.get("parent"),
      );
      const whitespaceMode = isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown";
      const baseRev = parent ?? git.EMPTY_TREE_SHA;
      const payload = await moveService.getMoveComparison({
        repoDir: dir,
        baseRev,
        headRev: resolved,
        id,
        expectedBase: base,
        expectedHead: head,
        whitespaceMode,
        prRef: change,
      });
      return sendJson(res, 200, payload);
    }

    const commitMovesMatch = /^commits\/([0-9a-f]{7,64})\/moves$/.exec(tail);
    if (commitMovesMatch?.[1]) {
      const oid = commitMovesMatch[1];
      const resolved = (
        await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${oid}^{commit}`]))
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const { parent } = await review.commitParentFor(
        dir,
        resolved,
        url.searchParams.get("parent"),
      );
      const whitespaceMode = isWhitespaceHidden(url.searchParams.get("ws")) ? "hidden" : "shown";
      const baseRev = parent ?? git.EMPTY_TREE_SHA;
      if (baseRev === git.EMPTY_TREE_SHA) {
        return sendJson(res, 200, {
          base: baseRev,
          head: resolved,
          moves: [],
          limited: false,
          complete: true,
          skippedFiles: 0,
          skippedPaths: [],
        } satisfies MovesResponse);
      }
      const payload = await moveService.getMoves({
        repoDir: dir,
        baseRev,
        headRev: resolved,
        whitespaceMode,
        prRef: change,
        scopeParam: `commit:${resolved}`,
      });
      return sendJson(res, 200, payload);
    }

    const commitSymbolsMatch = /^commits\/([0-9a-f]{7,64})\/symbols$/.exec(tail);
    if (commitSymbolsMatch?.[1]) {
      const oid = commitSymbolsMatch[1];
      const resolved = (
        await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${oid}^{commit}`]))
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const path = requireRepoPath(url.searchParams.get("path"));
      const ignoreWhitespace = isWhitespaceHidden(url.searchParams.get("ws"));
      const diff = await review.commitDiffFor(dir, resolved, {
        path,
        ignoreWhitespace,
        parent: url.searchParams.get("parent"),
      });
      repoRead.rememberDiffResponses(dir, [diff]);
      const diffFile =
        diff.files.find((f) => f.path === path || f.oldPath === path || f.displayPath === path) ??
        diff.files[0];
      const payload = await repoRead.buildFileSymbolsPayload(dir, {
        change,
        leftRev: diff.revs.left === git.EMPTY_TREE_SHA ? "" : diff.revs.left,
        rightRev: diff.revs.right,
        diffFile,
        path,
        whitespaceMode: ignoreWhitespace ? "hidden" : "shown",
        onFormattingComplete: () => {
          publishFormattingUpdated(change, {
            scope: `commit:${resolved}`,
            path,
          });
        },
      });
      return sendJson(res, 200, payload);
    }

    const commitDiffMatch = /^commits\/([0-9a-f]{7,64})\/diff$/.exec(tail);
    if (commitDiffMatch?.[1]) {
      const oid = commitDiffMatch[1];
      const resolved = (
        await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${oid}^{commit}`]))
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const path = url.searchParams.get("path")
        ? requireRepoPath(url.searchParams.get("path"))
        : undefined;
      const context = requireContext(url.searchParams.get("context"));
      const ignoreWhitespace = isWhitespaceHidden(url.searchParams.get("ws"));
      const diff = await review.commitDiffFor(dir, resolved, {
        path,
        context,
        ignoreWhitespace,
        parent: url.searchParams.get("parent"),
      });
      repoRead.rememberDiffResponses(dir, [diff]);
      return sendJson(res, 200, diff);
    }

    const nextMatch = /^commits\/([0-9a-f]{7,64})\/next$/.exec(tail);
    if (nextMatch?.[1]) {
      const resolved = (
        await git.gitOrNull(
          ...git.inDir(dir, ["rev-parse", "--verify", `${nextMatch[1]}^{commit}`]),
        )
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${nextMatch[1]}`);
      const payload: NextCommitPayload = {
        next: await review.commitAfter(dir, resolved, "HEAD"),
      };
      return sendJson(res, 200, payload);
    }

    const commitMatch = /^commits\/([0-9a-f]{7,64})$/.exec(tail);
    if (commitMatch?.[1]) {
      const oid = commitMatch[1];
      const resolved = (
        await git.gitOrNull(...git.inDir(dir, ["rev-parse", "--verify", `${oid}^{commit}`]))
      )?.trim();
      if (!resolved) throw new BadRequest(`unknown commit: ${oid}`);
      const detail = await review.commitDetailFor(
        dir,
        resolved,
        owner,
        repo,
        url.searchParams.get("parent"),
      );
      highlightSides.rememberSpan(dir, detail.parent ?? "", detail.oid, detail.files);
      return sendJson(res, 200, detail);
    }

    return sendJson(res, 404, { error: `unknown route: ${tail}` });
  };

  return serveRepoRead;
};
