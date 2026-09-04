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
    expect(screen.getByTitle("Unsubmitted review comments").textContent).toBe("2");
    expect(screen.getByPlaceholderText("Overall comment…")).toHaveProperty(
      "value",
      "so far so good",
    );
    expect(screen.queryByText(/No pending review/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Discard pending review" }).hasAttribute("disabled"),
    ).toBe(false);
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
});
