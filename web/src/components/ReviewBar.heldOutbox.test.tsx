import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import { ReviewBar } from "./ReviewBar.tsx";
import { makeReview, makeSession, renderWithData, resetUi, fixtureRef } from "../test/fixtures.tsx";

const acting = vi.hoisted(() => ({ login: null as string | null }));
vi.mock("../queries/auth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queries/auth.ts")>()),
  useActingLogin: () => acting.login,
}));

describe("ReviewBar heldOutbox", () => {
  beforeEach(() => {
    resetUi({ drawerOpen: true, pr: fixtureRef });
    acting.login = "octocat";
  });
  afterEach(() => {
    acting.login = null;
  });

  it("web shows both exact copy strings with the right counts", () => {
    const review = makeReview({
      heldOutbox: [
        {
          owner: { login: "alice" },
          count: 2,
          entryIds: ["entry_1", "entry_2"],
        },
        {
          owner: null,
          count: 3,
          entryIds: ["entry_3", "entry_4", "entry_5"],
        },
      ],
    });

    const session = makeSession({
      viewerLogin: "octocat",
    });

    renderWithData(<ReviewBar />, { review, session });

    // String 1: Foreign owner
    expect(
      screen.getByText("2 comments queued as @alice — sign in as @alice to send them, or discard"),
    ).toBeTruthy();

    // String 2: Legacy (no owner)
    expect(
      screen.getByText(
        "3 comments were queued before purr's update — post them as @octocat, or discard",
      ),
    ).toBeTruthy();
  });

  it("web shows singular copy string for N=1", () => {
    const review = makeReview({
      heldOutbox: [
        {
          owner: { login: "alice" },
          count: 1,
          entryIds: ["entry_1"],
        },
        {
          owner: null,
          count: 1,
          entryIds: ["entry_2"],
        },
      ],
    });

    const session = makeSession({
      viewerLogin: "octocat",
    });

    renderWithData(<ReviewBar />, { review, session });

    expect(
      screen.getByText("1 comment queued as @alice — sign in as @alice to send it, or discard"),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "1 comment was queued before purr's update — post it as @octocat, or discard",
      ),
    ).toBeTruthy();
  });

  it("clicking discard on a held outbox group sends POST .../outbox/discard", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(makeReview({ heldOutbox: [] })),
    });
    vi.stubGlobal("fetch", fetchSpy);

    const review = makeReview({
      heldOutbox: [
        {
          owner: { login: "alice" },
          count: 2,
          entryIds: ["entry_1", "entry_2"],
        },
      ],
    });

    renderWithData(<ReviewBar />, { review });

    const discardBtn = screen.getByRole("button", { name: /^discard$/i });
    fireEvent.click(discardBtn);

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/outbox/discard"),
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ entryIds: ["entry_1", "entry_2"] }),
        }),
      );
    });
  });

  it("clicking adopt on legacy outbox group sends POST .../outbox/adopt", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(makeReview({ heldOutbox: [] })),
    });
    vi.stubGlobal("fetch", fetchSpy);

    const review = makeReview({
      heldOutbox: [
        {
          owner: null,
          count: 3,
          entryIds: ["entry_3", "entry_4", "entry_5"],
        },
      ],
    });

    const session = makeSession({
      viewerLogin: "octocat",
    });

    renderWithData(<ReviewBar />, { review, session });

    const postBtn = screen.getByRole("button", { name: /post/i });
    fireEvent.click(postBtn);

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/outbox/adopt"),
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ entryIds: ["entry_3", "entry_4", "entry_5"] }),
        }),
      );
    });
  });

  it("names the acting identity, not the session's viewer, on Post as", () => {
    acting.login = "jane";
    const review = makeReview({
      heldOutbox: [{ owner: null, count: 1, entryIds: ["entry_1"] }],
    });
    renderWithData(<ReviewBar />, { review, session: makeSession({ viewerLogin: "octocat" }) });
    expect(screen.getByRole("button", { name: "Post as @jane" })).toBeTruthy();
    expect(
      screen.getByText("1 comment was queued before purr's update — post it as @jane, or discard"),
    ).toBeTruthy();
  });
});
