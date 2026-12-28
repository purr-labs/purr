// How the server reads a request's body and sends an answer, whichever route it is on: JSON, and
// bytes that came from a change or a comment. Also which hostnames are this machine, which the Host
// and Origin checks and the image rules share. Nothing here knows a change, its host or an account.

import type { IncomingMessage, ServerResponse } from "node:http";
import { BadRequest } from "./scope.ts";

export const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".webmanifest": "application/manifest+json",
};

/** Media types purr serves from PR or comment bytes as themselves: passive images only. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: passive media types set
const PASSIVE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/tiff",
  "image/svg+xml",
]);

/**
 * No script, no subresources, an opaque origin (the policy GitHub's own raw
 * host uses). Bytes from a PR or a comment get it even when opened as a page
 * of their own, so an SVG, or anything else, never runs in purr's origin.
 */
const UNTRUSTED_CONTENT_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** RFC 8187 ext-value encoding: encodeURIComponent plus the four characters it leaves that attr-char forbids. */
const encodeExtValue = (value: string): string =>
  encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Sends bytes that came from a PR or a comment: passive images as themselves, everything else as a download. */
export const sendUntrustedBytes = (
  res: ServerResponse,
  buf: Buffer,
  contentType: string,
  cacheControl: string,
  filename: string,
): void => {
  const mediaType = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  const passive = PASSIVE_MEDIA_TYPES.has(mediaType);
  res.writeHead(200, {
    "content-type": passive ? mediaType : "application/octet-stream",
    ...(passive
      ? {}
      : { "content-disposition": `attachment; filename*=UTF-8''${encodeExtValue(filename)}` }),
    "content-length": buf.length,
    "x-content-type-options": "nosniff",
    "content-security-policy": UNTRUSTED_CONTENT_CSP,
    "cache-control": cacheControl,
  });
  res.end(buf);
};

/** A payload that is not a promise: a promise would serialize as `{}`. */
type Settled<T> = T extends PromiseLike<unknown> ? never : T;

export const sendJson = <T>(res: ServerResponse, status: number, payload: Settled<T>): void => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
};

/**
 * The hard ceiling on a request body. Sized for the largest legitimate one —
 * a 10MB attachment base64-encodes to ~13.4MB — so a runaway or hostile
 * payload can't grow the buffer unbounded. Attachment size itself is checked
 * on the DECODED bytes in src/attachments.ts.
 */
const MAX_BODY_BYTES = 20 * 1024 * 1024;

export const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buffer.byteLength;
    if (total > MAX_BODY_BYTES) {
      // Keep draining instead of throwing straight out of the loop: abandoning
      // a half-read request body makes the client see a socket reset rather
      // than the 400 we're about to send. `resume()` discards the rest without
      // buffering it, so the cap still holds.
      req.resume();
      await new Promise<void>((resolve) => {
        req.once("end", resolve);
        req.once("close", resolve);
        req.once("error", resolve);
      });
      throw new BadRequest("request body is too large");
    }
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest("body must be valid JSON");
  }
};

/**
 * Whether `hostname` is one of the addresses that actually mean "this
 * machine, over loopback" — `localhost`, `127.0.0.0/8`, or `::1`.
 */
export const isLoopbackHostname = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(lower);
};

/** Whether a request of `method` carries a body its route reads. */
export const carriesBody = (method: string | undefined): boolean =>
  ["POST", "PATCH", "PUT", "DELETE"].includes(method ?? "");

export const requestSignal = (res: ServerResponse): AbortSignal => {
  const controller = new AbortController();
  if (res.closed || res.destroyed) {
    controller.abort();
  } else {
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
  }
  return controller.signal;
};

/**
 * `signal` is aborted when the client disconnects before its response is sent —
 * a cancelled fetch, a closed tab, an unmounted component. Handlers that queue
 * work on the user's behalf use it to drop that work; the rest ignore it.
 */
export type RouteHandler = (
  url: URL,
  body: unknown,
  signal: AbortSignal,
  req: IncomingMessage,
  res: ServerResponse,
) => unknown;
