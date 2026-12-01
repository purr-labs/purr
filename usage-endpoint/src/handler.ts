import { USAGE_PATH } from "@purr/constants";
import type { UsageStore } from "./store.ts";
import { isValidReport } from "./validate.ts";

// The largest report the client can build (8 handles of 39 characters and a long
// prerelease version) is about 1 KB; this leaves room for it, and no more.
const MAX_BODY_BYTES = 2048;

const readBodyCapped = async (request: Request, maxBytes: number): Promise<string | null> => {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
};

export const handle = async (request: Request, store: UsageStore, now: Date): Promise<Response> => {
  if (request.method !== "POST") {
    return new Response(null, { status: 405 });
  }

  const url = new URL(request.url);
  if (url.pathname !== USAGE_PATH) {
    return new Response(null, { status: 404 });
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const len = Number(contentLength);
    if (Number.isNaN(len) || len < 0 || len > MAX_BODY_BYTES) {
      return new Response(null, { status: 400 });
    }
  }

  const raw = await readBodyCapped(request, MAX_BODY_BYTES);
  if (raw === null) {
    return new Response(null, { status: 400 });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response(null, { status: 400 });
  }

  if (!isValidReport(body)) {
    return new Response(null, { status: 400 });
  }

  await store.record(body, now);
  return new Response(null, { status: 204 });
};
