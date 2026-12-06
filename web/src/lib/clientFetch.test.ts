// Every request the page makes names the client protocol, the boot reads included: the server
// tells a current page from an older one by it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIENT_PROTOCOL, CLIENT_PROTOCOL_HEADER } from "@purr/api-types";

import { loadUiState, resetUiState, restoreUiStateTransport, persistGlobal } from "./uiState.ts";

let seen: { path: string; protocol: string | undefined }[] = [];

beforeEach(() => {
  seen = [];
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({ path, protocol: headers.get(CLIENT_PROTOCOL_HEADER) ?? undefined });
      return Promise.resolve(new Response(JSON.stringify({ global: {}, prs: {} })));
    }),
  );
  resetUiState();
  restoreUiStateTransport();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the client protocol header", () => {
  it("goes on the boot reads and the store's writes alike", async () => {
    await loadUiState();
    persistGlobal({ view: "split" });
    await vi.advanceTimersByTimeAsync(300);
    expect(seen.map((call) => call.path)).toEqual([
      "/api/ui-state",
      "/api/whitespace-mode",
      "/api/ui-state/global",
    ]);
    for (const call of seen) expect(call.protocol, call.path).toBe(CLIENT_PROTOCOL);
  });
});
