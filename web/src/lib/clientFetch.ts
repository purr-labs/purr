// The one way the page calls its server: every request names the client protocol it speaks
// (`X-Purr-Client`), so the server can refuse a page older than itself. An AI request also
// names the secret purr opened the page with (`pageSecret.ts`).
import { CLIENT_PROTOCOL, CLIENT_PROTOCOL_HEADER, PAGE_SECRET_HEADER } from "@purr/api-types";

import { pageSecret } from "./pageSecret.ts";

/** `init`'s headers as a plain record, with the client protocol header set. */
export const withClientHeaders = (headers?: HeadersInit): Record<string, string> => {
  const out: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, name) => {
      out[name] = value;
    });
  } else if (Array.isArray(headers)) {
    for (const [name, value] of headers) out[name] = value;
  } else if (headers) {
    Object.assign(out, headers);
  }
  out[CLIENT_PROTOCOL_HEADER] = CLIENT_PROTOCOL;
  return out;
};

/** An AI route, a change's (`prApiPath`) or purr's own. */
const AI_ROUTE = /^\/api\/(?:pr\/[^/?]+\/)?ai\//;

/** `fetch` for a server route, naming the client protocol. */
export const clientFetch = (path: string, init: RequestInit = {}): Promise<Response> => {
  const headers = withClientHeaders(init.headers);
  const secret = AI_ROUTE.test(path) ? pageSecret() : null;
  if (secret !== null) headers[PAGE_SECRET_HEADER] = secret;
  return fetch(path, { ...init, headers });
};
