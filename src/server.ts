import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import * as review from "./review.ts";
import type { Session } from "./review.ts";
import * as github from "./github.ts";
import * as store from "./state.ts";
import type {
  CommitView,
  DraftInput,
  PrInfo,
  ReviewedResult,
  SessionPayload,
  Side,
  SubmitEvent,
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

interface CommitCache {
  commits: (session: Session) => CommitView[];
  invalidate: () => void;
}

/** Commit views are several git spawns each, so they are cached until refresh. */
const makeCache = (): CommitCache => {
  let commits: CommitView[] | null = null;
  return {
    commits: (session) => (commits ??= review.commitViews(session)),
    invalidate: () => {
      commits = null;
    },
  };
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

const sessionPayload = (session: Session, cache: CommitCache): SessionPayload => ({
  repo: session.repo,
  base: session.base,
  head: session.head,
  pr: prInfo(session),
  commits: cache.commits(session),
  headFiles: review.headView(session),
  summary: review.summary(session),
  drafts: session.state.drafts,
  reviewBody: session.state.reviewBody,
});

export interface StartServerOptions {
  target?: string;
  port?: number;
  open?: boolean;
}

type RouteHandler = (url: URL, body: unknown) => unknown;

export const startServer = async ({
  target,
  port = 0,
  open = true,
}: StartServerOptions): Promise<Server> => {
  let session = review.openSession(target);
  let cache = makeCache();

  const routes: Record<string, RouteHandler> = {
    "GET /api/session": () => sessionPayload(session, cache),

    "GET /api/diff": (url) =>
      review.diffFor(session, {
        commit: url.searchParams.get("commit") || undefined,
        path: url.searchParams.get("path") || undefined,
        context: requireContext(url.searchParams.get("context")),
      }),

    "GET /api/comments": () => ({
      review: github.reviewComments(session.repo, session.pr.number),
      issue: github.issueComments(session.repo, session.pr.number),
    }),

    "POST /api/reviewed": (url, body): ReviewedResult => {
      const result = review.setFileReviewed(session, asReviewedBody(body));
      cache.invalidate();
      return { ...result, summary: review.summary(session) };
    },

    "POST /api/reviewed/bulk": (url, body) => {
      const { paths, commit, reviewed } = asReviewedBulkBody(body);
      for (const path of paths) {
        review.setFileReviewed(session, { path, commit, reviewed });
      }
      cache.invalidate();
      return { summary: review.summary(session) };
    },

    "POST /api/drafts": (url, body) => {
      const id = store.addDraft(session.state, asDraftInput(body));
      review.persist(session);
      return { id, drafts: session.state.drafts };
    },

    "POST /api/drafts/delete": (url, body) => {
      store.removeDraft(session.state, asDraftDeleteBody(body).id);
      review.persist(session);
      return { drafts: session.state.drafts };
    },

    "POST /api/review-body": (url, body) => {
      session.state.reviewBody = asReviewBodyBody(body).body ?? "";
      review.persist(session);
      return { ok: true };
    },

    "POST /api/reply": (url, body) => {
      const { commentId, body: replyBody } = asReplyBody(body);
      return github.replyToComment(session.repo, session.pr.number, commentId, replyBody);
    },

    "POST /api/sync": () => review.syncViewed(session),

    "POST /api/submit": (url, body) => {
      const response = review.submit(session, asSubmitBody(body));
      return isReviewResponse(response)
        ? { url: response.html_url, state: response.state }
        : { ok: true };
    },

    "POST /api/refresh": () => {
      session = review.openSession(target);
      cache = makeCache();
      return sessionPayload(session, cache);
    },
  };

  const server = createServer(async (req, res) => {
    if (!isSameOrigin(req.headers.origin, req.headers.host)) {
      return sendJson(res, 403, { error: "cross-origin request rejected" });
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return serveStatic(res, url.pathname);
    try {
      const body = req.method === "POST" ? await readBody(req) : null;
      sendJson(res, 200, route(url, body) ?? { ok: true });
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
  console.log(`purr — ${session.repo}#${session.pr.number}: ${session.pr.title}`);
  console.log(`  ${address}`);
  if (open) {
    const { spawn } = await import("node:child_process");
    spawn("open", [address], { stdio: "ignore", detached: true }).unref();
  }
  return server;
};
