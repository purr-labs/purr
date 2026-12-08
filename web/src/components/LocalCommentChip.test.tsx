import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { queryClient } from "../queryClient.ts";
import { emptyReview, fixtureRef, makeSession, resetUi, seedSession } from "../test/fixtures.tsx";
import { LocalCommentChip } from "./DiffPane.tsx";

describe("LocalCommentChip", () => {
  beforeEach(() => {
    resetUi();
    seedSession(queryClient, fixtureRef, makeSession());
  });

  afterEach(() => vi.unstubAllGlobals());

  const stubWrites = () => {
    const writes: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          writes.push({
            url,
            body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      }),
    );
    return writes;
  };

  it("a replay that may have been posted offers Post again and Discard, which requeue or discard its entry", async () => {
    const writes = stubWrites();
    render(<LocalCommentChip comment={{ id: "local:e7", local: true, indeterminate: true }} />);

    expect(screen.getByText(/may not have been posted/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Post again" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.url.split("?")[0]).toBe("/api/pr/L1/outbox/requeue");
    expect(writes[0]!.body).toEqual({ entryIds: ["e7"] });

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]!.url.split("?")[0]).toBe("/api/pr/L1/outbox/discard");
    expect(writes[1]!.body).toEqual({ entryIds: ["e7"] });
  });

  it("a queued entry offers neither", () => {
    render(<LocalCommentChip comment={{ id: "local:e7", local: true }} />);
    expect(screen.queryByRole("button", { name: "Post again" })).toBeNull();
    expect(screen.getByText(/pending sync/)).toBeTruthy();
  });
});
