import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { BlobPayload } from "@purr/api-types";

import { makeSession, renderWithData, resetUi } from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";
import { openBlobPanel, useUi } from "../store.ts";
import { FindBar } from "./FindBar.tsx";
import { findController } from "../lib/findController.ts";
import { capturePlace } from "../navRegistry.ts";
import { BlobPane } from "./BlobPane.tsx";

// Lookups keep their answers in the shared query cache.
afterEach(() => queryClient.clear());

const session = makeSession({
  repo: "octo/purr",
  base: "base-sha",
  head: "head-sha",
});

const blobData: BlobPayload = {
  owner: "octo",
  repo: "purr",
  rev: "c1oid00000000000000000000000000000000000",
  oid: "c1oid00000000000000000000000000000000000",
  path: "src/widget.ts",
  content: "const a = 1;\nconst b = 2;\nconst c = 3;\n",
  lines: ["const a = 1;", "const b = 2;", "const c = 3;"],
  totalLines: 3,
  binary: false,
  size: 39,
};

describe("BlobPane", () => {
  it("renders the historical file lines and line numbers", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", blobData.rev, 2);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        ok: true,
        json: async () => blobData,
      }),
    );

    renderWithData(<BlobPane panelId={panelId} />, { session });

    await waitFor(() => expect(screen.queryByRole("table")).toBeTruthy());
    expect(screen.getByText("src/widget.ts")).toBeTruthy();
    expect(screen.getByText("@c1oid00")).toBeTruthy();
    expect(screen.getByText((_content, node) => node?.textContent === "const a = 1;")).toBeTruthy();
    expect(screen.getByText((_content, node) => node?.textContent === "const b = 2;")).toBeTruthy();
    expect(screen.getByText((_content, node) => node?.textContent === "const c = 3;")).toBeTruthy();
  });

  it("offers 'Commit changes' button that opens the commit session", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", blobData.rev, 2);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        ok: true,
        json: async () => blobData,
      }),
    );

    renderWithData(<BlobPane panelId={panelId} />, { session });

    await waitFor(() => expect(screen.queryByRole("table")).toBeTruthy());
    const commitBtn = screen.getByRole("button", { name: "Open commit" });
    expect(commitBtn).toBeTruthy();
    fireEvent.click(commitBtn);

    expect(useUi.getState().activeCommit?.oid).toBe(blobData.rev);
    expect(useUi.getState().activeCommit?.owner).toBe("octo");
    expect(useUi.getState().activeCommit?.repo).toBe("purr");
  });

  it("handles binary file indication", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/logo.png", blobData.rev);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        ok: true,
        json: async () => ({
          ...blobData,
          path: "src/logo.png",
          binary: true,
          lines: [],
        }),
      }),
    );

    renderWithData(<BlobPane panelId={panelId} />, { session });

    await waitFor(() =>
      expect(screen.getByText("Binary file cannot be displayed in text viewer.")).toBeTruthy(),
    );
  });
});

const clickBefore = async (): Promise<void> => {
  await waitFor(() =>
    expect(screen.getAllByRole("button", { name: "Blame before this change" })).toHaveLength(2),
  );
  fireEvent.click(screen.getAllByRole("button", { name: "Blame before this change" })[1]!);
};

