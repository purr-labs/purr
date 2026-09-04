import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import * as review from "./review.ts";
import type { Session } from "./review.ts";
import * as github from "./github.ts";
import * as store from "./state.ts";
import * as viewedSync from "./viewedSync.ts";
import type { ViewedChange } from "./viewedSync.ts";
import {
  createSessionManager,
  isValidRepoSegment,
  mergeRecentPrs,
  parsePrRef,
  refKey,
  type PrRef,
  type SessionEntry,
} from "./sessions.ts";
import { createPrSearcher, createRecentsProvider, searchedToResult } from "./search.ts";
import type {
  BootPayload,
  DraftInput,
  OpenPrResult,
  PrInfo,
  RecentPr,
  RecentPrsPayload,
  ReviewedBulkResult,
  ReviewedResult,
  SessionPayload,
  Side,
  SubmitEvent,
  SyncStatusPayload,
} from "@purr/api-types";

const WEB_ROOT = fileURLToPath(new URL("../web/dist/", import.meta.url));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

const sendJson = (res: ServerResponse, status: number, payload: unknown): void => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
};

/** Thrown by the request validators below; mapped to an HTTP 400. */
class BadRequest extends Error {}

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest("body must be valid JSON");
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const requireString = (value: unknown, field: string): string => {
  if (typeof value !== "string") throw new BadRequest(`${field} must be a string`);
  return value;
};

const optionalString = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined;
  return requireString(value, field);
};

const requireNumber = (value: unknown, field: string): number => {
  if (typeof value !== "number") throw new BadRequest(`${field} must be a number`);
  return value;
};

/** Line numbers are positive, finite integers — never NaN, Infinity, or fractional. */
const requirePositiveInteger = (value: unknown, field: string): number => {
  const number = requireNumber(value, field);
  if (!Number.isInteger(number) || number <= 0) {
    throw new BadRequest(`${field} must be a positive integer`);
  }
  return number;
};

const requireBoolean = (value: unknown, field: string): boolean => {
  if (typeof value !== "boolean") throw new BadRequest(`${field} must be a boolean`);
  return value;
};

const requireStringArray = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new BadRequest(`${field} must be an array of strings`);
  }
  return value;
};

const optionalSide = (value: unknown, field: string): Side | undefined => {
  if (value === undefined) return undefined;
  if (value !== "LEFT" && value !== "RIGHT") throw new BadRequest(`${field} must be LEFT or RIGHT`);
  return value;
};

const requireStringOrNumber = (value: unknown, field: string): string | number => {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new BadRequest(`${field} must be a string or number`);
  }
  return value;
};

/** The `context` query param on GET /api/diff, defaulting when absent. */
const requireContext = (raw: string | null): number => {
  if (raw === null) return 3;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new BadRequest("context must be a non-negative integer");
  }
  return value;
};

/** The `ws` query param on GET /api/diff: `ws=hide` requests the `-w` variant. */
const isWhitespaceHidden = (raw: string | null): boolean => raw === "hide";

interface ReviewedBody {
  path: string;
  commit?: string;
  reviewed: boolean;
}

const asReviewedBody = (body: unknown): ReviewedBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    path: requireString(body.path, "path"),
    commit: optionalString(body.commit, "commit"),
    reviewed: requireBoolean(body.reviewed, "reviewed"),
  };
};

interface ReviewedBulkBody {
  paths: string[];
  commit?: string;
  reviewed: boolean;
}

const asReviewedBulkBody = (body: unknown): ReviewedBulkBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    paths: requireStringArray(body.paths, "paths"),
    commit: optionalString(body.commit, "commit"),
    reviewed: requireBoolean(body.reviewed, "reviewed"),
  };
};

const asDraftInput = (body: unknown): DraftInput => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    path: requireString(body.path, "path"),
    line: requirePositiveInteger(body.line, "line"),
    side: optionalSide(body.side, "side"),
    body: requireString(body.body, "body"),
  };
};

interface DraftDeleteBody {
  id: string;
}

const asDraftDeleteBody = (body: unknown): DraftDeleteBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { id: requireString(body.id, "id") };
};

