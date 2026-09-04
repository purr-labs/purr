import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { makeComment, makeReview, makeThread, renderWithData, resetUi } from "../test/fixtures.tsx";
import { ReviewBar } from "./ReviewBar.tsx";

const pendingReview = () =>
  makeReview({
    pending: { id: "PRR_1", body: "so far so good" },
    threads: [
      makeThread({
        comments: [makeComment({ pending: true }), makeComment({ id: "c2", pending: true })],
      }),
    ],
  });

describe("ReviewBar", () => {
  beforeEach(() => resetUi({ drawerOpen: true }));
  afterEach(() => vi.unstubAllGlobals());

  it("renders nothing while closed", () => {
    resetUi({ drawerOpen: false });
    renderWithData(<ReviewBar />);
    expect(screen.queryByText("Submit review")).toBeNull();
  });

  it("with no pending review: explains, and disables only Discard", () => {
    renderWithData(<ReviewBar />);
    expect(screen.getByText(/No pending review/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Discard pending review" }).hasAttribute("disabled"),
    ).toBe(true);
    // Submitting without pending comments is still allowed (a plain Approve).
    expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);
  });

  it("with a pending review: shows the count, body, and enabled actions", () => {
    renderWithData(<ReviewBar />, { review: pendingReview() });
    expect(document.querySelector(".pill")!.textContent).toBe("2");
    expect(screen.getByPlaceholderText("Overall comment…")).toHaveProperty(
      "value",
      "so far so good",
    );
    expect(screen.queryByText(/No pending review/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Discard pending review" }).hasAttribute("disabled"),
    ).toBe(false);
  });

  it("with a pending review: lists each pending comment, path:line first then a snippet", () => {
    const review = makeReview({
      pending: { id: "PRR_1", body: "" },
      threads: [
        makeThread({
          path: "src/widget.ts",
          line: 3,
          comments: [makeComment({ id: "c1", pending: true, body: "**bold** point here" })],
        }),
        makeThread({
          id: "PRRT_2",
          path: "README.md",
          line: 9,
          comments: [makeComment({ id: "c2", pending: true, body: "a".repeat(100) })],
        }),
      ],
    });
    renderWithData(<ReviewBar />, { review });
    const list = screen.getByLabelText("Pending comments");
    const rows = list.querySelectorAll("li");
    expect(rows).toHaveLength(2);
    // File order then line: README.md sorts before src/widget.ts.
    expect(rows[0]?.textContent).toContain("README.md:9");
    expect(rows[1]?.textContent).toContain("src/widget.ts:3");
    // Markdown-stripped and truncated.
    expect(rows[1]?.textContent).toContain("bold point here");
    expect(rows[0]?.textContent?.length).toBeLessThan(120);
  });

  it("an anchor-less pending comment renders as an unclickable row, still counted", () => {
    const review = makeReview({
      pending: { id: "PRR_1", body: "" },
      threads: [
        makeThread({
          path: "README.md",
          line: null,
          originalLine: null,
          side: "RIGHT",
          comments: [makeComment({ id: "c1", pending: true, body: "stray" })],
        }),
      ],
    });
    renderWithData(<ReviewBar />, { review });
    // Counted in the header pill, matching pendingCommentCount.
    expect(document.querySelector(".pill")!.textContent).toBe("1");
    const list = screen.getByLabelText("Pending comments");
    expect(list.querySelectorAll("li")).toHaveLength(1);
    expect(list.textContent).toContain("README.md (no line anchor)");
    expect(list.textContent).toContain("stray");
    // No button — nothing to jump to.
    expect(screen.queryByRole("button", { name: /README\.md/ })).toBeNull();
  });

  it("clicking a pending comment jumps to its file/line and closes the drawer", async () => {
    const review = makeReview({
      pending: { id: "PRR_1", body: "" },
      threads: [
        makeThread({
          path: "src/widget.ts",
          line: 3,
          side: "RIGHT",
          comments: [makeComment({ id: "c1", pending: true, body: "look here" })],
        }),
      ],
    });
    renderWithData(<ReviewBar />, { review });
    fireEvent.click(screen.getByRole("button", { name: /src\/widget\.ts:3/ }));
    const { useUi } = await import("../store.ts");
    expect(useUi.getState().drawerOpen).toBe(false);
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().flashLine).toBe("RIGHT:3");
  });

  it("clicking a pending comment exits folder view — the flash-scroll target only exists in single-file view", async () => {
    // Folder view: `dir` open with the comment's file inside it. A jump that
    // stayed in folder view (e.g. via `selectFile`) would leave DiffPane's
    // flash-scroll effect gated off (`file` is null in folder view) and
    // FolderDiff only scrolls section headers — the flash would never be
    // visible.
    resetUi({ drawerOpen: true, dir: "src", path: "src/widget.ts" });
    const review = makeReview({
      pending: { id: "PRR_1", body: "" },
      threads: [
        makeThread({
          path: "src/widget.ts",
          line: 3,
          side: "RIGHT",
          comments: [makeComment({ id: "c1", pending: true, body: "look here" })],
        }),
      ],
    });
    renderWithData(<ReviewBar />, { review });
    fireEvent.click(screen.getByRole("button", { name: /src\/widget\.ts:3/ }));
    const { useUi } = await import("../store.ts");
    expect(useUi.getState().dir).toBeNull();
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().flashLine).toBe("RIGHT:3");
  });

  it("while submitting: only the clicked button says so, but every action disables", async () => {
    // A fetch that never resolves keeps the bar in its submitting state.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    renderWithData(<ReviewBar />, { review: pendingReview() });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Submitting…" })).toHaveLength(1),
    );
    for (const name of ["Comment", "Request changes", "Discard pending review"]) {
      const button = screen.getByRole("button", { name });
      expect(button.hasAttribute("disabled"), `${name} disabled`).toBe(true);
    }
  });

  it("a failed review load shows the error and disables submission entirely", async () => {
    // Submitting against unknown pending state could split a real pending
    // review — the bar must refuse, not degrade to an empty payload.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("gh exploded")));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ReviewBar />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText(/Couldn't load review data/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("a failed submit surfaces a toast and re-enables the buttons", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ error: "review already submitted" }),
      }),
    );
    renderWithData(<ReviewBar />, { review: pendingReview() });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false),
    );
    const { useUi } = await import("../store.ts");
    expect(useUi.getState().toast).toMatch(/Submit failed: review already submitted/);
  });

  it("marks offline-outbox comments in the pending list with the pending-sync chip", () => {
    renderWithData(<ReviewBar />, {
      review: makeReview({
        threads: [
          makeThread({
            comments: [makeComment({ pending: true })],
          }),
          makeThread({
            id: "local:abc",
            path: "src/offline.ts",
            comments: [
              makeComment({
                id: "local:abc",
                body: "queued while offline",
                pending: true,
                local: true,
                url: null,
              }),
            ],
          }),
        ],
      }),
    });
    // Both count as pending, but only the outbox one carries the chip.
    expect(document.querySelector(".pill")!.textContent).toBe("2");
    const items = screen.getAllByRole("listitem");
    const localItem = items.find((item) => item.textContent?.includes("src/offline.ts"))!;
    expect(localItem.querySelector(".local-chip")?.textContent).toContain("pending sync");
    const syncedItem = items.find((item) => item.textContent?.includes("src/widget.ts"))!;
    expect(syncedItem.querySelector(".local-chip")).toBeNull();
  });
});
