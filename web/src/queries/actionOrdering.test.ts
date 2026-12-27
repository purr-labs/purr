import { it, expect, vi, afterEach } from "vitest";
import { queryClient } from "../queryClient.ts";
import {
  fixtureRef as pr,
  makeSession,
  makeFile,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { setReviewed } from "../actions.ts";
import { pendingFor } from "../lib/pendingReview.ts";
import { elsewhere, subscribeElsewhere } from "./snapshot.ts";

afterEach(() => {
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("the notice subscriber sees 0 pending layers when Family B rejects a conflict", async () => {
  vi.useFakeTimers();
  resetUi({ pr, scope: "head", path: "src/widget.ts" });
  const s = makeSession({ snapshotId: "A", headFiles: [makeFile("src/widget.ts")] });
  seedSession(queryClient, pr, s);
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.includes("/reviewed")
              ? {
                  snapshotId: "B",
                  path: "src/widget.ts",
                  views: [],
                  reviewed: true,
                  headChanged: false,
                  summary: s.summary,
                  transactionId: "t1",
                  blocked: [],
                  removedLines: 0,
                }
              : s,
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    ),
  );
  const seen: number[] = [];
  const off = subscribeElsewhere(pr, () => {
    if (elsewhere(pr)) seen.push(pendingFor(pr).length);
  });
  try {
    await setReviewed("src/widget.ts", true);
    expect(seen).toEqual([0]);
  } finally {
    off();
  }
});
