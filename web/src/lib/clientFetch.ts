// The one way the page calls its server: every request names the client protocol it speaks
// (`X-Purr-Client`), so the server can refuse a page older than itself.
import { CLIENT_PROTOCOL, CLIENT_PROTOCOL_HEADER } from "@purr/api-types";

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

/** `fetch` for a server route, naming the client protocol. */
export const clientFetch = (path: string, init: RequestInit = {}): Promise<Response> =>
  fetch(path, { ...init, headers: withClientHeaders(init.headers) });