interface ReviewBodyBody {
  body?: string;
}

const asReviewBodyBody = (body: unknown): ReviewBodyBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { body: optionalString(body.body, "body") };
};

interface ReplyBody {
  commentId: string | number;
  body: string;
}

const asReplyBody = (body: unknown): ReplyBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    commentId: requireStringOrNumber(body.commentId, "commentId"),
    body: requireString(body.body, "body"),
  };
};

interface SubmitBody {
  event: SubmitEvent;
  body?: string;
}

const requireSubmitEvent = (value: unknown, field: string): SubmitEvent => {
  if (value !== "COMMENT" && value !== "APPROVE" && value !== "REQUEST_CHANGES") {
    throw new BadRequest(`${field} must be one of COMMENT, APPROVE, REQUEST_CHANGES`);
  }
  return value;
};

const asSubmitBody = (body: unknown): SubmitBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    event: requireSubmitEvent(body.event, "event"),
    body: optionalString(body.body, "body"),
  };
};

/** Type guard for the shape of the review-submission response we rely on. */
const isReviewResponse = (value: unknown): value is { html_url: string; state: string } =>
  isRecord(value) && typeof value.html_url === "string" && typeof value.state === "string";

/** `execFileSync` failures carry `stderr` as a string or Buffer; other shapes aren't stringified. */
const stringifyStderr = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (value instanceof Buffer) return value.toString();
  return undefined;
};

/**
 * The server binds loopback on a random port, but any web page can still fire
 * no-preflight requests at it. An `Origin` header whose host disagrees with the
 * request's own `Host` header didn't come from this app, so it's rejected.
 * Requests with no `Origin` (same-origin navigations, curl, the CLI) are allowed.
 */
const isSameOrigin = (
  originHeader: string | undefined,
  hostHeader: string | undefined,
): boolean => {
  if (!originHeader) return true;
  if (!hostHeader) return false;
  try {
    return new URL(originHeader).host === hostHeader;
  } catch {
    return false;
  }
};

