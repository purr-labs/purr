import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { BlamePayload, HistoryPayload } from "@purr/api-types";

import { sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyChurn,
  fixtureRef,
  makeFile,
  makeSession,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { BlamePanel } from "./BlamePanel.tsx";

const session = makeSession({
  repo: "octo/purr",
  base: "base-sha",
  head: "head-sha",
  commits: [
    {
      oid: "c1oid",
      short: "c1oid00",
      author: "octocat",
      date: "2026-08-30",
      subject: "add widget core",
      body: "",
      files: [makeFile("src/widget.ts")],
      reviewedCount: 0,
      churn: emptyChurn,
    },
  ],
});

const blamePayload = (overrides: Partial<BlamePayload> = {}): BlamePayload => ({
  path: "src/widget.ts",
  rev: "head-sha",
  from: 4,
  to: 4,
  lines: [
    {
      line: 4,
      oid: "c1oid",
      short: "c1oid00",
      author: "Octo Cat",
      authorTime: "2026-08-30T00:00:00.000Z",
      summary: "add widget core",
    },
  ],
  ...overrides,
});

const historyPayload = (overrides: Partial<HistoryPayload> = {}): HistoryPayload => ({
  path: "src/widget.ts",
  commits: [
    {
      oid: "c1oid",
      short: "c1oid00",
      author: "Octo Cat",
      date: "2026-08-30T00:00:00.000Z",
      subject: "add widget core",
      path: "src/widget.ts",
    },
    {
      oid: "before-pr-oid",
      short: "before1",
      author: "Old Author",
      date: "2026-01-01T00:00:00.000Z",
      subject: "original scaffold",
      path: "src/widget.ts",
    },
  ],
  ...overrides,
});

/** Routes fetches by URL: /blame vs /history get their own payload. */
const routedFetch = (
  blame: BlamePayload = blamePayload(),
  history: HistoryPayload = historyPayload(),
) =>
  vi.fn((url: string) =>
    Promise.resolve({
      ok: true,
      json: () => Promise.resolve(url.includes("/blame") ? blame : history),
    }),
  );

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
});

const open = (target: {
  path: string;
  side: "LEFT" | "RIGHT" | null;
  line: number | null;
}): void => {
  resetUi({ blamePanelOpen: true, blameTarget: target });
  queryClient.setQueryData(sessionKey(fixtureRef), session);
};

/**
 * The App.tsx global Escape handler resets `blamePanelOpen` (among every
 * other overlay flag) — not exported/renderable in isolation, so this
 * mirrors just that one field, the same convention SearchPanel.test.tsx uses
 * for its own panel-closing Escape check.
 */
const closeOnEscape = (event: KeyboardEvent): void => {
  if (event.key === "Escape") useUi.setState({ blamePanelOpen: false });
};
const installEscapeCloses = (): (() => void) => {
  document.addEventListener("keydown", closeOnEscape);
  return () => document.removeEventListener("keydown", closeOnEscape);
};

describe("BlamePanel", () => {
  it("renders nothing when closed", () => {
    resetUi({ blamePanelOpen: false, blameTarget: null });
    const { container } = renderWithData(<BlamePanel />, { session });
    expect(container.querySelector(".blame-panel")).toBeNull();
  });

  it("renders nothing without a target even if open", () => {
    resetUi({ blamePanelOpen: true, blameTarget: null });
    const { container } = renderWithData(<BlamePanel />, { session });
    expect(container.querySelector(".blame-panel")).toBeNull();
  });

  it("shows a prompt instead of blame data when opened with no line (header History button)", () => {
    open({ path: "src/widget.ts", side: null, line: null });
    vi.stubGlobal("fetch", routedFetch());
    renderWithData(<BlamePanel />, { session });
    expect(screen.getByText(/click a line's/i)).toBeTruthy();
  });

  it("fetches and renders the blamed commit for a specific line, plus the file history", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch());
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getByText("add widget core")).toBeTruthy());
    expect(screen.getByText("Octo Cat")).toBeTruthy();
    // The history list includes both the in-PR commit and the pre-PR one.
    await waitFor(() => expect(screen.getByText("original scaffold")).toBeTruthy());
  });

  it("clicking an in-PR commit selects its scope in the rail", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch());
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getByText("add widget core")).toBeTruthy());
    // c1oid00 is the in-PR commit's short oid; it renders as a button, not a link.
    const button = screen.getAllByRole("button", { name: "c1oid00" })[0];
    expect(button).toBeTruthy();
    fireEvent.click(button!);
    expect(useUi.getState().scope).toBe("c1oid");
  });

  it("Escape closes the panel (blameTarget survives, so reopening remembers it)", () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch());
    const { container } = renderWithData(<BlamePanel />, { session });
    expect(container.querySelector(".blame-panel")).toBeTruthy();

    const uninstall = installEscapeCloses();
    try {
      fireEvent.keyDown(document, { key: "Escape" });
    } finally {
      uninstall();
    }
    expect(useUi.getState().blamePanelOpen).toBe(false);
    expect(useUi.getState().blameTarget).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 4,
    });
  });

  it("a commit outside the PR renders as a GitHub link, not a scope-selecting button", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch());
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getByText("original scaffold")).toBeTruthy());
    const link = screen.getByRole("link", { name: "before1" });
    expect(link.getAttribute("href")).toBe("https://github.com/octo/purr/commit/before-pr-oid");
    expect(link.getAttribute("target")).toBe("_blank");
  });
});