describe("BlobPane blame", () => {
  const c1 = blobData.rev;
  const parent = "p".repeat(40);
  const blame = (overrides: Record<string, unknown> = {}) => ({
    path: "src/widget.ts",
    rev: c1,
    from: 1,
    to: 3,
    ignoredRevs: 0,
    ignoredUnavailable: 0,
    ignoredInvalid: 0,
    ignoreList: null,
    history: "full",
    lines: [
      {
        line: 1,
        originalLine: 1,
        oid: "a".repeat(40),
        short: "aaaaaaa",
        author: "Ann",
        authorTime: "x",
        summary: "first",
        pathAtCommit: "src/widget.ts",
        boundary: true,
        noEarlier: "root",
      },
      {
        line: 2,
        originalLine: 5,
        oid: "b".repeat(40),
        short: "bbbbbbb",
        author: "Bob",
        authorTime: "x",
        summary: "second",
        pathAtCommit: "src/widget.ts",
        previous: { oid: parent, path: "src/widget.ts" },
      },
      {
        line: 3,
        originalLine: 6,
        oid: "b".repeat(40),
        short: "bbbbbbb",
        author: "Bob",
        authorTime: "x",
        summary: "second",
        pathAtCommit: "src/widget.ts",
        previous: { oid: parent, path: "src/widget.ts" },
      },
    ],
    ...overrides,
  });

  const routed = (requests: string[], before: unknown) =>
    vi.fn().mockImplementation(async (url: string) => {
      requests.push(url);
      if (url.includes("/line-before")) return { status: 200, ok: true, json: async () => before };
      if (url.includes("/blame")) return { status: 200, ok: true, json: async () => blame() };
      if (url.includes("/diff"))
        return {
          status: 200,
          ok: true,
          json: async () => ({ files: [], revs: { left: "x", right: "y" }, whitespaceOnly: false }),
        };
      return { status: 200, ok: true, json: async () => blobData };
    });

  it("shows each block's commit once, through the repository blame route", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    const requests: string[] = [];
    vi.stubGlobal("fetch", routed(requests, null));
    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await waitFor(() => expect(screen.getByText("bbbbbbb")).toBeTruthy());
    expect(screen.getAllByText("bbbbbbb")).toHaveLength(1);
    const blameRequest = requests.find((url) => url.includes("/blame"))!;
    expect(blameRequest).toContain("/api/repos/octo/purr/blame");
    expect(blameRequest).toContain("ignoreRevs=1");
    // A root commit's block can't go back.
    const backs = screen.getAllByRole("button", { name: "Blame before this change" });
    expect(backs[0]!.hasAttribute("disabled")).toBe(true);
    expect(backs[1]!.hasAttribute("disabled")).toBe(false);
  });

  it("Blame before this change opens the parent at the line, says how certain, and goes back and forward", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      routed(requests, {
        kind: "likely",
        parent,
        path: "src/old.ts",
        line: 4,
        confidence: "likely",
        shape: "line",
      }),
    );
    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Blame before this change" })).toHaveLength(2),
    );
    const controller = findController(panelId);
    const originalDoc = controller.getSnapshot().docId;
    fireEvent.click(screen.getAllByRole("button", { name: "Blame before this change" })[1]!);
    await waitFor(() => expect(screen.getByText("Likely previous version")).toBeTruthy());
    const lookup = new URL(
      requests.find((url) => url.includes("/line-before"))!,
      "http://x",
    ).searchParams;
    expect([lookup.get("rev"), lookup.get("path"), lookup.get("line")]).toEqual([
      "b".repeat(40),
      "src/widget.ts",
      "5",
    ]);
    expect(screen.getByText("src/old.ts")).toBeTruthy();
    await waitFor(() => expect(controller.getSnapshot().docId).not.toBe(originalDoc));
    expect(screen.getByText(`@${parent.slice(0, 7)}`)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText("src/widget.ts")).toBeTruthy();
    await waitFor(() => expect(controller.getSnapshot().docId).toBe(originalDoc));
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(screen.getByText("src/old.ts")).toBeTruthy();
  });

  it("a nearest line says the line was rewritten", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    vi.stubGlobal("fetch", routed([], { kind: "nearest", parent, path: "src/widget.ts", line: 4 }));
    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Blame before this change" })).toHaveLength(2),
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Blame before this change" })[1]!);
    await waitFor(() =>
      expect(
        screen.getByText("This line was rewritten here — showing the nearest line"),
      ).toBeTruthy(),
    );
  });

  /** A line-before lookup that answers when the test says so. */
  const held = () => {
    const pending: ((value: unknown) => void)[] = [];
    return {
      answer: (value: unknown) => pending.shift()?.(value),
      fetch: (requests: string[], first?: unknown) =>
        vi.fn().mockImplementation(async (url: string) => {
          requests.push(url);
          if (url.includes("/line-before")) {
            const value =
              first !== undefined && requests.filter((u) => u.includes("/line-before")).length === 1
                ? first
                : await new Promise((resolve) => pending.push(resolve));
            return { status: 200, ok: true, json: async () => value };
          }
          // Each file it goes back to is blamed to a commit of its own, so a
          // lookup there is a new question, not an answer the cache kept.
          if (url.includes("/blame") && !url.includes("src%2Fwidget.ts")) {
            const data = blame();
            data.lines = data.lines.map((line) =>
              line.boundary ? line : { ...line, oid: "d".repeat(40), short: "ddddddd" },
            );
            return { status: 200, ok: true, json: async () => data };
          }
          return routed([], null)(url);
        }),
    };
  };

  it("a lookup that answers after the panel moved on is dropped", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    const lookup = held();
    vi.stubGlobal("fetch", lookup.fetch([]));
    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await clickBefore();
    act(() =>
      useUi.setState((state) => ({
        panels: {
          ...state.panels,
          panels: state.panels.panels.map((panel) =>
            panel.id === panelId ? { ...panel, path: "src/other.ts" } : panel,
          ),
        },
      })),
    );
    await act(async () =>
      lookup.answer({ kind: "exact", parent, path: "src/stale.ts", line: 4, confidence: "exact" }),
    );
    expect(screen.getByText("src/other.ts")).toBeTruthy();
    expect(screen.queryByText("src/stale.ts")).toBeNull();
  });

  it("a lookup that answers after Back is dropped", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    const lookup = held();
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      lookup.fetch(requests, {
        kind: "exact",
        parent,
        path: "src/old.ts",
        line: 4,
        confidence: "exact",
      }),
    );
    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await clickBefore();
    await waitFor(() => expect(screen.getByText("src/old.ts")).toBeTruthy());
    await clickBefore();
    await waitFor(() =>
      expect(requests.filter((url) => url.includes("/line-before"))).toHaveLength(2),
    );
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await act(async () =>
      lookup.answer({ kind: "exact", parent, path: "src/older.ts", line: 2, confidence: "exact" }),
    );
    expect(screen.getByText("src/widget.ts")).toBeTruthy();
    expect(screen.queryByText("src/older.ts")).toBeNull();
  });

  it("a lookup that answers after Back and Forward is dropped, though the pane is back", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    const lookup = held();
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      lookup.fetch(requests, {
        kind: "exact",
        parent,
        path: "src/old.ts",
        line: 4,
        confidence: "exact",
      }),
    );
    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await clickBefore();
    await waitFor(() => expect(screen.getByText("src/old.ts")).toBeTruthy());
    await clickBefore();
    await waitFor(() =>
      expect(requests.filter((url) => url.includes("/line-before"))).toHaveLength(2),
    );
    // Away and back again: the same visit, but the lookup was overtaken.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    await act(async () =>
      lookup.answer({ kind: "exact", parent, path: "src/older.ts", line: 2, confidence: "exact" }),
    );
    expect(screen.getByText("src/old.ts")).toBeTruthy();
    expect(screen.queryByText("src/older.ts")).toBeNull();
  });

  it("a block one pane learns can't go back is disabled in every pane showing it", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const one = openBlobPanel("src/widget.ts", c1, 2);
    const two = openBlobPanel("src/widget.ts", "other-revision", 2);
    vi.stubGlobal("fetch", routed([], { kind: "none", reason: "binary" }));
    renderWithData(
      <>
        <BlobPane panelId={one} />
        <BlobPane panelId={two} />
      </>,
      { session, client: queryClient },
    );
    for (const toggle of await screen.findAllByRole("button", { name: "Blame" })) {
      fireEvent.click(toggle);
    }
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Blame before this change" })).toHaveLength(4),
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Blame before this change" })[1]!);
    await waitFor(() =>
      expect(
        screen
          .getAllByRole("button", { name: "Blame before this change" })
          .map((button) => button.hasAttribute("disabled")),
      ).toEqual([true, true, true, true]),
    );
  });

  it("of two lookups in flight, the later click wins", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    const pending: ((value: unknown) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/line-before")) {
          const value = await new Promise((resolve) => pending.push(resolve));
          return { status: 200, ok: true, json: async () => value };
        }
        if (url.includes("/blame")) {
          // Line 3 is its own commit: two blocks that can each go back.
          const data = blame();
          data.lines[2] = { ...data.lines[2]!, oid: "d".repeat(40), short: "ddddddd" };
          return { status: 200, ok: true, json: async () => data };
        }
        return routed([], null)(url);
      }),
    );
    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Blame before this change" })).toHaveLength(3),
    );
    const buttons = screen.getAllByRole("button", { name: "Blame before this change" });
    fireEvent.click(buttons[1]!);
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.click(buttons[2]!);
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () =>
      pending[0]!({ kind: "exact", parent, path: "src/stale.ts", line: 1, confidence: "exact" }),
    );
    await act(async () =>
      pending[1]!({ kind: "exact", parent, path: "src/wanted.ts", line: 2, confidence: "exact" }),
    );
    expect(screen.getByText("src/wanted.ts")).toBeTruthy();
    expect(screen.queryByText("src/stale.ts")).toBeNull();
  });

  it("a lookup that ran out of time says to try again", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    vi.stubGlobal("fetch", routed([], { kind: "retry", reason: "paused" }));
    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await clickBefore();
    await waitFor(() =>
      expect(screen.getByText("Taking longer than expected — try again")).toBeTruthy(),
    );
    expect(
      screen
        .getAllByRole("button", { name: "Blame before this change" })[1]!
        .hasAttribute("disabled"),
    ).toBe(false);
  });

  it("splits one commit's lines into blocks where they weren't together in it", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    const lines = blame().lines.map((line, i) => ({
      ...line,
      oid: "b".repeat(40),
      short: "bbbbbbb",
      boundary: undefined,
      previous: { oid: parent, path: "src/widget.ts" },
      originalLine: [1, 4, 5][i],
    }));
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation(async (url: string) =>
          url.includes("/blame")
            ? { status: 200, ok: true, json: async () => blame({ lines }) }
            : routed([], null)(url),
        ),
    );
    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await waitFor(() => expect(screen.getAllByText("bbbbbbb")).toHaveLength(2));
    expect(screen.getAllByRole("button", { name: "Blame before this change" })).toHaveLength(2);
  });

  it("says when blame failed and retries", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    let failing = true;
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation(async (url: string) =>
          url.includes("/blame") && failing
            ? { status: 400, ok: false, json: async () => ({ error: "blame broke" }) }
            : routed([], null)(url),
        ),
    );
    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await waitFor(() =>
      expect(screen.getByText(/Couldn't load blame: .*blame broke/)).toBeTruthy(),
    );
    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("bbbbbbb")).toBeTruthy());
    expect(screen.queryByText(/Couldn't load blame/)).toBeNull();
  });

  it("a block the server can't go back from is disabled, saying why", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    vi.stubGlobal("fetch", routed([], { kind: "none", reason: "created" }));
    renderWithData(<BlobPane panelId={panelId} />, { session, client: queryClient });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await clickBefore();
    await waitFor(() =>
      expect(
        screen
          .getAllByRole("button", { name: "Blame before this change" })[1]!
          .hasAttribute("disabled"),
      ).toBe(true),
    );
  });

  it("scrolls the line it went back to into view", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
    const longer = { ...blobData, lines: ["one", "two", "three", "four", "five"], totalLines: 5 };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) =>
        url.includes("/line-before") || url.includes("/blame") || url.includes("/diff")
          ? routed([], {
              kind: "exact",
              parent,
              path: "src/old.ts",
              line: 4,
              confidence: "exact",
            })(url)
          : { status: 200, ok: true, json: async () => longer },
      ),
    );
    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await clickBefore();
    await waitFor(() => expect(screen.getByText("src/old.ts")).toBeTruthy());
    await waitFor(() =>
      expect(
        scrolled.mock.contexts.some(
          (row) => row instanceof HTMLElement && row.textContent?.startsWith("4four"),
        ),
      ).toBe(true),
    );
    scrolled.mockRestore();
  });

  it("capturePlace records the scrolled visible line when the reader scrolled away from targetLine", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", blobData.rev, 1);
    const longer: BlobPayload = {
      ...blobData,
      lines: ["one", "two", "three", "four", "five"],
      totalLines: 5,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        ok: true,
        json: async () => longer,
      }),
    );

    const { container } = renderWithData(<BlobPane panelId={panelId} />, { session });
    await waitFor(() => expect(screen.queryByRole("table")).toBeTruthy());

    // Initially at top: preserves targetLine = 1.
    expect(capturePlace()).toEqual({
      kind: "blob",
      panelId,
      path: "src/widget.ts",
      rev: blobData.rev,
      line: 1,
    });

    // Simulate scrolling down so line 1 is above the viewport and line 4 is the first visible row.
    const scrollerEl = container.querySelector<HTMLElement>("[data-find-root]")!;
    Object.defineProperty(scrollerEl, "scrollTop", { value: 60, configurable: true });
    vi.spyOn(scrollerEl, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 80));
    const rows = Array.from(container.querySelectorAll<HTMLTableRowElement>("tbody > tr"));
    rows.forEach((row, idx) => {
      // Row heights of 20px scrolled up by 60px: row 0..-60..-40, row 1..-40..-20, row 2..-20..0, row 3 (line 4)..0..20
      const top = idx * 20 - 60;
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, top, 600, 20));
    });

    expect(capturePlace()).toEqual({
      kind: "blob",
      panelId,
      path: "src/widget.ts",
      rev: blobData.rev,
      line: 4,
    });
  });
});

