import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { BlobPayload } from "@purr/api-types";

import { makeSession, renderWithData, resetUi, testRef } from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";
import { openBlobPanel, useUi } from "../store.ts";
import { FindBar } from "./FindBar.tsx";
import { findController } from "../lib/findController.ts";
import { capturePlace } from "../navRegistry.ts";
import { commitTabScope, ReadScopeProvider } from "../lib/readScope.tsx";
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
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    expect(useUi.getState().activeCommit?.repoPath).toBe("octo/purr");
  });

  it("handles binary file indication", async () => {
    resetUi({ pr: testRef(1) });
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

  // The server refuses a file past its size limit (`tooLarge`, the size, no content): the pane
  // words that answer and links to GitHub. Blame and highlighting start in parallel with the blob
  // (the common path pays no extra round-trip), so their answers can arrive before the blob says
  // `tooLarge`; the pane then renders none of them, nor any blame notice.
  const tooLargeBlob: BlobPayload = {
    owner: "octo",
    repo: "purr",
    rev: blobData.rev,
    oid: blobData.oid,
    path: "src/huge.json",
    tooLarge: true,
    size: 6 * 1024 * 1024,
  };
  const hugeBlame = {
    path: "src/huge.json",
    rev: blobData.rev,
    from: 1,
    to: 1,
    ignoredRevs: 2,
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
        pathAtCommit: "src/huge.json",
        boundary: true,
        noEarlier: "root",
      },
    ],
  };
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status });
  // The blob's answer is held until the test releases it; blame and highlight answer at once.
  const heldBlob = (blameAnswer: Response) => {
    const blob = Promise.withResolvers<Response>();
    const requests: string[] = [];
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(url);
      if (url.includes("/blob?")) return blob.promise;
      if (url.includes("/highlight?")) {
        return Promise.resolve(
          json(200, {
            blob: "huge-blob-oid",
            language: "json",
            lines: ['<span class="hl-keyword">HIGHLIGHTED</span>'],
          }),
        );
      }
      if (url.includes("/blame")) return Promise.resolve(blameAnswer.clone());
      return Promise.resolve(
        json(200, { files: [], revs: { left: "x", right: "y" }, whitespaceOnly: false }),
      );
    });
    return { blob, requests, fetchMock };
  };
  const settle = async (): Promise<void> => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  };

  it("says a too-large file is too large, links to GitHub, and renders no blame or highlight", async () => {
    resetUi({ pr: testRef(1) });
    const panelId = openBlobPanel("src/huge.json", blobData.rev);
    const { blob, requests, fetchMock } = heldBlob(json(200, hugeBlame));
    vi.stubGlobal("fetch", fetchMock);
    const open = vi.spyOn(window, "open").mockReturnValue(null);

    const { container } = renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await waitFor(() => expect(requests.some((url) => url.includes("/blame"))).toBe(true));
    expect(requests.some((url) => url.includes("/highlight?"))).toBe(true);
    await settle();
    await act(async () => {
      blob.resolve(json(200, tooLargeBlob));
    });

    await waitFor(() =>
      expect(screen.getByText(/Too large to show here \(6\.0 MB\)/)).toBeTruthy(),
    );
    await settle();
    expect(screen.queryByRole("table")).toBeNull();
    expect(container.textContent).not.toContain("HIGHLIGHTED");
    expect(container.textContent).not.toContain("aaaaaaa");
    expect(screen.queryByText(/from \.git-blame-ignore-revs/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open on GitHub" }));
    expect(open).toHaveBeenCalledWith(
      `https://github.com/octo/purr/blob/${blobData.oid}/src/huge.json`,
      "_blank",
      "noopener,noreferrer",
    );
    open.mockRestore();
  });

  // A whole-file blame of a too-large file is refused (400). The reader already sees "Too large
  // to show here", so the refusal shows no blame error notice.
  it("shows no blame error notice for a too-large file", async () => {
    resetUi({ pr: testRef(1) });
    const panelId = openBlobPanel("src/huge.json", blobData.rev);
    const { blob, requests, fetchMock } = heldBlob(json(400, { error: "file too large to blame" }));
    vi.stubGlobal("fetch", fetchMock);

    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await waitFor(() => expect(requests.some((url) => url.includes("/blame"))).toBe(true));
    await settle();
    await act(async () => {
      blob.resolve(json(200, tooLargeBlob));
    });
    await waitFor(() =>
      expect(screen.getByText(/Too large to show here \(6\.0 MB\)/)).toBeTruthy(),
    );
    await settle();
    expect(screen.queryByText(/Couldn't load blame/)).toBeNull();
  });

  // Once the blob is known to be too large (here: already answered), turning blame on asks
  // for nothing more.
  it("asks for no blame once the blob is known to be too large", async () => {
    resetUi({ pr: testRef(1) });
    const panelId = openBlobPanel("src/huge.json", blobData.rev);
    const { blob, requests, fetchMock } = heldBlob(json(200, hugeBlame));
    vi.stubGlobal("fetch", fetchMock);
    blob.resolve(json(200, tooLargeBlob));

    renderWithData(<BlobPane panelId={panelId} />, { session });
    await waitFor(() =>
      expect(screen.getByText(/Too large to show here \(6\.0 MB\)/)).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Blame" }));
    await settle();
    expect(requests.filter((url) => url.includes("/blame"))).toEqual([]);
  });

  // Opening a file is the common path: highlighting (and blame, when on) starts alongside the
  // blob rather than one round-trip after it.
  it("requests highlighting before the blob's answer arrives", async () => {
    resetUi({ pr: testRef(1) });
    const panelId = openBlobPanel("src/widget.ts", blobData.rev, 1);
    const blob = Promise.withResolvers<Response>();
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requests.push(url);
        if (url.includes("/blob?")) return blob.promise;
        if (url.includes("/highlight?")) {
          return Promise.resolve(
            new Response(JSON.stringify({ blob: "b", language: "typescript", lines: null }), {
              status: 200,
            }),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ files: [], revs: { left: "x", right: "y" }, whitespaceOnly: false }),
            { status: 200 },
          ),
        );
      }),
    );

    renderWithData(<BlobPane panelId={panelId} />, { session });
    await waitFor(() => expect(requests.some((url) => url.includes("/blob?"))).toBe(true));
    await waitFor(() => expect(requests.some((url) => url.includes("/highlight?"))).toBe(true));
    await act(async () => {
      blob.resolve(new Response(JSON.stringify(blobData), { status: 200 }));
    });
    await waitFor(() => expect(screen.queryByRole("table")).toBeTruthy());
  });

  // A blob link can cite a path that doesn't exist at its commit (spec §5.9): the server's 404
  // shows as the pane's own error, with the file's header still there, never a dead pane.
  it("says the file isn't at that commit when the path is missing there", async () => {
    resetUi({ pr: testRef(1) });
    const panelId = openBlobPanel("src/gone.ts", blobData.rev, 662);
    const fetchMock = vi.fn().mockResolvedValue({
      status: 404,
      ok: false,
      json: async () => ({ error: `file not found: src/gone.ts at ${blobData.rev}` }),
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithData(<BlobPane panelId={panelId} />, { session });

    await waitFor(() =>
      expect(
        screen.getByText(
          `Failed to load file at c1oid00: file not found: src/gone.ts at ${blobData.rev}`,
        ),
      ).toBeTruthy(),
    );
    expect(screen.getByText("src/gone.ts")).toBeTruthy();
    expect(screen.queryByText("Loading historical snapshot…")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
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

  it("shows each block's commit once, through the PR's repository blame route", async () => {
    resetUi({ pr: testRef(1) });
    const panelId = openBlobPanel("src/widget.ts", c1, 2);
    const requests: string[] = [];
    vi.stubGlobal("fetch", routed(requests, null));
    renderWithData(<BlobPane panelId={panelId} />, { session });
    fireEvent.click(await screen.findByRole("button", { name: "Blame" }));
    await waitFor(() => expect(screen.getByText("bbbbbbb")).toBeTruthy());
    expect(screen.getAllByText("bbbbbbb")).toHaveLength(1);
    const blameRequest = requests.find((url) => url.includes("/blame"))!;
    expect(blameRequest).toContain("/api/pr/L1/repo/octo/purr/blame");
    expect(blameRequest).toContain("ignoreRevs=1");
    // A root commit's block can't go back.
    const backs = screen.getAllByRole("button", { name: "Blame before this change" });
    expect(backs[0]!.hasAttribute("disabled")).toBe(true);
    expect(backs[1]!.hasAttribute("disabled")).toBe(false);
  });

  it("Blame before this change opens the parent at the line, says how certain, and goes back and forward", async () => {
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    resetUi({ pr: testRef(1) });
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
    const pr = testRef(1);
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
        u.startsWith(`/api/pr/L1/highlight?rev=${blobData.rev}&path=src%2Fwidget.ts`),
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
      activeCommit: { repoPath: "octo/purr", oid: blobData.rev, tab: "tab-1" },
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
        u.startsWith(
          `/api/hosts/github.com/repos/octo/purr/highlight?rev=${blobData.rev}&path=src%2Fwidget.ts`,
        ),
      ),
    ).toBe(true);
    expect(requestedUrls.some((u) => u.includes("/api/pr/"))).toBe(false);
  });
});

it("finds whole-file matches, reveals next/previous, and omits whole-file handoff", async () => {
  resetUi({ pr: testRef(1) });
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
  resetUi({ pr: testRef(1) });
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

describe("BlobPane provenance, last-touching commit, history popover, and blame gutter actions", () => {
  it("replaces pointless self 'Open commit' in CommitViewer with 'Last commit' touching the unchanged file", async () => {
    const viewingOid = "c".repeat(40);
    const lastTouchOid = "e".repeat(40);
    resetUi({
      pr: null,
      activeCommit: { repoPath: "octo/purr", oid: viewingOid, tab: "tab-1" },
      commitTabs: [{ repoPath: "octo/purr", oid: viewingOid, tab: "tab-1" }],
    });
    const panelId = openBlobPanel("src/untouched.ts", viewingOid, 4);
    expect(useUi.getState().panels.panels.some((p) => p.kind === "blob")).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/history?")) {
          return new Response(
            JSON.stringify({
              path: "src/untouched.ts",
              truncated: false,
              history: "full",
              commits: [
                {
                  oid: lastTouchOid,
                  short: "eeeeeee",
                  author: "Ada",
                  date: "2026-05-01T00:00:00Z",
                  subject: "introduce helper in untouched.ts",
                  path: "src/old-untouched.ts",
                  status: "modified",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/diff")) {
          return new Response(
            JSON.stringify({
              files: [],
              revs: { left: "p", right: viewingOid },
              whitespaceOnly: false,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ...blobData,
            path: "src/untouched.ts",
            rev: viewingOid,
            oid: viewingOid,
          }),
          { status: 200 },
        );
      }),
    );

    renderWithData(<BlobPane panelId={panelId} />);
    await screen.findByRole("table");

    // Never offers a redundant "Open commit" pointing at the commit already on screen
    expect(screen.queryByRole("button", { name: "Open commit" })).toBeNull();

    const lastBtn = await screen.findByRole("button", { name: "Last commit" });
    fireEvent.click(lastBtn);
    expect(useUi.getState().activeCommit).toMatchObject({
      repoPath: "octo/purr",
      oid: lastTouchOid,
      path: "src/old-untouched.ts",
    });
  });

  it("uses activeCommit's repo over a background PR's repo, labels 'File after' on activeCommit as 'Previous change', and skips /history when diff proves rev touched the file", async () => {
    const c2 = "2".repeat(40);
    const c1 = "1".repeat(40);
    // Background PR is octo/purr#1, while CommitViewer is inspecting acme/lib@c2
    resetUi({
      pr: testRef(1),
      activeCommit: { repoPath: "acme/lib", oid: c2, tab: "tab-acme" },
      commitTabs: [{ repoPath: "acme/lib", oid: c2, tab: "tab-acme" }],
    });
    const panelId = openBlobPanel("src/mod.ts", c2, 1);
    const urls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        urls.push(url);
        if (url.includes("/history?")) {
          return new Response(
            JSON.stringify({
              path: "src/mod.ts",
              truncated: false,
              history: "full",
              commits: [
                {
                  oid: c2,
                  short: "2222222",
                  author: "Ada",
                  date: "2026-06-02T00:00:00Z",
                  subject: "second edit",
                  path: "src/mod.ts",
                },
                {
                  oid: c1,
                  short: "1111111",
                  author: "Bob",
                  date: "2026-06-01T00:00:00Z",
                  subject: "first edit",
                  path: "src/mod.ts",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/diff")) {
          return new Response(
            JSON.stringify({
              files: [
                {
                  oldPath: "src/mod.ts",
                  path: "src/mod.ts",
                  displayPath: "src/mod.ts",
                  oldBlob: "a",
                  newBlob: "b",
                  status: "modified",
                  binary: false,
                  additions: 1,
                  deletions: 0,
                  hunks: [],
                },
              ],
              revs: { left: c1, right: c2 },
              whitespaceOnly: false,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ...blobData,
            owner: "acme",
            repo: "lib",
            path: "src/mod.ts",
            rev: c2,
            oid: c2,
          }),
          { status: 200 },
        );
      }),
    );

    // As CommitViewer mounts it: under the commit tab's scope, global for a tab with none.
    const { unmount } = renderWithData(
      <ReadScopeProvider scope={commitTabScope(useUi.getState().activeCommit)}>
        <BlobPane panelId={panelId} />
      </ReadScopeProvider>,
    );
    await screen.findByRole("table");
    // Every repo request targeted acme/lib, never octo/purr
    expect(urls.some((u) => u.includes("/octo/purr/"))).toBe(false);
    expect(urls.some((u) => u.includes("/api/hosts/github.com/repos/acme/lib/blob"))).toBe(true);

    // Since c2 itself modified src/mod.ts and c2 is already open on the left, label is "Previous change" (not "Last commit")
    const prevChangeBtn = await screen.findByRole("button", { name: "Previous change" });
    expect(screen.queryByRole("button", { name: "Last commit" })).toBeNull();
    fireEvent.click(prevChangeBtn);
    expect(useUi.getState().activeCommit).toMatchObject({
      repoPath: "acme/lib",
      oid: c1,
      path: "src/mod.ts",
    });
    unmount();

    // Outside CommitViewer, when diff proves rev modified path, /history is NOT eagerly fetched
    urls.length = 0;
    resetUi({ pr: testRef(2, { repoPath: "acme/lib" }), activeCommit: null });
    const prPanelId = openBlobPanel("src/mod.ts", c2, 1);
    renderWithData(<BlobPane panelId={prPanelId} />);
    await screen.findByRole("button", { name: "Open commit" });
    expect(urls.some((u) => u.includes("/history?"))).toBe(false);
  });

  it("pushes History popover 'File before' / 'File after' onto the same panel blobHistory stack without spawning duplicate splits", async () => {
    const r0 = "9".repeat(40);
    const r1 = "8".repeat(40);
    const r2 = "7".repeat(40);
    resetUi({ pr: testRef(1), activeCommit: null });
    const panelId = openBlobPanel("src/widget.ts", r0, 1);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/blame")) {
          return new Response(
            JSON.stringify({
              path: "src/widget.ts",
              rev: r0,
              from: 1,
              to: 1,
              ignoredRevs: 0,
              ignoredUnavailable: 0,
              ignoredInvalid: 0,
              ignoreList: null,
              history: "full",
              lines: [
                {
                  line: 1,
                  originalLine: 1,
                  oid: r1,
                  short: "8888888",
                  author: "Ann",
                  authorTime: "2026-06-01T00:00:00Z",
                  summary: "r1 change",
                  pathAtCommit: "src/widget.ts",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/history?")) {
          return new Response(
            JSON.stringify({
              path: "src/widget.ts",
              truncated: false,
              history: "full",
              commits: [
                {
                  oid: r1,
                  short: "8888888",
                  author: "Ann",
                  date: "2026-06-01T00:00:00Z",
                  subject: "r1 change",
                  path: "src/widget.ts",
                  parent: r2,
                  status: "modified",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/blob?")) {
          const reqRev = new URL(url, "http://localhost").searchParams.get("rev") ?? r0;
          return new Response(
            JSON.stringify({
              ...blobData,
              rev: reqRev,
              oid: reqRev,
              lines: [`// rev ${reqRev.slice(0, 7)}`],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ files: [], revs: { left: "x", right: r0 }, whitespaceOnly: false }),
          { status: 200 },
        );
      }),
    );

    renderWithData(<BlobPane panelId={panelId} />, { session });
    await screen.findByText((_c, n) => n?.textContent === "// rev 9999999");

    // Step 1: Blame gutter "View file at this commit" -> stack [r0, r1]
    fireEvent.click(screen.getByRole("button", { name: "Blame" }));
    fireEvent.click(await screen.findByRole("button", { name: "View file at this commit" }));
    await screen.findByText((_c, n) => n?.textContent === "// rev 8888888");

    // Re-selecting 'File after' on r1 (already active) deduplicates instead of pushing [r0, r1, r1]
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    fireEvent.click(await screen.findByRole("button", { name: "File after" }));
    expect(
      useUi
        .getState()
        .panels.panels.find((p) => p.id === panelId)
        ?.blobHistory?.stack.map((v) => v.rev),
    ).toEqual([r0, r1]);

    // Step 2: Open History popover inside BlobPane and click "File before" -> stack [r0, r1, r2], still 1 blob panel!
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    fireEvent.click(await screen.findByRole("button", { name: "File before" }));
    await screen.findByText((_c, n) => n?.textContent === "// rev 7777777");

    const blobPanels = useUi.getState().panels.panels.filter((p) => p.kind === "blob");
    expect(blobPanels).toHaveLength(1);
    expect(blobPanels[0]!.blobHistory?.stack.map((v) => v.rev)).toEqual([r0, r1, r2]);
    expect(blobPanels[0]!.blobHistory?.at).toBe(2);

    // Back twice returns cleanly to r1 then r0
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText((_c, n) => n?.textContent === "// rev 8888888");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText((_c, n) => n?.textContent === "// rev 9999999");
  });

  it("opens the blamed commit or steps to the version that introduced a line from BlobPane's blame gutter, and toggles via toggleBlameGutter", async () => {
    const snapOid = "f".repeat(40);
    const introOid = "b".repeat(40);
    const parentOid = "a".repeat(40);
    resetUi({ pr: testRef(1) });
    const panelId = openBlobPanel("src/widget.ts", snapOid, 2);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/blame")) {
          return new Response(
            JSON.stringify({
              path: "src/widget.ts",
              rev: snapOid,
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
                  originalLine: 10,
                  oid: introOid,
                  short: "bbbbbbb",
                  author: "Bob",
                  authorTime: "2026-06-01T00:00:00Z",
                  summary: "introduce widget line",
                  pathAtCommit: "src/legacy-widget.ts",
                  previous: { oid: parentOid, path: "src/legacy-widget.ts" },
                },
                {
                  line: 2,
                  originalLine: 2,
                  oid: snapOid,
                  short: "fffffff",
                  author: "Fran",
                  authorTime: "2026-06-02T00:00:00Z",
                  summary: "touch line 2 at snap",
                  pathAtCommit: "src/widget.ts",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/history?")) {
          return new Response(
            JSON.stringify({
              path: "src/widget.ts",
              truncated: false,
              history: "full",
              commits: [
                {
                  oid: snapOid,
                  short: "fffffff",
                  author: "Fran",
                  date: "2026-06-02T00:00:00Z",
                  subject: "touch line 2 at snap",
                  path: "src/widget.ts",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/blob?")) {
          const parsed = new URL(url, "http://localhost");
          const reqRev = parsed.searchParams.get("rev") ?? snapOid;
          const reqPath = parsed.searchParams.get("path") ?? "src/widget.ts";
          return new Response(
            JSON.stringify({
              ...blobData,
              path: reqPath,
              rev: reqRev,
              oid: reqRev,
              lines:
                reqRev === introOid ? ["// at intro commit", "const intro = 1;"] : blobData.lines,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ files: [], revs: { left: "x", right: snapOid }, whitespaceOnly: false }),
          { status: 200 },
        );
      }),
    );

    const { toggleBlameGutter } = await import("../store.ts");
    renderWithData(<BlobPane panelId={panelId} />, { session });
    await screen.findByRole("table");

    // `b` (toggleBlameGutter) toggles the active BlobPane's blame gutter
    act(() => toggleBlameGutter());
    const shaBtn = await screen.findByRole("button", { name: "bbbbbbb" });
    expect(shaBtn).toBeTruthy();

    // Only the block from an older commit (introOid !== snapOid) offers "View file at this commit"
    const viewAtBtns = screen.getAllByRole("button", { name: "View file at this commit" });
    expect(viewAtBtns).toHaveLength(1);

    // Clicking "View file at this commit" steps BlobPane's own visit stack to introOid
    fireEvent.click(viewAtBtns[0]!);
    await screen.findByText((_c, n) => n?.textContent === "// at intro commit");
    expect(screen.getByText("@bbbbbbb")).toBeTruthy();

    // Back returns to @fffffff, and clicking the SHA opens introOid in CommitViewer focused on line 10
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.getByText("@fffffff")).toBeTruthy());
    fireEvent.click(await screen.findByRole("button", { name: "bbbbbbb" }));
    expect(useUi.getState().activeCommit).toMatchObject({
      repoPath: "octo/purr",
      oid: introOid,
      path: "src/legacy-widget.ts",
      focus: { path: "src/legacy-widget.ts", line: 10 },
    });
  });
});