const serveStatic = async (res: ServerResponse, pathname: string): Promise<void> => {
  const relative = normalize(pathname === "/" ? "index.html" : pathname.slice(1));
  if (relative.startsWith("..")) return sendJson(res, 403, { error: "forbidden" });
  try {
    const body = await readFile(join(WEB_ROOT, relative));
    res.writeHead(200, { "content-type": MIME[extname(relative)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
};

/** The subset of `Session.pr` the client reads. */
const prInfo = (session: Session): PrInfo => ({
  number: session.pr.number,
  title: session.pr.title,
  body: session.pr.body,
  url: session.pr.url,
  author: session.pr.author?.login,
  baseRefName: session.pr.baseRefName,
  headRefName: session.pr.headRefName,
  isDraft: session.pr.isDraft,
  state: session.pr.state,
  reviewDecision: session.pr.reviewDecision,
  additions: session.pr.additions,
  deletions: session.pr.deletions,
});

const sessionPayload = ({ session, commitViews }: SessionEntry): SessionPayload => ({
  repo: session.repo,
  base: session.base,
  head: session.head,
  pr: prInfo(session),
  commits: commitViews(),
  headFiles: review.headView(session),
  summary: review.summary(session),
  drafts: session.state.drafts,
  reviewBody: session.state.reviewBody,
});

/**
 * Fires the implicit Viewed push for `changes` off the request path — never
 * awaited by a route handler, so a `gh` GraphQL round-trip never delays a
 * reviewed-toggle response. `viewedSync.pushViewedChanges` never rejects
 * (failures are tracked for the next call's retry), but the promise is still
 * caught defensively rather than left floating.
 */
const pushImplicitViewed = (session: Session, ref: PrRef, changes: ViewedChange[]): void => {
  if (changes.length === 0) return;
  viewedSync.pushViewedChanges(refKey(ref), session.pr.id, changes).catch(() => {});
};

/** `/api/pr/:owner/:repo/:number/<tail>` — the PR-scoped route shape. */
const PR_PATH = /^\/api\/pr\/([\w.-]+)\/([\w.-]+)\/(\d+)\/(.+)$/;

export interface PrPathMatch {
  ref: PrRef;
  tail: string;
}

export const parsePrPath = (pathname: string): PrPathMatch | null => {
  const match = PR_PATH.exec(pathname);
  if (!match?.[1] || !match[2] || !match[3] || !match[4]) return null;
  // `..` and leading-`-` segments must never reach path joins or gh argv.
  if (!isValidRepoSegment(match[1]) || !isValidRepoSegment(match[2])) return null;
  return {
    // GitHub names are case-insensitive; canonicalize so case-variant URLs
    // hit the same session and the same state file.
    ref: { owner: match[1].toLowerCase(), repo: match[2].toLowerCase(), number: Number(match[3]) },
    tail: match[4],
  };
};

export interface StartServerOptions {
  /** The PR to pre-open at launch; omit to start sessionless. */
  initial?: PrRef | null;
  port?: number;
  open?: boolean;
}

type RouteHandler = (url: URL, body: unknown) => unknown;
type PrRouteHandler = (entry: SessionEntry, ref: PrRef, url: URL, body: unknown) => unknown;

interface OpenBody {
  ref: string;
}

const asOpenBody = (body: unknown): OpenBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { ref: requireString(body.ref, "ref") };
};

/**
 * Saved purr sessions plus the cwd repo's open PRs, scoped by gh's base-repo
 * resolution (upstream over origin), so fork clones list the base repo's PRs.
 * gh being unauthenticated or offline degrades to saved sessions only. The
 * gh calls are async — this runs on request paths, where a synchronous gh
 * exec would stall every other request for its duration.
 */
const recentPrs = async (): Promise<RecentPr[]> => {
  const cwdRepo = await github.currentRepoOrNullAsync();
  let openPrs: github.PullRequestListItem[] = [];
  if (cwdRepo) {
    try {
      openPrs = await github.listPullRequestsAsync();
    } catch {
      // degrade to saved sessions
    }
  }
  return mergeRecentPrs(store.listSessions(), cwdRepo, openPrs);
};

export const startServer = async ({
  initial = null,
  port = 0,
  open = true,
}: StartServerOptions): Promise<Server> => {
  const sessions = createSessionManager();
  const searchPrs = createPrSearcher({
    // Recents ride a 30s single-flight cache: typing must not re-run gh.
    recents: createRecentsProvider(recentPrs),
    remote: async (query) => {
      const { hits, error } = await github.searchPullRequests(query);
      const prs = hits.flatMap((hit) => searchedToResult(hit) ?? []);
      return error === undefined ? { prs } : { prs, error };
    },
  });
  // Pre-opening before listen keeps today's behavior: a broken PR ref fails
  // the launch rather than a later request.
  const initialEntry = initial ? await sessions.open(initial) : null;

  const prRoutes: Record<string, PrRouteHandler> = {
    "GET session": (entry) => sessionPayload(entry),

    "GET diff": ({ session }, ref, url) =>
      review.diffFor(session, {
        commit: url.searchParams.get("commit") || undefined,
        path: url.searchParams.get("path") || undefined,
        context: requireContext(url.searchParams.get("context")),
        ignoreWhitespace: isWhitespaceHidden(url.searchParams.get("ws")),
      }),

    "GET comments": ({ session }) => ({
      review: github.reviewComments(session.repo, session.pr.number),
      issue: github.issueComments(session.repo, session.pr.number),
    }),

    "POST reviewed": (entry, ref, url, body): ReviewedResult => {
      const result = review.setFileReviewed(entry.session, asReviewedBody(body));
      sessions.invalidateViews(ref);
      if (result.headChanged) {
        pushImplicitViewed(entry.session, ref, [{ path: result.path, reviewed: result.reviewed }]);
      }
      return { ...result, summary: review.summary(entry.session) };
    },

    "POST reviewed/bulk": (entry, ref, url, body): ReviewedBulkResult => {
      const { paths, commit, reviewed } = asReviewedBulkBody(body);
      const changes: ViewedChange[] = [];
      for (const path of paths) {
        const result = review.setFileReviewed(entry.session, { path, commit, reviewed });
        if (result.headChanged) changes.push({ path, reviewed: result.reviewed });
      }
      sessions.invalidateViews(ref);
      pushImplicitViewed(entry.session, ref, changes);
      return { summary: review.summary(entry.session), syncPaths: changes.map((c) => c.path) };
    },

    "GET sync-status": (entry, ref): SyncStatusPayload => viewedSync.syncStatus(refKey(ref)),

    "POST drafts": ({ session }, ref, url, body) => {
      const id = store.addDraft(session.state, asDraftInput(body));
      review.persist(session);
      return { id, drafts: session.state.drafts };
    },

    "POST drafts/delete": ({ session }, ref, url, body) => {
      store.removeDraft(session.state, asDraftDeleteBody(body).id);
      review.persist(session);
      return { drafts: session.state.drafts };
    },

    "POST review-body": ({ session }, ref, url, body) => {
      session.state.reviewBody = asReviewBodyBody(body).body ?? "";
      review.persist(session);
      return { ok: true };
    },

    "POST reply": ({ session }, ref, url, body) => {
      const { commentId, body: replyBody } = asReplyBody(body);
      return github.replyToComment(session.repo, session.pr.number, commentId, replyBody);
    },

    "POST submit": ({ session }, ref, url, body) => {
      const response = review.submit(session, asSubmitBody(body));
      return isReviewResponse(response)
        ? { url: response.html_url, state: response.state }
        : { ok: true };
    },

    "POST refresh": async (entry, ref) => {
      sessions.invalidate(ref);
      return sessionPayload(await sessions.open(ref));
    },
  };

  const routes: Record<string, RouteHandler> = {
    "GET /api/boot": (): BootPayload => ({ initialPr: initial }),

    "GET /api/prs/recent": async (): Promise<RecentPrsPayload> => ({ prs: await recentPrs() }),

    "GET /api/prs/search": (url) => searchPrs(url.searchParams.get("q") ?? ""),

    "POST /api/pr/open": async (url, body): Promise<OpenPrResult> => {
      const { ref: text } = asOpenBody(body);
      // Bare numbers scope to gh's resolved base repo (upstream in a fork).
      const ref = parsePrRef(text, github.currentRepoOrNull());
      if (!ref) throw new BadRequest(`cannot parse PR reference: ${text}`);
      return { ref, session: sessionPayload(await sessions.open(ref)) };
    },
  };

  const server = createServer(async (req, res) => {
    if (!isSameOrigin(req.headers.origin, req.headers.host)) {
      return sendJson(res, 403, { error: "cross-origin request rejected" });
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const body = req.method === "POST" ? await readBody(req) : null;
      const route = routes[`${req.method} ${url.pathname}`];
      if (route) return sendJson(res, 200, (await route(url, body)) ?? { ok: true });
      const scoped = parsePrPath(url.pathname);
      const prRoute = scoped && prRoutes[`${req.method} ${scoped.tail}`];
      if (scoped && prRoute) {
        const entry = await sessions.open(scoped.ref);
        return sendJson(res, 200, (await prRoute(entry, scoped.ref, url, body)) ?? { ok: true });
      }
      return await serveStatic(res, url.pathname);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const detail =
        isRecord(error) && "stderr" in error ? stringifyStderr(error.stderr) : undefined;
      const status = error instanceof BadRequest ? 400 : 500;
      sendJson(res, status, { error: message, detail });
    }
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
  const serverAddress = server.address();
  if (serverAddress === null || typeof serverAddress === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  const address = `http://127.0.0.1:${serverAddress.port}`;
  if (initialEntry) {
    const { session } = initialEntry;
    console.log(`purr — ${session.repo}#${session.pr.number}: ${session.pr.title}`);
  } else {
    console.log("purr — no PR open; pick one in the UI");
  }
  console.log(`  ${address}`);
  if (open) {
    const { spawn } = await import("node:child_process");
    spawn("open", [address], { stdio: "ignore", detached: true }).unref();
  }
  return server;
};