describe("BlobPane server-side syntax highlighting", () => {
  it("renders escaped text before the server highlight resolves, then renders server HTML", async () => {
    const pr = { owner: "octo", repo: "purr", number: 1 };
    resetUi({ pr });
    const panelId = openBlobPanel("src/widget.ts", blobData.rev, 1);

    const gate = Promise.withResolvers<Response>();
    const requestedUrls: string[] = [];
    const blobWithHtmlChars: BlobPayload = {
      ...blobData,
      lines: ["const a = 1 < 2;", "const b = 2;", "const c = 3;"],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        if (url.includes("/highlight?")) return gate.promise;
        if (url.includes("/diff")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ files: [], revs: { left: "x", right: "y" }, whitespaceOnly: false }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(new Response(JSON.stringify(blobWithHtmlChars), { status: 200 }));
      }),
    );

    const { container } = renderWithData(<BlobPane panelId={panelId} />, { session });
    await waitFor(() => expect(screen.queryByRole("table")).toBeTruthy());

    const rows = container.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(3);
    const firstCodeCell = rows[0]!.querySelectorAll("td")[1]!;
    // Before highlight resolves: escaped plain text, no syntax spans
    expect(firstCodeCell.querySelector('[class*="hl-"]')).toBeNull();
    expect(firstCodeCell.innerHTML).toBe("const a = 1 &lt; 2;");

    // Verify PR-scoped highlight route was requested
    expect(
      requestedUrls.some((u) =>
        u.startsWith(`/api/pr/octo/purr/1/highlight?rev=${blobData.rev}&path=src%2Fwidget.ts`),
      ),
    ).toBe(true);

    // Resolve server highlight
    await act(async () => {
      gate.resolve(
        new Response(
          JSON.stringify({
            blob: "resolved-blob-oid",
            language: "typescript",
            lines: [
              '<span class="hl-keyword">const</span> a = <span class="hl-attr">1</span> &lt; <span class="hl-attr">2</span>;',
              '<span class="hl-keyword">const</span> b = <span class="hl-attr">2</span>;',
              '<span class="hl-keyword">const</span> c = <span class="hl-attr">3</span>;',
            ],
          }),
          { status: 200 },
        ),
      );
    });

    await waitFor(() =>
      expect(firstCodeCell.querySelector(".hl-keyword")?.textContent).toBe("const"),
    );
    expect(firstCodeCell.textContent).toBe("const a = 1 < 2;");
    expect(rows[1]!.querySelectorAll("td")[1]!.querySelector(".hl-attr")?.textContent).toBe("2");
    expect(rows[2]!.querySelectorAll("td")[1]!.querySelector(".hl-attr")?.textContent).toBe("3");
  });

  it("requests the repo-scoped highlight route when opened on a repo session (no PR)", async () => {
    resetUi({
      pr: null,
      activeCommit: { owner: "octo", repo: "purr", oid: blobData.rev, tab: "tab-1" },
    });
    const panelId = openBlobPanel("src/widget.ts", blobData.rev, 1);
    const requestedUrls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        if (url.includes("/highlight?")) {
          return new Response(
            JSON.stringify({
              blob: "repo-blob-oid",
              language: "typescript",
              lines: [
                '<span class="hl-keyword">const</span> a = 1;',
                '<span class="hl-keyword">const</span> b = 2;',
                '<span class="hl-keyword">const</span> c = 3;',
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/diff")) {
          return new Response(
            JSON.stringify({ files: [], revs: { left: "x", right: "y" }, whitespaceOnly: false }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify(blobData), { status: 200 });
      }),
    );

    const { container } = renderWithData(<BlobPane panelId={panelId} />);
    await waitFor(() =>
      expect(container.querySelector("tbody tr td .hl-keyword")?.textContent).toBe("const"),
    );

    expect(
      requestedUrls.some((u) =>
        u.startsWith(`/api/repos/octo/purr/highlight?rev=${blobData.rev}&path=src%2Fwidget.ts`),
      ),
    ).toBe(true);
    expect(requestedUrls.some((u) => u.includes("/api/pr/"))).toBe(false);
  });
});

it("finds whole-file matches, reveals next/previous, and omits whole-file handoff", async () => {
  resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
  const panelId = openBlobPanel("src/widget.ts", blobData.rev);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ status: 200, ok: true, json: async () => blobData }),
  );
  const { container } = renderWithData(
    <div>
      <BlobPane panelId={panelId} />
      <FindBar panelId={panelId} />
    </div>,
    { session },
  );
  await screen.findByRole("table");
  const scroller = container.querySelector<HTMLElement>("[data-find-root]")!;
  scroller.scrollTo = vi.fn();
  const controller = findController(panelId);
  act(() =>
    useUi.setState({
      occurrence: {
        term: "const",
        wholeWord: true,
        slotKey: "1:const",
        at: {
          kind: "blob",
          panelId,
          path: blobData.path,
          rev: blobData.rev,
          line: 1,
          textLength: blobData.lines[0]!.length,
          anchorOffset: 0,
          focusOffset: 5,
        },
      },
    }),
  );
  expect(window.getSelection()?.toString()).toBe("const");
  act(() => controller.open("const"));
  await waitFor(() => expect(controller.getSnapshot().index.matches).toHaveLength(3));
  expect(container.querySelectorAll("mark.find-match")).toHaveLength(3);
  expect(container.querySelectorAll("mark.find-current")).toHaveLength(1);
  expect(container.querySelectorAll("mark.occurrence")).toHaveLength(3);
  expect(window.getSelection()?.toString()).toBe("const");
  expect(screen.queryByText("Search whole file…")).toBeNull();
  act(() => controller.next());
  await waitFor(() => expect(controller.getSnapshot().current?.line).toBe(2));
  await waitFor(() => expect(controller.getSnapshot().reveal?.state).toBe("applied"));
  act(() => controller.prev());
  await waitFor(() => expect(controller.getSnapshot().current?.line).toBe(1));
});

