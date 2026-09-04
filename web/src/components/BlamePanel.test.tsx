import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { BlamePayload, HistoryPayload, Side } from "@purr/api-types";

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
      checks: null,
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
  truncated: false,
  ...overrides,
});

/**
 * Routes fetches by URL AND records every request made — SHOULD-FIX 6's
 * whole point: the previous version of this mock answered success for
 * anything matching `/blame` or `/history` and never inspected the request
 * itself, so it couldn't tell a correct `rev`/`from`/`to` apart from
 * `scopeRevs` returning garbage (findings 3 and 4 both would have sailed
 * through it). `requests` lets each test assert the exact query string the
 * panel actually sent.
 */
/** Sentinel: this fetch mock rejects (models a network/route failure) instead of answering. */
const FAIL = "FAIL" as const;

const routedFetch = (
  requests: string[],
  blame: BlamePayload | typeof FAIL = blamePayload(),
  history: HistoryPayload | typeof FAIL = historyPayload(),
) =>
  vi.fn((url: string) => {
    requests.push(url);
    if (url.includes("/blame")) {
      if (blame === FAIL) return Promise.reject(new Error("blame fetch failed"));
      return Promise.resolve({ ok: true, json: () => Promise.resolve(blame) });
    }
    if (history === FAIL) return Promise.reject(new Error("history fetch failed"));
    return Promise.resolve({ ok: true, json: () => Promise.resolve(history) });
  });

/** Pulls out one query param from a recorded request URL. */
const paramOf = (url: string, key: string): string | null =>
  new URL(url, "http://x").searchParams.get(key);

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
});

const open = (
  target: { path: string; side: Side | null; line: number | null },
  extra: Parameters<typeof resetUi>[0] = {},
): void => {
  resetUi({ blamePanelOpen: true, blameTarget: target, ...extra });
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
    vi.stubGlobal("fetch", routedFetch([]));
    renderWithData(<BlamePanel />, { session });
    expect(screen.getByText(/click a line's/i)).toBeTruthy();
  });

  it("fetches and renders the blamed commit for a specific line, plus the file history", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    const requests: string[] = [];
    vi.stubGlobal("fetch", routedFetch(requests));
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getByText("add widget core")).toBeTruthy());
    expect(screen.getByText("Octo Cat")).toBeTruthy();
    // The history list includes both the in-PR commit and the pre-PR one.
    await waitFor(() => expect(screen.getByText("original scaffold")).toBeTruthy());
  });

  describe("rev selection per scope and side (findings 3 and 4)", () => {
    it("head scope + RIGHT: blames at the session head", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 }, { scope: "head" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/blame"))).toBe(true));
      const blameReq = requests.find((u) => u.includes("/blame"))!;
      expect(paramOf(blameReq, "path")).toBe("src/widget.ts");
      expect(paramOf(blameReq, "rev")).toBe("head-sha");
      expect(paramOf(blameReq, "from")).toBe("4");
      expect(paramOf(blameReq, "to")).toBe("4");
    });

    it("head scope + LEFT: blames at the session base, not the head", async () => {
      open({ path: "src/widget.ts", side: "LEFT", line: 2 }, { scope: "head" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/blame"))).toBe(true));
      const blameReq = requests.find((u) => u.includes("/blame"))!;
      expect(paramOf(blameReq, "rev")).toBe("base-sha");
      expect(paramOf(blameReq, "from")).toBe("2");
    });

    it("single-commit scope + RIGHT: blames at the commit itself", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 }, { scope: "c1oid" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/blame"))).toBe(true));
      expect(
        paramOf(
          requests.find((u) => u.includes("/blame"))!,
          "rev",
        ),
      ).toBe("c1oid");
    });

    it("single-commit scope + LEFT: blames at the commit's parent (<oid>^)", async () => {
      open({ path: "src/widget.ts", side: "LEFT", line: 2 }, { scope: "c1oid" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/blame"))).toBe(true));
      expect(
        paramOf(
          requests.find((u) => u.includes("/blame"))!,
          "rev",
        ),
      ).toBe("c1oid^");
    });

    // SHOULD-FIX 3's regression: `scopeRevs` used to treat an unrecognized
    // scope (then "overview", now e.g. a stale oid a refresh dropped) as a
    // literal commit oid, requesting `rev=<scope>^` — a guaranteed 400.
    // Blaming at head is the correct fallback: that scope has no diff span.
    it("an unknown scope: falls back to the head span rather than rev=<scope>^", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 }, { scope: "stale-oid" });
      const requests: string[] = [];
      vi.stubGlobal("fetch", routedFetch(requests));
      renderWithData(<BlamePanel />, { session });

      await waitFor(() => expect(requests.some((u) => u.includes("/blame"))).toBe(true));
      const blameReq = requests.find((u) => u.includes("/blame"))!;
      expect(paramOf(blameReq, "rev")).toBe("head-sha");
      expect(paramOf(blameReq, "rev")).not.toContain("stale-oid");
      const historyReq = requests.find((u) => u.includes("/history"))!;
      expect(paramOf(historyReq, "rev")).toBe("head-sha");
    });
  });

  describe("error branches", () => {
    it("shows a load error for a failed blame fetch", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
      vi.stubGlobal("fetch", routedFetch([], FAIL));
      renderWithData(<BlamePanel />, { session });
      await waitFor(() => expect(screen.getByText(/Couldn't load blame/)).toBeTruthy());
    });

    it("shows a load error for a failed history fetch", async () => {
      open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
      vi.stubGlobal("fetch", routedFetch([], blamePayload(), FAIL));
      renderWithData(<BlamePanel />, { session });
      await waitFor(() => expect(screen.getByText(/Couldn't load file history/)).toBeTruthy());
    });
  });

  it("a truncated history offers a link to see the rest on GitHub", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([], blamePayload(), historyPayload({ truncated: true })));
    renderWithData(<BlamePanel />, { session });
    await waitFor(() => expect(screen.getByText(/See the full history on GitHub/)).toBeTruthy());
  });

  it("clicking an in-PR commit selects its scope in the rail", async () => {
    open({ path: "src/widget.ts", side: "RIGHT", line: 4 });
    vi.stubGlobal("fetch", routedFetch([]));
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
    vi.stubGlobal("fetch", routedFetch([]));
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
    vi.stubGlobal("fetch", routedFetch([]));
    renderWithData(<BlamePanel />, { session });

    await waitFor(() => expect(screen.getByText("original scaffold")).toBeTruthy());
    const link = screen.getByRole("link", { name: "before1" });
    expect(link.getAttribute("href")).toBe("https://github.com/octo/purr/commit/before-pr-oid");
    expect(link.getAttribute("target")).toBe("_blank");
  });
});
