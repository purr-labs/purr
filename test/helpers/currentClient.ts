// Installed for every test file by the test bootstrap (`noRealGitHub.ts`): a request a test sends to a purr server on this machine
// comes from the current client, as every request of the real web client does, so it carries the
// client protocol header (`X-Purr-Client`) unless the test sets that header itself. A test of what
// an outdated page gets sends a different value, or uses `fetchWithoutClient` for none at all.

import { CLIENT_PROTOCOL, CLIENT_PROTOCOL_HEADER } from "@purr/api-types";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

// The fetch this wraps: the bootstrap's own guard, installed before this is.
let realFetch: typeof fetch = (input, init) => fetch(input, init);

const urlOf = (input: RequestInfo | URL): URL | null => {
  try {
    return new URL(input instanceof Request ? input.url : String(input));
  } catch {
    return null;
  }
};

/** `fetch` as an outdated page sends it: no client protocol header is added. */
export const fetchWithoutClient = (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> => realFetch(input, init);

const fetchAsCurrentClient = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = urlOf(input);
  if (url === null || !LOOPBACK.has(url.hostname)) return realFetch(input, init);
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  if (headers.has(CLIENT_PROTOCOL_HEADER)) return realFetch(input, init);
  headers.set(CLIENT_PROTOCOL_HEADER, CLIENT_PROTOCOL);
  return realFetch(input, { ...init, headers });
};

/** Wraps the current `fetch` so loopback requests speak the current client protocol. */
export const installCurrentClient = (): void => {
  realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = fetchAsCurrentClient;
};