it("reports 0 unloaded files on binary blobs and supports selection actions + F12 definition peek", async () => {
  resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
  const binaryPanelId = openBlobPanel("src/logo.png", blobData.rev);
  const codeBlob: BlobPayload = {
    ...blobData,
    path: "src/caller.ts",
    content: "const total = computeWidget();\n",
    lines: ["const total = computeWidget();"],
    totalLines: 1,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("logo.png")) {
        return {
          status: 200,
          ok: true,
          json: async () => ({ ...blobData, path: "src/logo.png", lines: [], binary: true }),
        };
      }
      if (url.includes("/definition")) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            name: "computeWidget",
            complete: true,
            candidates: [
              {
                name: "computeWidget",
                kind: "function",
                path: "src/helpers.ts",
                line: 12,
                prStatus: "modified",
                match: "local",
              },
            ],
          }),
        };
      }
      return { status: 200, ok: true, json: async () => codeBlob };
    }),
  );

  const { unmount } = renderWithData(
    <div>
      <BlobPane panelId={binaryPanelId} />
      <FindBar panelId={binaryPanelId} />
    </div>,
    { session },
  );
  await screen.findByText("Binary file cannot be displayed in text viewer.");
  const binCtrl = findController(binaryPanelId);
  act(() => binCtrl.open("needle"));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("No matches"));
  unmount();

  const codePanelId = openBlobPanel("src/caller.ts", blobData.rev, 1);
  renderWithData(<BlobPane panelId={codePanelId} />, { session });
  await screen.findByRole("table");

  // Select "computeWidget" (offsets 14..27) -> SelectionActionsBar appears with Definition & Find uses
  act(() =>
    useUi.setState({
      occurrence: {
        term: "computeWidget",
        wholeWord: true,
        slotKey: "1:computeWidget",
        at: {
          kind: "blob",
          panelId: codePanelId,
          path: "src/caller.ts",
          rev: blobData.rev,
          line: 1,
          textLength: codeBlob.lines[0]!.length,
          anchorOffset: 14,
          focusOffset: 27,
        },
      },
    }),
  );

  const toolbar = await screen.findByRole("toolbar", { name: "Actions for computeWidget" });
  expect(toolbar).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Definition" }));

  const dialog = await screen.findByRole("dialog", { name: "Definition of computeWidget" });
  await waitFor(() => expect(dialog.textContent).toContain("src/helpers.ts:12"));

  // Because blobData.rev !== session.head ("head-sha"), Open stays pinned at blobData.rev!
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  const opened = useUi
    .getState()
    .panels.panels.find((p) => p.kind === "blob" && p.path === "src/helpers.ts");
  expect(opened?.rev).toBe(blobData.rev);
  expect(opened?.line).toBe(12);
});
