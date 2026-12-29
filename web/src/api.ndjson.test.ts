import { afterEach, describe, expect, it, vi } from "vitest";

import { apiNdjson, StreamEndedError } from "./api.ts";

afterEach(() => vi.unstubAllGlobals());

/** A body that delivers `lines` and then waits; records whether it was cancelled. */
const body = (lines: string[]) => {
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(new TextEncoder().encode(`${line}\n`));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
};

describe("apiNdjson", () => {
  it("cancels the body when the consumer stops before the end", async () => {
    const { stream, state } = body([
      JSON.stringify({ kind: "walk" }),
      JSON.stringify({ kind: "entry" }),
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(stream))),
    );
    const records = apiNdjson<{ kind: string }>(
      "/api/hosts/github.com/x",
      new AbortController().signal,
    );
    expect((await records.next()).value).toEqual({ kind: "walk" });
    await records.return(undefined);
    expect(state.cancelled).toBe(true);
  });

  it("a body that ends without an end record is an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(`${JSON.stringify({ kind: "walk" })}\n`))),
    );
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const record of apiNdjson<{ kind: string }>(
          "/api/hosts/github.com/x",
          new AbortController().signal,
        )) {
          seen.push(record.kind);
        }
      })(),
    ).rejects.toBeInstanceOf(StreamEndedError);
    expect(seen).toEqual(["walk"]);
  });
});
