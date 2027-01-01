import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { CommitDetailPayload, DiffResponse } from "@purr/api-types";

import { fixtureRef, makeSession, renderWithData, resetUi, testRef } from "../test/fixtures.tsx";
import { NESTED, nestedFile, nestedHunk } from "../test/nestedDiff.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { selectSearchOpen } from "../lib/searchTabs.ts";
import { decodeHtmlText } from "../lib/markRanges.ts";
import { findController } from "../lib/findController.ts";
import { COMMIT_MAIN_PANEL_ID } from "../lib/findSources.ts";
import { CommitViewer } from "./CommitViewer.tsx";

const session = makeSession({
  repo: "octo/purr",
  base: "base-sha",
  head: "head-sha",
});

const commitRef = {
  repoPath: "octo/purr",
  oid: "abcdef1234567890abcdef1234567890abcdef12",
};

const commitDetail: CommitDetailPayload = {
  owner: "octo",
  repo: "purr",
  oid: commitRef.oid,
  short: "abcdef1",
  subject: "feat: add super blame feature",
  body: "This is the body of the commit explaining why.",
  author: "Alice Developer",
  authorTime: "2026-09-10T12:00:00Z",
  parents: ["1234567"],
  parent: null,
  files: [
    {
      path: "src/blame.ts",
      status: "modified",
      oldPath: "src/blame.ts",
      blob: "blob1",
      additions: 10,
      deletions: 2,
      generated: false,
      reviewed: false,
    },
    {
      path: "src/viewer.ts",
      status: "added",
      oldPath: "src/viewer.ts",
      blob: "blob2",
      additions: 25,
      deletions: 0,
      generated: false,
      reviewed: false,
    },
  ],
  churn: {
    handwritten: { additions: 35, deletions: 2 },
    generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
    suffixes: [],
  },
};

const commitDiff: DiffResponse = {
  files: [
    {
      path: "src/blame.ts",
      oldPath: "src/blame.ts",
      oldBlob: null,
      newBlob: null,
      displayPath: "src/blame.ts",
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "class BlameGutter",
          oldStart: 1,
          newStart: 1,
          lines: [
            {
              type: "context",
              text: "import { useState } from 'react';",
              oldNumber: 1,
              newNumber: 1,
            },
            { type: "del", text: "- const old = true;", oldNumber: 2, newNumber: null },
            { type: "add", text: "+ const newBlame = true;", oldNumber: null, newNumber: 2 },
          ],
        },
      ],
    },
  ],
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
};

describe("CommitViewer", () => {
  // Both waits fill the commit view (or its diff area): the kraken, not the
  // small spinner.
  it("shows the kraken while the commit itself is loading", () => {
    resetUi({ pr: testRef(1) });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    renderWithData(<CommitViewer commit={commitRef} />, { session });
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Loading commit abcdef1…");
    expect(status.querySelector('[style*="--kraken-sprite"]')).toBeTruthy();
  });

  it("shows the kraken while a file's diff is loading", async () => {
    resetUi({ pr: testRef(1) });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation(async (url: string) =>
          url.includes("/diff")
            ? new Promise(() => {})
            : { status: 200, ok: true, json: async () => commitDetail },
        ),
    );
    renderWithData(<CommitViewer commit={commitRef} />, { session });
    const status = await screen.findByText("Loading file diff…");
    expect(status.parentElement?.querySelector('[style*="--kraken-sprite"]')).toBeTruthy();
  });

  it("renders commit metadata, changed files, and diff", async () => {
    resetUi({ pr: testRef(1) });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/diff")) {
          return { status: 200, ok: true, json: async () => commitDiff };
        }
        return { status: 200, ok: true, json: async () => commitDetail };
      }),
    );

    renderWithData(<CommitViewer commit={commitRef} />, { session });

    await waitFor(() => expect(screen.getByText("feat: add super blame feature")).toBeTruthy());
    expect(screen.getByText("Alice Developer")).toBeTruthy();
    expect(screen.getByText("abcdef1")).toBeTruthy();
    expect(screen.getByText("Files Changed (2)")).toBeTruthy();
    expect(screen.getByText("src/blame.ts")).toBeTruthy();
    expect(screen.getByText("src/viewer.ts")).toBeTruthy();

    await waitFor(() => expect(screen.getByText("@@ -1 +1 @@ class BlameGutter")).toBeTruthy());
    expect(
      screen.getByText(
        (_content, node) =>
          node?.parentElement?.classList.contains("code-body") === true &&
          !node.classList.contains("marker") &&
          node.textContent === "+ const newBlame = true;",
      ),
    ).toBeTruthy();
  });

  it("offers 'View file snapshot' which opens a pinned blob split panel", async () => {
    resetUi({ pr: testRef(1) });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/diff")) {
          return { status: 200, ok: true, json: async () => commitDiff };
        }
        return { status: 200, ok: true, json: async () => commitDetail };
      }),
    );

    renderWithData(<CommitViewer commit={commitRef} />, { session });

    await waitFor(() => expect(screen.getByText("feat: add super blame feature")).toBeTruthy());
    const snapshotBtn = screen.getByRole("button", { name: "File after" });
    expect(snapshotBtn).toBeTruthy();
    fireEvent.click(snapshotBtn);

    const panels = useUi.getState().panels.panels;
    const blobPanel = panels.find((p) => p.kind === "blob");
    expect(blobPanel).toBeDefined();
    expect(blobPanel?.path).toBe("src/blame.ts");
    expect(blobPanel?.rev).toBe(commitRef.oid);
  });

  it("allows switching files when opened from a specific file (e.g. from blame)", async () => {
    resetUi({
      pr: testRef(1),
      activeCommit: { ...commitRef, path: "src/blame.ts", tab: "tab-1" },
    });

    const viewerDiff: DiffResponse = {
      files: [
        {
          path: "src/viewer.ts",
          oldPath: "src/viewer.ts",
          oldBlob: null,
          newBlob: null,
          displayPath: "src/viewer.ts",
          status: "added",
          binary: false,
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: "class Viewer",
              oldStart: 0,
              newStart: 1,
              lines: [
                {
                  type: "add",
                  text: "+ export const Viewer = true;",
                  oldNumber: null,
                  newNumber: 1,
                },
              ],
            },
          ],
        },
      ],
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/diff")) {
          if (url.includes("src%2Fviewer.ts") || url.includes("src/viewer.ts")) {
            return { status: 200, ok: true, json: async () => viewerDiff };
          }
          return { status: 200, ok: true, json: async () => commitDiff };
        }
        return { status: 200, ok: true, json: async () => commitDetail };
      }),
    );

    renderWithData(<CommitViewer commit={{ ...commitRef, path: "src/blame.ts" }} />, { session });

    await waitFor(() => expect(screen.getByText("feat: add super blame feature")).toBeTruthy());

    const blameItem = screen.getByText("src/blame.ts").closest("li")!;
    const viewerItem = screen.getByText("src/viewer.ts").closest("li")!;

    expect(blameItem.getAttribute("aria-pressed")).toBe("true");
    expect(viewerItem.getAttribute("aria-pressed")).toBe("false");

    // Switch to second file
    fireEvent.click(viewerItem);

    await waitFor(() => {
      expect(viewerItem.getAttribute("aria-pressed")).toBe("true");
      expect(blameItem.getAttribute("aria-pressed")).toBe("false");
    });

    await waitFor(() =>
      expect(
        screen.getByText(
          (_content, node) =>
            node?.parentElement?.classList.contains("code-body") === true &&
            !node.classList.contains("marker") &&
            node.textContent === "+ export const Viewer = true;",
        ),
      ).toBeTruthy(),
    );

    // Switch back with keyboard
    fireEvent.keyDown(blameItem, { key: "Enter" });

    await waitFor(() => {
      expect(blameItem.getAttribute("aria-pressed")).toBe("true");
      expect(viewerItem.getAttribute("aria-pressed")).toBe("false");
    });
  });

  it("falls back to the first available file if the requested path is not in the commit", async () => {
    resetUi({ pr: testRef(1) });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/diff")) {
          return { status: 200, ok: true, json: async () => commitDiff };
        }
        return { status: 200, ok: true, json: async () => commitDetail };
      }),
    );

    renderWithData(<CommitViewer commit={{ ...commitRef, path: "nonexistent.ts" }} />, { session });

    await waitFor(() => expect(screen.getByText("feat: add super blame feature")).toBeTruthy());

    const blameItem = screen.getByText("src/blame.ts").closest("li")!;
    await waitFor(() => {
      expect(blameItem.getAttribute("aria-pressed")).toBe("true");
    });
  });

  it("updates selected path when commit prop changes", async () => {
    resetUi({ pr: testRef(1) });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/diff")) {
          return { status: 200, ok: true, json: async () => commitDiff };
        }
        return { status: 200, ok: true, json: async () => commitDetail };
      }),
    );

    const { rerender } = renderWithData(
      <CommitViewer commit={{ ...commitRef, path: "src/blame.ts" }} />,
      { session },
    );

    await waitFor(() => expect(screen.getByText("feat: add super blame feature")).toBeTruthy());
    const blameItem = screen.getByText("src/blame.ts").closest("li")!;
    const viewerItem = screen.getByText("src/viewer.ts").closest("li")!;
    expect(blameItem.getAttribute("aria-pressed")).toBe("true");

    rerender(<CommitViewer commit={{ ...commitRef, path: "src/viewer.ts" }} />);

    await waitFor(() => {
      expect(viewerItem.getAttribute("aria-pressed")).toBe("true");
      expect(blameItem.getAttribute("aria-pressed")).toBe("false");
    });
  });

  it("CommitViewer reuses DiffPane's diff-table CSS (no separate .diffTable or .codeCell rules)", () => {
    const commitSource = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "CommitViewer.tsx"),
      "utf-8",
    );
    expect(commitSource).not.toMatch(/from\s+["']\.\/CommitViewer\.module\.css["']/);
    expect(commitSource).not.toMatch(/\.diffTable\b/);
    expect(commitSource).not.toMatch(/\.codeCell\b/);
    expect(commitSource).toContain("CommitDiffPane");
  });

  it("isolates split view selection side via data-selecting-side", async () => {
    resetUi({ pr: testRef(1), view: "split" });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/diff")) {
          return { status: 200, ok: true, json: async () => commitDiff };
        }
        return { status: 200, ok: true, json: async () => commitDetail };
      }),
    );

    renderWithData(<CommitViewer commit={{ ...commitRef, path: "src/blame.ts" }} />, { session });

    await waitFor(() => expect(screen.getByText("feat: add super blame feature")).toBeTruthy());
    const table = document.querySelector<HTMLTableElement>("table")!;
    expect(table).toBeTruthy();

    const rightCell = table.querySelector<HTMLElement>('td[data-side="RIGHT"]')!;
    const leftCell = table.querySelector<HTMLElement>('td[data-side="LEFT"]')!;

    rightCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBe("RIGHT");

    leftCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBe("LEFT");
  });
});

const ndjson = (records: unknown[]) =>
  new Response(records.map((r) => JSON.stringify(r)).join("\n") + "\n", { status: 200 });

describe("CommitViewer previous and next commit", () => {
  // Next commits are kept in the shared cache: each test asks afresh.
  afterEach(() => queryClient.clear());

  /** The routes: the next commit is asked of its own route, and only then. */
  const routedNext = (requests: string[], next: string | null) =>
    vi.fn().mockImplementation(async (url: string) => {
      requests.push(url);
      return {
        status: 200,
        ok: true,
        json: async () =>
          url.includes("/commit/next") || url.endsWith("/next")
            ? { next }
            : url.includes("/diff")
              ? commitDiff
              : { ...commitDetail, parent: "p".repeat(40) },
      };
    });

  it("are there without a line history, and change what the tab shows", async () => {
    const tab = { ...commitRef, path: "src/blame.ts", tab: "tab-1" };
    resetUi({
      pr: testRef(1),
      activeCommit: tab,
      commitTabs: [tab],
    });
    const requests: string[] = [];
    vi.stubGlobal("fetch", routedNext(requests, "n".repeat(40)));
    renderWithData(<CommitViewer commit={tab} />, { session });
    const previous = await screen.findByRole("button", { name: /Previous commit/ });
    expect(
      requests.some((url) => url.includes("/commit/next") || url.endsWith("/next")),
      "nothing asked yet",
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /Next commit/ }));
    await waitFor(() => expect(useUi.getState().activeCommit?.oid).toBe("n".repeat(40)));
    expect(useUi.getState().activeCommit?.tab).toBe("tab-1");
    expect(useUi.getState().commitTabs).toHaveLength(1);
    useUi.setState({ activeCommit: tab, commitTabs: [tab] });
    fireEvent.click(previous);
    expect(useUi.getState().activeCommit).toMatchObject({ oid: "p".repeat(40), tab: "tab-1" });
  });

  it("previous is disabled at a root; next disables once the tip says there is none", async () => {
    resetUi({ pr: testRef(1) });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => ({
        status: 200,
        ok: true,
        json: async () =>
          url.includes("/commit/next")
            ? { next: null }
            : url.includes("/diff")
              ? commitDiff
              : commitDetail,
      })),
    );
    renderWithData(<CommitViewer commit={commitRef} />, { session });
    expect(
      (await screen.findByRole("button", { name: /Previous commit/ })).hasAttribute("disabled"),
    ).toBe(true);
    const next = screen.getByRole("button", { name: /Next commit/ });
    fireEvent.click(next);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Next commit/ }).hasAttribute("disabled")).toBe(
        true,
      ),
    );
    fireEvent.focus(screen.getByRole("button", { name: /Next commit/ }).parentElement!);
    expect((await screen.findByRole("tooltip")).textContent).toMatch(/latest commit/);
  });
});

describe("CommitViewer stepping through a line's history", () => {
  const twoHunks: DiffResponse = {
    ...commitDiff,
    files: [
      {
        ...commitDiff.files[0]!,
        hunks: [
          {
            header: "first",
            oldStart: 1,
            newStart: 1,
            lines: [{ type: "add", text: "one", oldNumber: null, newNumber: 1 }],
          },
          {
            header: "second",
            oldStart: 40,
            newStart: 41,
            lines: [{ type: "add", text: "forty-one", oldNumber: null, newNumber: 41 }],
          },
        ],
      },
    ],
  };

  const earlierEntry = {
    index: 3,
    commit: {
      oid: "e".repeat(40),
      short: "eeeeeee",
      author: "Earlier Author",
      authorTime: "2025-01-01T00:00:00Z",
      summary: "an earlier change",
      inPr: false,
    },
    kind: "change",
    parent: "f".repeat(40),
    before: null,
    after: { oid: "e".repeat(40), path: "src/blame.ts", exists: true, focusLine: 7 },
    predecessor: null,
    confidence: "likely",
    shape: "line",
    whitespaceOnly: false,
    ignoredByBlame: false,
    rows: [],
    trackedRow: 0,
    truncated: false,
  };

  const navRef = {
    ...commitRef,
    tab: "tab-1",
    parent: "p".repeat(40),
    focus: { path: "src/blame.ts", line: 41 },
    nav: {
      walk: {
        id: "walk-1",
        start: { rev: "head-sha", path: "src/blame.ts", line: 9, side: "RIGHT" as const },
        deep: false,
        scope: "head",
      },
      index: 2,
      label: "Likely previous version",
    },
  };

  const routed = (requests: string[], step: unknown[], detail = commitDetail) =>
    vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      requests.push(url);
      if (url.includes("/whitespace-mode")) {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        return { status: 200, ok: true, json: async () => ({ mode: body.mode ?? "shown" }) };
      }
      if (url.includes("/line-history")) return ndjson(step);
      if (url.includes("/diff")) return { status: 200, ok: true, json: async () => twoHunks };
      return { status: 200, ok: true, json: async () => detail };
    });

  const walkRecord = {
    kind: "walk",
    id: "walk-1",
    history: "full",
    start: navRef.nav.walk.start,
    deep: false,
  };

  it("asks for the parent it was opened with, and says so when it isn't the first", async () => {
    resetUi({ pr: testRef(1) });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      routed(requests, [walkRecord, { kind: "end", reason: "first-seen", nextIndex: 3 }], {
        ...commitDetail,
        parents: ["1".repeat(40), "p".repeat(40)],
        parent: "p".repeat(40),
      }),
    );
    renderWithData(<CommitViewer commit={navRef} />, { session });
    await waitFor(() => expect(screen.getByText("Compared with parent ppppppp")).toBeTruthy());
    const commitRequests = requests.filter((url) => !url.includes("/line-history"));
    expect(commitRequests.length).toBeGreaterThan(0);
    for (const url of commitRequests) expect(url).toContain(`parent=${"p".repeat(40)}`);
  });

  it("interleaves each hunk's header with its own lines, and flashes the focused line", async () => {
    resetUi({ pr: testRef(1) });
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    vi.stubGlobal(
      "fetch",
      routed([], [walkRecord, { kind: "end", reason: "first-seen", nextIndex: 3 }]),
    );
    const { container } = renderWithData(<CommitViewer commit={navRef} />, { session });
    await waitFor(() => expect(screen.getByText("forty-one")).toBeTruthy());
    const texts = [...container.querySelectorAll("tbody tr")].map((row) => row.textContent ?? "");
    expect(texts.findIndex((t) => t.includes("second"))).toBeGreaterThan(
      texts.findIndex((t) => t.includes("one")),
    );
    const focused = container.querySelector('[data-right-key="RIGHT:41"]');
    await waitFor(() => expect(focused?.className).toMatch(/flash/));
    expect(scrolled.mock.contexts).toContain(focused);
  });

  it("offers Show whitespace when hiding it hides the focused line's change", async () => {
    resetUi({ pr: testRef(1), hideWhitespace: true });
    vi.stubGlobal(
      "fetch",
      routed([], [walkRecord, { kind: "end", reason: "first-seen", nextIndex: 3 }]),
    );
    renderWithData(
      <CommitViewer commit={{ ...navRef, focus: { path: "src/blame.ts", line: 99 } }} />,
      {
        session,
      },
    );
    const button = await screen.findByRole("button", { name: "Show whitespace" });
    fireEvent.click(button);
    await waitFor(() => expect(useUi.getState().hideWhitespace).toBe(false));
  });

  it("Earlier opens the step before at its line and parent; Later comes back", async () => {
    resetUi({
      pr: testRef(1),
      activeCommit: navRef,
      commitTabs: [navRef],
    });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      routed(requests, [
        walkRecord,
        { kind: "entry", entry: earlierEntry },
        { kind: "end", reason: "more", nextIndex: 4 },
      ]),
    );
    renderWithData(<CommitViewer commit={navRef} />, { session });
    expect(await screen.findByText("Likely previous version")).toBeTruthy();
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: /Earlier change to this line/ })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
    const earlier = screen.getByRole("button", { name: /Earlier change to this line/ });
    const step = requests.find((url) => url.includes("/line-history"))!;
    const params = new URL(step, "http://x").searchParams;
    expect([
      params.get("from"),
      params.get("visible"),
      params.get("ws"),
      params.get("ignored"),
      params.get("walk"),
    ]).toEqual(["3", "1", "show", "show", "walk-1"]);
    fireEvent.click(earlier);
    const moved = useUi.getState().activeCommit!;
    expect(moved.oid).toBe("e".repeat(40));
    expect(moved.parent).toBe("f".repeat(40));
    expect(moved.focus).toEqual({ path: "src/blame.ts", line: 7 });
    expect(moved.nav?.index).toBe(3);
    expect(moved.later?.[0]?.oid).toBe(commitRef.oid);
    expect(useUi.getState().commitTabs).toHaveLength(1);
    // Later returns to where Earlier left.
    const { stepToLaterCommit } = await import("../actions.ts");
    stepToLaterCommit();
    expect(useUi.getState().activeCommit?.oid).toBe(commitRef.oid);
    expect(useUi.getState().activeCommit?.later ?? []).toEqual([]);
  });

  it("at the end of the line's history, Earlier is disabled", async () => {
    resetUi({ pr: testRef(1) });
    vi.stubGlobal(
      "fetch",
      routed([], [walkRecord, { kind: "end", reason: "first-seen", nextIndex: 3 }]),
    );
    renderWithData(<CommitViewer commit={navRef} />, { session });
    const earlier = await screen.findByRole("button", { name: /Earlier change to this line/ });
    await waitFor(() => expect(earlier.hasAttribute("disabled")).toBe(true));
    expect(screen.getByRole("button", { name: /Later change/ }).hasAttribute("disabled")).toBe(
      true,
    );
    // It says why: the history's own ending, read ahead.
    fireEvent.focus(screen.getByRole("button", { name: /Earlier change/ }).parentElement!);
    expect((await screen.findByRole("tooltip")).textContent).toMatch(/First seen in/);
  });

  it("without navigation there are no Earlier and Later", async () => {
    resetUi({ pr: testRef(1) });
    vi.stubGlobal("fetch", routed([], []));
    renderWithData(<CommitViewer commit={{ ...commitRef, parent: "p".repeat(40) }} />, { session });
    await waitFor(() => expect(screen.getByText("feat: add super blame feature")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Earlier change/ })).toBeNull();
  });
  it("offers Show whitespace when hiding it hides the whole commit's change", async () => {
    resetUi({ pr: testRef(1), hideWhitespace: true });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/line-history")) {
          return ndjson([walkRecord, { kind: "end", reason: "first-seen", nextIndex: 3 }]);
        }
        return {
          status: 200,
          ok: true,
          json: async () =>
            url.includes("/diff") ? { ...twoHunks, files: [], whitespaceOnly: true } : commitDetail,
        };
      }),
    );
    renderWithData(<CommitViewer commit={navRef} />, { session });
    expect(await screen.findByRole("button", { name: "Show whitespace" })).toBeTruthy();
  });

  it("scrolls to the focused line when the diff lands before the commit's details", async () => {
    resetUi({ pr: testRef(1) });
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const details: { release: () => void } = { release: () => {} };
    const detailsHeld = new Promise<void>((resolve) => {
      details.release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        if (url.includes("/line-history")) {
          return ndjson([walkRecord, { kind: "end", reason: "first-seen", nextIndex: 3 }]);
        }
        if (url.includes("/diff")) return { status: 200, ok: true, json: async () => twoHunks };
        await detailsHeld;
        return { status: 200, ok: true, json: async () => commitDetail };
      }),
    );
    const { container } = renderWithData(<CommitViewer commit={navRef} />, { session });
    await new Promise((resolve) => setTimeout(resolve, 50));
    details.release();
    await screen.findByText("forty-one");
    await waitFor(() =>
      expect(scrolled.mock.contexts).toContain(
        container.querySelector('[data-right-key="RIGHT:41"]'),
      ),
    );
  });

  it("a newly focused line selects its file again, whatever was picked meanwhile", async () => {
    resetUi({ pr: testRef(1) });
    vi.stubGlobal(
      "fetch",
      routed([], [walkRecord, { kind: "end", reason: "first-seen", nextIndex: 3 }]),
    );
    const first = { ...navRef, focus: { path: "src/blame.ts", line: 41 } };
    const { rerender } = renderWithData(<CommitViewer commit={first} />, { session });
    const other = (await screen.findByText("src/viewer.ts")).closest("li")!;
    fireEvent.click(other);
    await waitFor(() => expect(other.getAttribute("aria-pressed")).toBe("true"));
    rerender(<CommitViewer commit={{ ...first, focus: { path: "src/blame.ts", line: 1 } }} />);
    await waitFor(() =>
      expect(screen.getByText("src/blame.ts").closest("li")!.getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
  });

  it("a paused read-ahead says so and retries", async () => {
    resetUi({ pr: testRef(1) });
    const requests: string[] = [];
    let paused = true;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        requests.push(url);
        if (url.includes("/line-history")) {
          return ndjson(
            paused
              ? [walkRecord, { kind: "end", reason: "paused", nextIndex: 3 }]
              : [
                  walkRecord,
                  { kind: "entry", entry: earlierEntry },
                  { kind: "end", reason: "more", nextIndex: 4 },
                ],
          );
        }
        if (url.includes("/diff")) return { status: 200, ok: true, json: async () => twoHunks };
        return { status: 200, ok: true, json: async () => commitDetail };
      }),
    );
    renderWithData(<CommitViewer commit={navRef} />, { session });
    const retry = await screen.findByRole("button", { name: "Retry" });
    fireEvent.focus(screen.getByRole("button", { name: /Earlier change/ }).parentElement!);
    expect((await screen.findByRole("tooltip")).textContent).toMatch(
      /Couldn't load the earlier change yet/,
    );
    paused = false;
    fireEvent.click(retry);
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: /Earlier change to this line/ })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
  });

  it("when a deepen replaced the walk, Earlier follows the new one from this entry", async () => {
    resetUi({
      pr: testRef(1),
      activeCommit: navRef,
      commitTabs: [navRef],
    });
    const here = { ...earlierEntry, index: 2, commit: { ...earlierEntry.commit, oid: navRef.oid } };
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => {
        requests.push(url);
        if (url.includes("/line-history")) {
          return ndjson(
            new URL(url, "http://x").searchParams.has("walk")
              ? [walkRecord, { kind: "end", reason: "stale", nextIndex: 3 }]
              : [
                  { ...walkRecord, id: "walk-2" },
                  { kind: "entry", entry: here },
                  { kind: "entry", entry: earlierEntry },
                  { kind: "end", reason: "more", nextIndex: 4 },
                ],
          );
        }
        if (url.includes("/diff")) return { status: 200, ok: true, json: async () => twoHunks };
        return { status: 200, ok: true, json: async () => commitDetail };
      }),
    );
    renderWithData(<CommitViewer commit={navRef} />, { session });
    await screen.findByRole("button", { name: /Earlier change to this line/ });
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: /Earlier change to this line/ })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
    const again = new URL(requests.filter((u) => u.includes("/line-history"))[1]!, "http://x");
    expect(again.searchParams.get("from")).toBe("2");
    fireEvent.click(screen.getByRole("button", { name: /Earlier change to this line/ }));
    const moved = useUi.getState().activeCommit!;
    expect(moved.oid).toBe("e".repeat(40));
    expect(moved.nav?.walk.id).toBe("walk-2");
    expect(moved.nav?.index).toBe(3);
  });
});

/** A commit tab opened from a line's history. */
const tabOf = (oid: string, parent: string) => ({
  repoPath: "octo/purr",
  oid,
  parent,
  nav: {
    walk: {
      id: `walk-${oid}`,
      start: { rev: "head-sha", path: "f.ts", line: 1, side: "RIGHT" as const },
      deep: false,
      scope: "head",
    },
    index: 1,
    label: null,
  },
});

describe("commit tabs", () => {
  it("returning to a tab from the sessions menu keeps its parent and history", async () => {
    const { activateCommitTab, openCommitSession } = await import("../actions.ts");
    resetUi({ pr: testRef(1), commitTabs: [], activeCommit: null });
    const tab = tabOf("a".repeat(40), "p".repeat(40));
    openCommitSession(tab.repoPath, tab.oid, undefined, {
      parent: tab.parent,
      nav: tab.nav,
    });
    const stored = useUi.getState().commitTabs[0]!;
    useUi.setState({ activeCommit: null });
    activateCommitTab(stored);
    expect(useUi.getState().activeCommit).toEqual(stored);
  });

  it("closing one parent's view of a commit leaves the other's", async () => {
    const { closeCommitSession, openCommitSession } = await import("../actions.ts");
    resetUi({ pr: testRef(1), commitTabs: [], activeCommit: null });
    const oid = "a".repeat(40);
    openCommitSession("octo/purr", oid, undefined, { parent: "p".repeat(40) });
    openCommitSession("octo/purr", oid, undefined, { parent: "q".repeat(40) });
    const [first, second] = useUi.getState().commitTabs;
    closeCommitSession(first!);
    expect(useUi.getState().commitTabs).toEqual([second]);
  });

  it("stepping into a commit another tab shows changes only the active tab", async () => {
    const { openCommitSession, stepToEarlierCommit, stepToLaterCommit } =
      await import("../actions.ts");
    resetUi({ pr: testRef(1), commitTabs: [], activeCommit: null });
    const a = tabOf("a".repeat(40), "p".repeat(40));
    const b = tabOf("b".repeat(40), "q".repeat(40));
    openCommitSession(b.repoPath, b.oid, undefined, { parent: b.parent, nav: b.nav });
    openCommitSession(a.repoPath, a.oid, undefined, { parent: a.parent, nav: a.nav });
    const before = useUi.getState().commitTabs[0];
    stepToEarlierCommit({ repoPath: b.repoPath, oid: b.oid, parent: b.parent, nav: b.nav });
    stepToLaterCommit();
    const tabs = useUi.getState().commitTabs;
    expect(tabs).toHaveLength(2);
    expect(tabs[0]).toEqual(before);
    expect(tabs[1]?.oid).toBe(a.oid);
  });
});

describe("CommitViewer server-side syntax highlighting", () => {
  afterEach(() => queryClient.clear());

  const diffWithBlobs: DiffResponse = {
    files: [
      {
        path: "src/blame.ts",
        oldPath: "src/blame.ts",
        oldBlob: "old-blob-sha",
        newBlob: "new-blob-sha",
        displayPath: "src/blame.ts",
        status: "modified",
        binary: false,
        additions: 1,
        deletions: 1,
        hunks: [
          {
            header: "class BlameGutter",
            oldStart: 1,
            newStart: 1,
            lines: [
              {
                type: "context",
                text: "const shared = 1 < 2;",
                oldNumber: 1,
                newNumber: 1,
              },
              { type: "del", text: "const oldVal = true;", oldNumber: 2, newNumber: null },
              { type: "add", text: "const newVal = false;", oldNumber: null, newNumber: 2 },
            ],
          },
        ],
      },
    ],
    revs: { left: "parent-commit-sha", right: commitRef.oid },
    whitespaceOnly: false,
  };

  it("renders escaped text before server highlight resolves, then server HTML in unified and split views (PR session)", async () => {
    resetUi({ pr: testRef(1), view: "unified" });
    const leftGate = Promise.withResolvers<Response>();
    const rightGate = Promise.withResolvers<Response>();
    const requestedUrls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        if (url.includes("/highlight?")) {
          const rev = new URL(url, "http://localhost").searchParams.get("rev");
          return rev === "parent-commit-sha" ? leftGate.promise : rightGate.promise;
        }
        if (url.includes("/diff")) {
          return Promise.resolve(new Response(JSON.stringify(diffWithBlobs), { status: 200 }));
        }
        return Promise.resolve(new Response(JSON.stringify(commitDetail), { status: 200 }));
      }),
    );

    const { container } = renderWithData(<CommitViewer commit={commitRef} />, { session });
    await waitFor(() => expect(screen.getByText("@@ -1 +1 @@ class BlameGutter")).toBeTruthy());

    // 1. Unified view before highlight arrives: escaped text (with intraline diff marks), no syntax spans
    const unifiedRows = container.querySelectorAll("tbody tr");
    expect(unifiedRows).toHaveLength(4); // 1 hunk header + 3 lines
    expect(
      unifiedRows[1]!
        .querySelector("td[data-code-cell]")!
        .querySelector(".code-body > span:not(.marker)")!.innerHTML,
    ).toBe("const shared = 1 &lt; 2;");
    expect(
      unifiedRows[2]!
        .querySelector("td[data-code-cell]")!
        .querySelector(".code-body > span:not(.marker)")!.textContent,
    ).toBe("const oldVal = true;");
    expect(
      unifiedRows[3]!
        .querySelector("td[data-code-cell]")!
        .querySelector(".code-body > span:not(.marker)")!.textContent,
    ).toBe("const newVal = false;");
    expect(container.querySelector('[class*="hl-"]')).toBeNull();

    // PR-scoped highlight route was requested for both parent and commit
    expect(
      requestedUrls.some((u) =>
        u.startsWith("/api/pr/L1/highlight?rev=parent-commit-sha&path=src%2Fblame.ts"),
      ),
    ).toBe(true);
    expect(
      requestedUrls.some((u) =>
        u.startsWith(`/api/pr/L1/highlight?rev=${commitRef.oid}&path=src%2Fblame.ts`),
      ),
    ).toBe(true);

    // 2. Resolve server highlights for both sides
    await act(async () => {
      leftGate.resolve(
        new Response(
          JSON.stringify({
            blob: "old-blob-sha",
            language: "typescript",
            lines: [
              '<span class="hl-keyword">const</span> shared = 1 &lt; 2;',
              '<span class="hl-keyword">const</span> oldVal = <span class="hl-attr">true</span>;',
            ],
          }),
          { status: 200 },
        ),
      );
      rightGate.resolve(
        new Response(
          JSON.stringify({
            blob: "new-blob-sha",
            language: "typescript",
            lines: [
              '<span class="hl-keyword">const</span> shared = 1 &lt; 2;',
              '<span class="hl-keyword">const</span> newVal = <span class="hl-attr">false</span>;',
            ],
          }),
          { status: 200 },
        ),
      );
    });

    await waitFor(() =>
      expect(
        unifiedRows[2]!.querySelector("td[data-code-cell]")!.querySelector(".hl-attr")?.textContent,
      ).toBe("true"),
    );
    expect(
      unifiedRows[3]!.querySelector("td[data-code-cell]")!.querySelector(".hl-attr")?.textContent,
    ).toBe("false");

    // 3. Switch to split view: left and right cells take their side's server HTML
    act(() => {
      useUi.setState({ view: "split" });
    });

    const splitRows = container.querySelectorAll("tbody tr");
    expect(splitRows).toHaveLength(3); // 1 hunk header + 1 context pair + 1 del/add pair
    const leftCode = splitRows[2]!.querySelector<HTMLElement>(
      'td[data-code-cell][data-side="LEFT"]',
    )!;
    const rightCode = splitRows[2]!.querySelector<HTMLElement>(
      'td[data-code-cell][data-side="RIGHT"]',
    )!;
    expect(leftCode.querySelector(".hl-attr")?.textContent).toBe("true");
    expect(rightCode.querySelector(".hl-attr")?.textContent).toBe("false");
  });

  it("requests the repo-scoped highlight route when opened on a repo session (pr is null)", async () => {
    resetUi({ pr: null, view: "split" });
    const requestedUrls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        if (url.includes("/highlight?")) {
          const rev = new URL(url, "http://localhost").searchParams.get("rev");
          const isLeft = rev === "parent-commit-sha";
          return new Response(
            JSON.stringify({
              blob: isLeft ? "old-blob-sha" : "new-blob-sha",
              language: "typescript",
              lines: [
                '<span class="hl-keyword">const</span> shared = 1 &lt; 2;',
                isLeft
                  ? '<span class="hl-keyword">const</span> oldVal = <span class="hl-attr">true</span>;'
                  : '<span class="hl-keyword">const</span> newVal = <span class="hl-attr">false</span>;',
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/diff")) {
          return new Response(JSON.stringify(diffWithBlobs), { status: 200 });
        }
        return new Response(JSON.stringify(commitDetail), { status: 200 });
      }),
    );

    const { container } = renderWithData(<CommitViewer commit={commitRef} />);
    await waitFor(() => expect(container.querySelector(".hl-attr")?.textContent).toBe("true"));

    expect(
      requestedUrls.some((u) =>
        u.startsWith(
          "/api/hosts/github.com/repos/octo/purr/highlight?rev=parent-commit-sha&path=src%2Fblame.ts",
        ),
      ),
    ).toBe(true);
    expect(
      requestedUrls.some((u) =>
        u.startsWith(
          `/api/hosts/github.com/repos/octo/purr/highlight?rev=${commitRef.oid}&path=src%2Fblame.ts`,
        ),
      ),
    ).toBe(true);
    expect(requestedUrls.some((u) => u.includes("/api/pr/"))).toBe(false);
  });
});

it("has the opening lines a hunk starts inside above it, once its blocks are there", async () => {
  resetUi({ pr: null, view: "split" });
  const revs = { left: "parent-commit-sha", right: commitRef.oid };
  let blockRequests = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const isLeft = new URL(url, "http://localhost").searchParams.get("rev") === revs.left;
      const { lines, blocks } = NESTED[isLeft ? "LEFT" : "RIGHT"];
      const answer = { blob: isLeft ? "old-blob" : "new-blob", language: "typescript" };
      if (url.includes("/highlight?")) return Response.json({ ...answer, lines });
      if (url.includes("/blocks?")) {
        blockRequests++;
        return Response.json({ ...answer, blocks });
      }
      if (!url.includes("/diff")) return Response.json(commitDetail);
      const file = nestedFile("src/blame.ts", { hunks: [nestedHunk(8, 14)] });
      return Response.json({ files: [file], revs, whitespaceOnly: false } satisfies DiffResponse);
    }),
  );
  const { container } = renderWithData(<CommitViewer commit={commitRef} />);
  await waitFor(() => expect(container.querySelector("[data-hunk-head]")).not.toBeNull());
  await waitFor(() => expect(blockRequests).toBe(2));
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(container.querySelectorAll("tr[data-pin-row]")).toHaveLength(0);
  act(() => useUi.setState({ view: "unified" }));
  const lines = [...container.querySelectorAll('[data-pin-cell="code"]')].map((cell) =>
    cell.getAttribute("data-pin-line"),
  );
  expect(lines).toEqual(["1", "4", "7"]);
  queryClient.clear();
});

describe("a pinned line of a commit that the diff leaves out", () => {
  const PATH = "src/blame.ts";
  let scrolledTo: (string | undefined)[];
  let release: () => void;
  const row = (): Element | null => document.querySelector('tr[data-right-key="RIGHT:8"]');
  const timesGoneTo = (): number => scrolledTo.filter((line) => line === "RIGHT:8").length;
  const press = (): void => {
    fireEvent.click(
      document.querySelector('[data-pin-room] [data-pin-line="8"] [data-pin-code]')!,
      { detail: 1 },
    );
  };
  /** The commit's one hunk starts at line 19, inside a block that line 8 opens. */
  const open = async (): Promise<void> => {
    const commit = { ...commitRef, tab: "commit" };
    resetUi({ pr: null, activeCommit: commit, commitTabs: [commit], view: "split" });
    const revs = { left: "parent-commit-sha", right: commitRef.oid };
    const answered = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blockRequests = 0;
    scrolledTo = [];
    Element.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolledTo.push(this.dataset.rightKey);
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const { pathname, searchParams } = new URL(input, "http://localhost");
        const isLeft = searchParams.get("rev") === revs.left;
        const { lines, blocks } = NESTED[isLeft ? "LEFT" : "RIGHT"];
        const answer = { blob: isLeft ? "old-blob" : "new-blob", language: "typescript" };
        if (pathname.endsWith("/highlight")) return Response.json({ ...answer, lines });
        if (pathname.endsWith("/blocks")) {
          blockRequests++;
          return Response.json({ ...answer, blocks });
        }
        if (pathname.endsWith("/lines")) {
          await answered;
          const [from, to] = [Number(searchParams.get("from")), Number(searchParams.get("to"))];
          const asked = lines.slice(from - 1, to).map(decodeHtmlText);
          return Response.json({ rev: revs.right, path: PATH, from, to, lines: asked });
        }
        if (!pathname.endsWith("/diff")) return Response.json(commitDetail);
        const file = nestedFile(PATH, { hunks: [nestedHunk(19, 23)] });
        return Response.json({ files: [file], revs, whitespaceOnly: false } satisfies DiffResponse);
      }),
    );
    const { container } = renderWithData(<CommitViewer commit={commitRef} />);
    await waitFor(() => expect(container.querySelector("[data-hunk-head]")).not.toBeNull());
    await waitFor(() => expect(blockRequests).toBe(2));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    act(() => useUi.setState({ view: "unified" }));
  };
  afterEach(() => queryClient.clear());

  it("is added and gone to, each time it is pressed", async () => {
    await open();
    press();
    expect(row()).toBeNull();
    release();
    await waitFor(() => expect(timesGoneTo()).toBe(1));
    expect(row()!.className).toContain("focus");
    expect(useUi.getState().toast).toBeNull();
    // While it still flashes.
    act(press);
    await waitFor(() => expect(timesGoneTo()).toBe(2));
  });

  it("isn't waited for once the reader scrolls", async () => {
    await open();
    act(() => useUi.setState({ flashLine: "RIGHT:8" }));
    fireEvent.wheel(document.querySelector("[data-diff-root]")!, { deltaY: 10 });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(useUi.getState().toast).toBeNull();
    expect(timesGoneTo()).toBe(0);
  });
});

it.each(["split", "unified"] as const)(
  "finds both commit sides in %s and hands off whole-file search",
  async (view) => {
    resetUi({ pr: null, activeCommit: { ...commitRef, tab: "commit" }, view });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (url: string) => ({
        status: 200,
        ok: true,
        json: async () => (url.includes("/diff") ? commitDiff : commitDetail),
      })),
    );
    const { container } = renderWithData(<CommitViewer commit={commitRef} />, { session });
    await screen.findByText("@@ -1 +1 @@ class BlameGutter");
    const scroller = container.querySelector<HTMLElement>("[data-diff-root]")!;
    scroller.scrollTo = vi.fn();
    const controller = findController(COMMIT_MAIN_PANEL_ID);
    act(() => controller.open("const"));
    await waitFor(() => expect(controller.getSnapshot().index.matches).toHaveLength(2));
    expect(controller.getSnapshot().index.matches.map((m) => m.side)).toEqual(["LEFT", "RIGHT"]);
    expect(container.querySelectorAll("mark.find-match")).toHaveLength(2);
    expect(container.querySelectorAll("mark.find-current")).toHaveLength(1);
    fireEvent.click(screen.getByText("Search whole file…"));
    expect(selectSearchOpen(useUi.getState())).toBe(true);
  },
);

it("replaces find sources when selecting another commit file", async () => {
  resetUi({ pr: null, activeCommit: { ...commitRef, tab: "commit" } });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (url: string) => ({
      status: 200,
      ok: true,
      json: async () => {
        if (!url.includes("/diff")) return commitDetail;
        if (!url.includes("viewer.ts")) return commitDiff;
        return {
          ...commitDiff,
          files: [{ ...commitDiff.files[0]!, path: "src/viewer.ts", hunks: [] }],
        };
      },
    })),
  );
  const { container } = renderWithData(<CommitViewer commit={commitRef} />, { session });
  await screen.findByText("@@ -1 +1 @@ class BlameGutter");
  container.querySelector<HTMLElement>("[data-diff-root]")!.scrollTo = vi.fn();
  const controller = findController(COMMIT_MAIN_PANEL_ID);
  act(() => controller.open("const"));
  await waitFor(() => expect(controller.getSnapshot().index.matches).toHaveLength(2));
  const before = controller.getSnapshot().docId;
  fireEvent.click(screen.getByText("src/viewer.ts"));
  await waitFor(() => expect(controller.getSnapshot().docId).not.toBe(before));
  await waitFor(() => expect(controller.getSnapshot().index.matches).toHaveLength(0));
});

it("supports DefinitionPeek, side-by-side BlobPane for unchanged files, and fullContext/LEFT focus in standalone commit tabs", async () => {
  const tab = { ...commitRef, path: "src/blame.ts", tab: "commit-1" };
  resetUi({ pr: null, activeCommit: tab, commitTabs: [tab], view: "split" });

  const fullBlameDiff: DiffResponse = {
    ...commitDiff,
    files: [
      {
        ...commitDiff.files[0]!,
        hunks: [
          {
            header: "class BlameGutter",
            oldStart: 1,
            newStart: 1,
            lines: [
              { type: "del", oldNumber: 1, newNumber: null, text: "const legacyHelper = true;" },
              {
                type: "add",
                oldNumber: null,
                newNumber: 1,
                text: "const newHelper = buildGutter();",
              },
              { type: "context", oldNumber: 40, newNumber: 50, text: "function buildGutter() {}" },
            ],
          },
        ],
      },
    ],
  };

  const diffUrls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/definition")) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            name: "buildGutter",
            complete: true,
            candidates: [
              {
                name: "buildGutter",
                kind: "function",
                path: "src/untouched.ts",
                line: 8,
                prStatus: "none",
                match: "import",
              },
            ],
          }),
        };
      }
      if (url.includes("/blob?")) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            owner: "octo",
            repo: "purr",
            rev: commitRef.oid,
            oid: commitRef.oid,
            path: "src/untouched.ts",
            content: "export function buildGutter() {}\n",
            lines: ["export function buildGutter() {}"],
            totalLines: 1,
            binary: false,
            size: 33,
          }),
        };
      }
      if (url.includes("/diff")) {
        diffUrls.push(url);
        return {
          status: 200,
          ok: true,
          json: async () => (url.includes("context=100000") ? fullBlameDiff : commitDiff),
        };
      }
      return { status: 200, ok: true, json: async () => commitDetail };
    }),
  );

  const { rerender } = renderWithData(<CommitViewer commit={useUi.getState().activeCommit!} />);
  await screen.findByText("@@ -1 +1 @@ class BlameGutter");

  // Select identifier on RIGHT cell -> SelectionActionsBar -> Definition -> Open unchanged file in side BlobPane
  const rightText = commitDiff.files[0]!.hunks[0]!.lines[2]!.text; // "+ const newBlame = true;"
  const identIdx = rightText.indexOf("newBlame");
  act(() =>
    useUi.setState({
      occurrence: {
        term: "newBlame",
        wholeWord: true,
        slotKey: "1:newBlame",
        at: {
          kind: "diff",
          pane: COMMIT_MAIN_PANEL_ID,
          path: "src/blame.ts",
          side: "RIGHT",
          line: 2,
          textLength: rightText.length,
          anchorOffset: identIdx,
          focusOffset: identIdx + "newBlame".length,
        },
      },
    }),
  );

  await screen.findByRole("toolbar", { name: "Actions for newBlame" });
  fireEvent.click(screen.getByRole("button", { name: "Definition" }));
  const peek = await screen.findByRole("dialog", { name: "Definition of buildGutter" });
  expect(peek.textContent).toContain("src/untouched.ts:8");

  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  // Side BlobPane mounts directly inside CommitViewer!
  expect(
    await screen.findByRole("region", { name: `src/untouched.ts at ${commitRef.oid.slice(0, 7)}` }),
  ).toBeTruthy();

  // Closing the snapshot panel removes the side split cleanly
  fireEvent.click(screen.getByRole("button", { name: "Close snapshot panel" }));
  expect(
    screen.queryByRole("region", { name: `src/untouched.ts at ${commitRef.oid.slice(0, 7)}` }),
  ).toBeNull();

  // Focusing a line with fullContext: true requests context=100000 so out-of-hunk lines render & flash
  const { focusCommitFileLine } = await import("../actions.ts");
  act(() => focusCommitFileLine("src/blame.ts", 50, { side: "RIGHT", fullContext: true }));
  rerender(<CommitViewer commit={useUi.getState().activeCommit!} />);
  await waitFor(() => expect(diffUrls.some((u) => u.includes("context=100000"))).toBe(true));
});

it("attaches ⌘-hover and ⌘-click definition listeners after CommitViewer finishes async detail loading, and closes peek on diffScroll", async () => {
  const tab = { ...commitRef, path: "src/blame.ts", tab: "commit-1" };
  resetUi({ pr: null, activeCommit: tab, commitTabs: [tab], view: "split" });

  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/definition")) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            name: "newBlame",
            complete: true,
            candidates: [
              {
                name: "newBlame",
                kind: "constant",
                path: "src/blame.ts",
                line: 2,
                prStatus: "modified",
                match: "local",
              },
            ],
          }),
        };
      }
      if (url.includes("/diff")) {
        return { status: 200, ok: true, json: async () => commitDiff };
      }
      return { status: 200, ok: true, json: async () => commitDetail };
    }),
  );

  const { container } = renderWithData(<CommitViewer commit={tab} />);
  // Initially in pending state before mainContent mounts
  expect(container.querySelector("[data-panel-id='commit-main']")).toBeNull();

  await screen.findByText("@@ -1 +1 @@ class BlameGutter");
  const rightAddCell = container.querySelector<HTMLElement>(
    'tr[data-right-key="RIGHT:2"] td[data-code-cell][data-side="RIGHT"]',
  )!;
  expect(rightAddCell).toBeTruthy();

  // ⌘-mousemove underlines `newBlame`
  fireEvent.mouseMove(rightAddCell, { metaKey: true });
  expect(rightAddCell.querySelector("[data-def-hover]")?.textContent).toBe("newBlame");

  // ⌘-click opens the DefinitionPeek popper
  fireEvent.click(rightAddCell, { metaKey: true, button: 0 });
  const dialog = await screen.findByRole("dialog", { name: "Definition of newBlame" });
  await waitFor(() => expect(dialog.textContent).toContain("src/blame.ts:2"));

  // Scrolling the nested `.diffScroll` container closes the popper
  const scroller = container.querySelector<HTMLElement>("[data-diff-root]")!;
  fireEvent.scroll(scroller);
  expect(screen.queryByRole("dialog", { name: "Definition of newBlame" })).toBeNull();
});

it("scrolls unwrapped lines per-side in split view and per-file in unified view (never per-line)", async () => {
  const tab = { ...commitRef, path: "src/blame.ts", tab: "commit-1" };
  resetUi({ pr: null, activeCommit: tab, commitTabs: [tab], view: "split", wrap: false });

  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/diff")) {
        return { status: 200, ok: true, json: async () => commitDiff };
      }
      return { status: 200, ok: true, json: async () => commitDetail };
    }),
  );

  const { container, rerender } = renderWithData(<CommitViewer commit={tab} />);
  await screen.findByText("@@ -1 +1 @@ class BlameGutter");

  // Split nowrap mounts the sticky per-side scrollbar strip and syncs --split-scroll-left/right
  const leftBar = container.querySelector<HTMLElement>('[data-split-scrollbar="left"]');
  const rightBar = container.querySelector<HTMLElement>('[data-split-scrollbar="right"]');
  expect(leftBar).not.toBeNull();
  expect(rightBar).not.toBeNull();

  const tableWrap = container.querySelector<HTMLElement>(".diff-table-wrap")!;
  expect(tableWrap).not.toBeNull();

  Object.defineProperty(leftBar!, "scrollLeft", { value: 48, writable: true });
  fireEvent.scroll(leftBar!);
  expect(tableWrap.style.getPropertyValue("--split-scroll-left")).toBe("48px");

  // Horizontal wheel over a RIGHT cell forwards deltaX to rightBar.scrollLeft
  const rightCell = container.querySelector<HTMLElement>('td[data-code-cell][data-side="RIGHT"]')!;
  Object.defineProperty(rightBar!, "scrollLeft", { value: 0, writable: true });
  fireEvent.wheel(rightCell, { deltaX: 30, deltaY: 0 });
  expect(rightBar!.scrollLeft).toBe(30);

  // Unified nowrap removes the split strip and lets the whole table scroll inside diffScroll
  act(() => useUi.setState({ view: "unified" }));
  rerender(<CommitViewer commit={tab} />);
  expect(container.querySelector("[data-split-strip]")).toBeNull();
});

it("supports hunk symbol breadcrumbs, formatting-only hunk marking, symbol expansion/folding, context cycling, changed-symbols menu, and blame gutter without review checkboxes", async () => {
  const tab = { ...commitRef, path: "src/blame.ts", tab: "commit-1" };
  resetUi({ pr: null, activeCommit: tab, commitTabs: [tab], view: "unified", wrap: true });

  const expandableDiff: DiffResponse = {
    revs: { left: "parent-sha", right: commitRef.oid },
    whitespaceOnly: false,
    files: [
      {
        path: "src/blame.ts",
        oldPath: "src/blame.ts",
        displayPath: "src/blame.ts",
        oldBlob: "old-blob-1",
        newBlob: "new-blob-1",
        status: "modified",
        binary: false,
        additions: 2,
        deletions: 2,
        hunks: [
          {
            header: "class BlameGutter",
            oldStart: 5,
            newStart: 5,
            lines: [
              { type: "context", text: "    const a = 1;", oldNumber: 5, newNumber: 5 },
              { type: "del", text: "    return a;", oldNumber: 6, newNumber: null },
              { type: "add", text: "    return a + 1;", oldNumber: null, newNumber: 6 },
            ],
          },
          {
            header: "function reformatted()",
            oldStart: 12,
            newStart: 12,
            lines: [
              { type: "del", text: "  return   42;", oldNumber: 12, newNumber: null },
              { type: "add", text: "  return 42;", oldNumber: null, newNumber: 12 },
            ],
          },
        ],
      },
    ],
  };

  const symbolsPayload = {
    oldBlob: "old-blob-1",
    newBlob: "new-blob-1",
    oldOutline: {
      blob: "old-blob-1",
      language: "typescript",
      symbols: [
        {
          id: "1:class:BlameGutter",
          name: "BlameGutter",
          kind: "class",
          startLine: 1,
          endLine: 9,
          headerEndLine: 1,
          children: [
            {
              id: "2:method:unchangedHelper",
              name: "unchangedHelper",
              kind: "method",
              startLine: 2,
              endLine: 3,
              headerEndLine: 2,
              children: [],
            },
            {
              id: "4:method:compute",
              name: "compute",
              kind: "method",
              startLine: 4,
              endLine: 7,
              headerEndLine: 4,
              children: [],
            },
          ],
        },
        {
          id: "11:function:reformatted",
          name: "reformatted",
          kind: "function",
          startLine: 11,
          endLine: 13,
          headerEndLine: 11,
          children: [],
        },
      ],
    },
    newOutline: {
      blob: "new-blob-1",
      language: "typescript",
      symbols: [
        {
          id: "1:class:BlameGutter",
          name: "BlameGutter",
          kind: "class",
          startLine: 1,
          endLine: 9,
          headerEndLine: 1,
          children: [
            {
              id: "2:method:unchangedHelper",
              name: "unchangedHelper",
              kind: "method",
              startLine: 2,
              endLine: 3,
              headerEndLine: 2,
              children: [],
            },
            {
              id: "4:method:compute",
              name: "compute",
              kind: "method",
              startLine: 4,
              endLine: 7,
              headerEndLine: 4,
              children: [],
            },
          ],
        },
        {
          id: "11:function:reformatted",
          name: "reformatted",
          kind: "function",
          startLine: 11,
          endLine: 13,
          headerEndLine: 11,
          children: [],
        },
      ],
    },
    changed: [
      {
        path: [
          { side: "RIGHT", startLine: 1, endLine: 9, kind: "class", name: "BlameGutter" },
          { side: "RIGHT", startLine: 4, endLine: 7, kind: "method", name: "compute" },
        ],
        status: "modified",
        additions: 1,
        deletions: 1,
      },
      {
        path: [
          { side: "RIGHT", startLine: 11, endLine: 13, kind: "function", name: "reformatted" },
        ],
        status: "formattingOnly",
        additions: 1,
        deletions: 1,
      },
    ],
    formattingOnlyRuns: [{ oldStart: 12, oldEnd: 12, newStart: 12, newEnd: 12 }],
  };

  const fullFileLines = [
    "export class BlameGutter {",
    "  unchangedHelper() {",
    "    return 0;",
    "  }",
    "  compute() {", // Wait: 1-based lines 1..9! Let's align exact 1-based lines:
  ];
  void fullFileLines;
  const blobLinesByNum = [
    "export class BlameGutter {", // 1
    "  unchangedHelper() {", // 2
    "    return 0;", // 3
    "  compute() {", // 4
    "    const a = 1;", // 5
    "    return a + 1;", // 6
    "  }", // 7
    "  // footer", // 8
    "}", // 9
    "", // 10
    "export function reformatted() {", // 11
    "  return 42;", // 12
    "}", // 13
  ];

  const diffContextsRequested: Array<string | null> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname.endsWith("/symbols")) {
        return { status: 200, ok: true, json: async () => symbolsPayload };
      }
      if (parsed.pathname.endsWith("/lines")) {
        const from = Number(parsed.searchParams.get("from"));
        const to = Number(parsed.searchParams.get("to"));
        return {
          status: 200,
          ok: true,
          json: async () => ({
            rev: parsed.searchParams.get("rev") ?? commitRef.oid,
            path: parsed.searchParams.get("path") ?? "src/blame.ts",
            from,
            to,
            lines: blobLinesByNum.slice(from - 1, to),
          }),
        };
      }
      if (parsed.pathname.endsWith("/blame")) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            path: "src/blame.ts",
            rev: commitRef.oid,
            from: 1,
            to: 13,
            lines: [
              {
                line: 6,
                oid: "9".repeat(40),
                short: "9999999",
                author: "Bob",
                authorTime: "2026-08-01T00:00:00Z",
                summary: "touch compute",
              },
            ],
            ignoredRevs: 0,
            ignoredUnavailable: 0,
            ignoredInvalid: 0,
            ignoreList: null,
            history: "full",
          }),
        };
      }
      if (parsed.pathname.endsWith("/diff")) {
        diffContextsRequested.push(parsed.searchParams.get("context"));
        return { status: 200, ok: true, json: async () => expandableDiff };
      }
      return { status: 200, ok: true, json: async () => commitDetail };
    }),
  );

  const { container } = renderWithData(<CommitViewer commit={tab} />);

  // 1. Hunk symbol breadcrumbs & "formatting only" hunk note render; ZERO review checkboxes exist
  await waitFor(() => expect(screen.getByText("compute")).toBeTruthy());
  expect(screen.getByText("formatting only")).toBeTruthy();
  expect(container.querySelector("input.hunk-check")).toBeNull();
  expect(screen.queryByRole("checkbox", { name: /hunk reviewed/i })).toBeNull();

  // 2. ChangedSymbolsMenu trigger appears in the commit file bar (`2 changed`)
  const symbolsTrigger = await screen.findByTestId("changed-symbols-trigger");
  expect(symbolsTrigger.textContent).toContain("2 changed");

  // 3. Expanding the enclosing `BlameGutter` container splices lines 1..9 and folds unchanged `unchangedHelper`
  const classSegmentBtn = screen.getByRole("button", { name: "BlameGutter" });
  expect(classSegmentBtn.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(classSegmentBtn);

  await waitFor(() =>
    expect(container.querySelector('tr[data-right-key="RIGHT:1"]')?.textContent).toContain(
      "export class BlameGutter {",
    ),
  );
  expect(screen.getByRole("button", { name: "BlameGutter" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  // Unchanged sibling method `unchangedHelper` is folded with a fold pill!
  const foldRow = container.querySelector<HTMLElement>(
    'tr[data-fold-symbol-id="2:method:unchangedHelper"]',
  );
  expect(foldRow).not.toBeNull();

  // 4. Context bar buttons (`12` / `Full`) request updated context from `/commits/:oid/diff`
  fireEvent.click(screen.getByRole("button", { name: "12" }));
  await waitFor(() => expect(diffContextsRequested).toContain("12"));

  // 5. Blame toggle mounts `.blame-col` heatmap cells using repo blame
  fireEvent.click(screen.getByRole("button", { name: "Blame" }));
  await waitFor(() =>
    expect(container.querySelector("td.blame-col .blame-col-sha")?.textContent).toBe("9999999"),
  );
});

it("renders moved-code banners & MoveComparison (with #421 layoutMoveLines and no review checkboxes), gates generated files behind Load diff, and runs LineSteps without a PR", async () => {
  const navCommit = {
    ...commitRef,
    path: "src/blame.ts",
    tab: "commit-moves",
    nav: {
      walk: {
        id: "walk-repo-1",
        start: { rev: commitRef.oid, path: "src/blame.ts", line: 2, side: "RIGHT" as const },
        deep: false,
        scope: "head",
      },
      index: 0,
      label: "Previous touch",
    },
  };
  resetUi({ pr: null, activeCommit: navCommit, commitTabs: [navCommit], view: "unified" });

  const detailWithGenerated = {
    ...commitDetail,
    parent: "parent-sha",
    files: [
      commitDetail.files[0]!,
      {
        path: "src/generated.pb.ts",
        oldPath: "src/generated.pb.ts",
        status: "modified" as const,
        additions: 400,
        deletions: 100,
        reviewed: false,
        blob: "gen-blob",
        generated: true,
      },
    ],
  };

  const moveItem = {
    id: "move-1",
    kind: "modified" as const,
    source: { path: "src/viewer.ts", startLine: 10, endLine: 12 },
    target: { path: "src/blame.ts", startLine: 2, endLine: 4 },
  };

  const moveDiff: DiffResponse = {
    revs: { left: "parent-sha", right: commitRef.oid },
    whitespaceOnly: false,
    files: [
      {
        path: "src/blame.ts",
        oldPath: "src/blame.ts",
        displayPath: "src/blame.ts",
        oldBlob: "old-b",
        newBlob: "new-b",
        status: "modified",
        binary: false,
        additions: 3,
        deletions: 0,
        hunks: [
          {
            header: "",
            oldStart: 1,
            newStart: 1,
            lines: [
              { type: "context", text: "import { x } from './x';", oldNumber: 1, newNumber: 1 },
              { type: "add", text: "export function movedFn() {", oldNumber: null, newNumber: 2 },
              { type: "add", text: "  return x + 2;", oldNumber: null, newNumber: 3 },
              { type: "add", text: "}", oldNumber: null, newNumber: 4 },
            ],
          },
        ],
      },
    ],
  };

  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname.endsWith("/moves/compare")) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            base: "parent-sha",
            head: commitRef.oid,
            move: moveItem,
            sourceLines: ["export function movedFn() {", "  return x + 1;", "}"],
            targetLines: ["export function movedFn() {", "  return x + 2;", "}"],
          }),
        };
      }
      if (parsed.pathname.endsWith("/moves")) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            base: "parent-sha",
            head: commitRef.oid,
            moves: [moveItem],
            limited: false,
            complete: true,
            skippedFiles: 0,
            skippedPaths: [],
          }),
        };
      }
      if (parsed.pathname.endsWith("/line-history")) {
        const body = [
          JSON.stringify({
            kind: "walk",
            id: "walk-repo-1",
            history: "full",
            start: navCommit.nav.walk.start,
            deep: false,
          }),
          JSON.stringify({
            kind: "entry",
            entry: {
              index: 1,
              commit: {
                oid: "7".repeat(40),
                short: "7777777",
                author: "Carol",
                date: "2026-07-01T00:00:00Z",
                subject: "earlier repo step",
                inPr: false,
              },
              parent: "6".repeat(40),
              before: null,
              after: { path: "src/blame.ts", lines: [], focusLine: 2 },
              hunk: "",
              change: "modified",
              confidence: "exact",
            },
          }),
          JSON.stringify({ kind: "end", reason: "more", nextIndex: 2 }),
        ].join("\n");
        return new Response(`${body}\n`, { status: 200 });
      }
      if (parsed.pathname.endsWith("/diff")) {
        return { status: 200, ok: true, json: async () => moveDiff };
      }
      return { status: 200, ok: true, json: async () => detailWithGenerated };
    }),
  );

  renderWithData(<CommitViewer commit={navCommit} />);

  // 1. LineSteps works via repo `/line-history` even with `pr === null`!
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: /Earlier change to this line/ }).hasAttribute("disabled"),
    ).toBe(false),
  );

  // 2. Moved-code banner renders on `src/blame.ts` and opens `MoveComparison` without review checkboxes
  const compareBtn = await screen.findByRole("button", { name: /Compare/i });
  fireEvent.click(compareBtn);

  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(dialog.textContent).toContain("return x + 1;"));
  expect(dialog.textContent).toContain("return x + 2;");
  expect(screen.queryByText(/Mark both sides reviewed/i)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));

  // 3. Selecting a generated file in the commit sidebar gates it behind `LargeDiffGate` ("Load diff")
  fireEvent.click(screen.getByText("src/generated.pb.ts"));
  expect(await screen.findByRole("button", { name: "Load diff" })).toBeTruthy();
});

it("uses canonical .jumpbar/.jb-actions/.jb-context-seg classes, keeps tr.hunk-head mounted when chunk 0 recycles, and converges incomplete Phase A moves to complete Phase B", async () => {
  const { handleMoveIndexUpdated } = await import("../lib/events.ts");
  const tab = { ...commitRef, path: "src/blame.ts", tab: "commit-regressions" };
  resetUi({ pr: null, activeCommit: tab, commitTabs: [tab], view: "unified" });

  // Build a 120-line hunk (3 RowChunks of 50, 50, 20 rows) so scrolling past chunk 0 recycles chunk 0.
  const longHunkLines = Array.from({ length: 120 }, (_, idx) => ({
    type: idx === 2 ? ("add" as const) : ("context" as const),
    text: `export const line_${idx + 1} = ${idx + 1};`,
    oldNumber: idx === 2 ? null : idx < 2 ? idx + 1 : idx,
    newNumber: idx + 1,
  }));
  const longDiff: DiffResponse = {
    revs: { left: "parent-sha", right: commitRef.oid },
    whitespaceOnly: false,
    files: [
      {
        path: "src/blame.ts",
        oldPath: "src/blame.ts",
        displayPath: "src/blame.ts",
        oldBlob: "old-long",
        newBlob: "new-long",
        status: "modified",
        binary: false,
        additions: 1,
        deletions: 0,
        hunks: [{ header: "function bigScope()", oldStart: 1, newStart: 1, lines: longHunkLines }],
      },
    ],
  };

  let movesFetchCount = 0;
  // The view asks again by itself while the analysis runs: it ends once the test saw it running.
  const analysed = Promise.withResolvers<void>();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname.endsWith("/moves")) {
        movesFetchCount += 1;
        const complete = movesFetchCount >= 2;
        if (complete) await analysed.promise;
        return {
          status: 200,
          ok: true,
          json: async () => ({
            base: "parent-sha",
            head: commitRef.oid,
            moves: complete
              ? [
                  {
                    id: "m-phase-b",
                    kind: "exact",
                    source: { path: "src/other.ts", startLine: 10, endLine: 12 },
                    target: { path: "src/blame.ts", startLine: 3, endLine: 3 },
                  },
                ]
              : [],
            limited: false,
            complete,
            skippedFiles: 0,
            skippedPaths: [],
          }),
        };
      }
      if (parsed.pathname.endsWith("/diff")) {
        return { status: 200, ok: true, json: async () => longDiff };
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({ ...commitDetail, parent: "parent-sha" }),
      };
    }),
  );

  // Mock IntersectionObserver so we can drive chunk 0 out of the viewport (simulating scrolling deep into an expanded scope)
  const ioCallbacks = new Map<Element, IntersectionObserverCallback>();
  const OriginalIO = globalThis.IntersectionObserver;
  class FakeIO {
    private cb: IntersectionObserverCallback;
    constructor(cb: IntersectionObserverCallback) {
      this.cb = cb;
    }
    observe(el: Element): void {
      ioCallbacks.set(el, this.cb);
    }
    unobserve(el: Element): void {
      ioCallbacks.delete(el);
    }
    disconnect(): void {}
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  globalThis.IntersectionObserver = FakeIO as unknown as typeof IntersectionObserver;

  try {
    const { container } = renderWithData(<CommitViewer commit={tab} />, { client: queryClient });

    // 1. File bar & its semantic controls (Bug #1)
    const fileBar = await waitFor(() => {
      const el = container.querySelector<HTMLElement>("[data-commit-file-bar]");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(fileBar.querySelector("[data-commit-file-actions]")).toBeTruthy();
    expect(fileBar.querySelector('[role="group"][aria-label="Diff context"]')).toBeTruthy();

    // 2. Scroll the viewport down to line 105 (chunk 2) so chunk 0 no longer holds the reader anchor
    await waitFor(() =>
      expect(container.querySelector("tr.hunk-head")?.textContent).toContain("function bigScope()"),
    );
    const scroller = container.querySelector<HTMLElement>("[data-diff-root]")!;
    const chunks = container.querySelectorAll<HTMLElement>("tbody[data-right-range]");
    const chunk0 = chunks[0]!;
    const chunk2 = chunks[2]!;
    act(() => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const entry = {
        target: chunk2,
        isIntersecting: true,
        boundingClientRect: new DOMRect(0, 0, 800, 400),
      } as unknown as IntersectionObserverEntry;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      ioCallbacks.get(chunk2)?.([entry], {} as IntersectionObserver);
    });
    await waitFor(() => expect(chunk2.classList.contains("row-chunk-placeholder")).toBe(false));

    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 400));
    scroller.scrollTop = 2100;
    for (const tr of container.querySelectorAll<HTMLElement>("tr[data-right-key]")) {
      const lineNum = Number(tr.getAttribute("data-right-key")!.slice("RIGHT:".length));
      vi.spyOn(tr, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, lineNum * 20 - 2100, 800, 20),
      );
    }
    fireEvent.wheel(scroller);
    fireEvent.scroll(scroller);
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });

    // 3. Phase A starts incomplete ("Move analysis is still running…"), then SSE `move-index-updated` (number: 0)
    //    transitions it to `complete: true` and clears the spinner (Bug #3)
    await screen.findByText(/Move analysis is still running/i);
    analysed.resolve();
    act(() => {
      handleMoveIndexUpdated(
        JSON.stringify({
          locator: null,
          repoPath: tab.repoPath,
          scope: `commit:${tab.oid}`,
          base: "parent-sha",
          head: tab.oid,
        }),
      );
    });
    await waitFor(() => expect(screen.queryByText(/Move analysis is still running/i)).toBeNull());
    expect(movesFetchCount).toBeGreaterThanOrEqual(2);

    // 4. Sticky hunk header (`tr.hunk-head`) stays mounted even after chunk 0 recycles to a placeholder (Bug #2)
    act(() => {
      const cb = ioCallbacks.get(chunk0);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const entry = {
        target: chunk0,
        isIntersecting: false,
        boundingClientRect: new DOMRect(0, -3500, 800, 1000),
      } as unknown as IntersectionObserverEntry;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      cb?.([entry], {} as IntersectionObserver);
    });

    await waitFor(() => expect(chunk0.classList.contains("row-chunk-placeholder")).toBe(true));
    const stickyHead = container.querySelector("tr.hunk-head");
    expect(stickyHead).toBeTruthy();
    expect(stickyHead?.textContent).toContain("function bigScope()");
  } finally {
    globalThis.IntersectionObserver = OriginalIO;
    queryClient.clear();
  }
});

describe("CommitViewer historical exploration cohesiveness", () => {
  it("offers 'File before' (including on removed files), switches merge parents, preserves desiredPath across untouched commits, and supports blame gutter quick actions", async () => {
    const mergeOid = "m".repeat(40);
    const p1 = "1".repeat(40);
    const p2 = "2".repeat(40);
    const tab = { repoPath: "octo/purr", oid: mergeOid, path: "src/gone.ts", tab: "tab-m" };
    resetUi({ pr: fixtureRef, activeCommit: tab, commitTabs: [tab], view: "unified" });

    const mergeDetail: CommitDetailPayload = {
      ...commitDetail,
      oid: mergeOid,
      short: "mmmmmmm",
      parents: [p1, p2],
      parent: p1,
      files: [
        {
          path: "src/gone.ts",
          oldPath: "src/legacy-gone.ts",
          status: "removed",
          blob: "0".repeat(40),
          additions: 0,
          deletions: 2,
          generated: false,
          reviewed: false,
        },
        {
          path: "src/kept.ts",
          oldPath: "src/kept.ts",
          status: "modified",
          blob: "k".repeat(40),
          additions: 1,
          deletions: 0,
          generated: false,
          reviewed: false,
        },
      ],
    };

    const parent1Detail: CommitDetailPayload = {
      ...commitDetail,
      oid: p1,
      short: "1111111",
      parents: ["0".repeat(40)],
      parent: "0".repeat(40),
      files: [
        {
          path: "README.md",
          oldPath: "README.md",
          status: "modified",
          blob: "r".repeat(40),
          additions: 1,
          deletions: 0,
          generated: false,
          reviewed: false,
        },
      ],
    };

    const rootDetail: CommitDetailPayload = {
      ...commitDetail,
      oid: "0".repeat(40),
      short: "0000000",
      parents: [],
      parent: null,
      files: [
        {
          path: "src/kept.ts",
          oldPath: "src/kept.ts",
          status: "added",
          blob: "k".repeat(40),
          additions: 1,
          deletions: 0,
          generated: false,
          reviewed: false,
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/blame")) {
          return new Response(
            JSON.stringify({
              path: "src/kept.ts",
              rev: mergeOid,
              from: 1,
              to: 2,
              ignoredRevs: 0,
              ignoredUnavailable: 0,
              ignoredInvalid: 0,
              ignoreList: null,
              history: "full",
              lines: [
                {
                  line: 1,
                  originalLine: 7,
                  oid: "9".repeat(40),
                  short: "9999999",
                  author: "Nina",
                  authorTime: "2026-06-01T00:00:00Z",
                  summary: "original kept line",
                  pathAtCommit: "src/old-kept.ts",
                  previous: { oid: "8".repeat(40), path: "src/old-kept.ts" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/line-before")) {
          return new Response(
            JSON.stringify({
              kind: "exact",
              parent: "8".repeat(40),
              path: "src/very-old-kept.ts",
              line: 3,
              confidence: "exact",
              shape: "line",
            }),
            { status: 200 },
          );
        }
        if (url.includes("/blob?")) {
          const parsed = new URL(url, "http://localhost");
          return new Response(
            JSON.stringify({
              owner: "octo",
              repo: "purr",
              rev: parsed.searchParams.get("rev") ?? p1,
              oid: parsed.searchParams.get("rev") ?? p1,
              path: parsed.searchParams.get("path") ?? "src/legacy-gone.ts",
              content: "deleted content\n",
              lines: ["deleted content"],
              totalLines: 1,
              binary: false,
              size: 16,
            }),
            { status: 200 },
          );
        }
        if (url.includes("/diff")) {
          return new Response(
            JSON.stringify({
              revs: { left: p1, right: mergeOid },
              whitespaceOnly: false,
              files: [
                {
                  oldPath: "src/kept.ts",
                  path: "src/kept.ts",
                  displayPath: "src/kept.ts",
                  oldBlob: "a",
                  newBlob: "b",
                  status: "modified",
                  binary: false,
                  additions: 1,
                  deletions: 0,
                  hunks: [
                    {
                      header: "@@ -1,1 +1,1 @@",
                      oldStart: 1,
                      newStart: 1,
                      lines: [
                        { type: "add", oldNumber: null, newNumber: 1, text: "export const k = 1;" },
                      ],
                    },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes(`oid=${p1}`) || url.includes(`/commits/${p1}`)) {
          return new Response(JSON.stringify(parent1Detail), { status: 200 });
        }
        if (url.includes(`oid=${"0".repeat(40)}`) || url.includes(`/commits/${"0".repeat(40)}`)) {
          return new Response(JSON.stringify(rootDetail), { status: 200 });
        }
        const parsed = new URL(url, "http://localhost");
        const reqParent = parsed.searchParams.get("parent") ?? p1;
        return new Response(JSON.stringify({ ...mergeDetail, parent: reqParent }), { status: 200 });
      }),
    );

    const { rerender, container } = renderWithData(
      <CommitViewer commit={useUi.getState().activeCommit!} />,
      { session },
    );
    await screen.findByText("Compared with parent 1111111");

    // 1. Removed file hides "File after" and offers "File before" (isolated from PR panels!)
    expect(screen.queryByRole("button", { name: "File after" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "File before" }));
    expect(useUi.getState().activeCommit?.blob).toMatchObject({
      path: "src/legacy-gone.ts",
      rev: p1,
    });
    expect(useUi.getState().panels.panels.some((p) => p.kind === "blob")).toBe(false);

    // 1b. In-pane Find (⌘F) inside CommitViewer's BlobPane stays open (not disposed by watchPanels)
    const blobPanelId = useUi.getState().activeCommit!.blob!.id;
    act(() => findController(blobPanelId).open("deleted"));
    expect(useUi.getState().find[blobPanelId]?.open).toBe(true);
    act(() => findController(blobPanelId).close());

    // 2. Merge parent switcher switches activeCommit.parent
    const parentGroup = screen.getByRole("group", { name: "Compare parent" });
    fireEvent.click(within(parentGroup).getByRole("button", { name: "2222222" }));
    expect(useUi.getState().activeCommit?.parent).toBe(p2);

    // 3. Blame gutter hover quick actions ("View file at this commit" & "View file before this change") + SHA click
    act(() =>
      useUi.setState({ activeCommit: { ...tab, path: "src/kept.ts" }, blameGutterOpen: true }),
    );
    rerender(<CommitViewer commit={useUi.getState().activeCommit!} />);
    await waitFor(() =>
      expect(container.querySelector("td.blame-col button.blame-col-sha")?.textContent).toBe(
        "9999999",
      ),
    );
    const blameCell = container.querySelector<HTMLElement>("td.blame-col:not(.empty)")!;
    fireEvent.mouseEnter(blameCell);
    const fileBeforeBtn = await screen.findByRole("button", {
      name: "View file before this change",
    });
    fireEvent.click(fileBeforeBtn);
    await waitFor(() =>
      expect(useUi.getState().activeCommit?.blob).toMatchObject({
        path: "src/very-old-kept.ts",
        rev: "8".repeat(40),
        line: 3,
      }),
    );

    // 4. Stepping Previous commit across an untouched commit keeps desiredPath and re-selects it
    fireEvent.click(screen.getByRole("button", { name: /Previous commit/ }));
    rerender(<CommitViewer commit={useUi.getState().activeCommit!} />);
    await screen.findByText(/was not modified in 1111111/);
    expect(useUi.getState().activeCommit?.desiredPath).toBe("src/kept.ts");

    fireEvent.click(screen.getByRole("button", { name: /Previous commit/ }));
    rerender(<CommitViewer commit={useUi.getState().activeCommit!} />);
    await waitFor(() =>
      expect(screen.getByText("src/kept.ts").closest("li")?.getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
  });

  it("jumps in-place (fullContext) when opening a definition with prStatus 'none' inside a file modified by activeCommit", async () => {
    const oid = "d".repeat(40);
    const tab = { repoPath: "octo/purr", oid, path: "src/a.ts", tab: "tab-d" };
    resetUi({ pr: null, activeCommit: tab, commitTabs: [tab] });
    const { repoCommitDetailQuery } = await import("../queries/commits.ts");
    const { GLOBAL_READ_SCOPE } = await import("../lib/prRef.ts");
    queryClient.setQueryData(repoCommitDetailQuery(GLOBAL_READ_SCOPE, "octo/purr", oid).queryKey, {
      ...commitDetail,
      oid,
      files: [
        { ...commitDetail.files[0]!, path: "src/a.ts", oldPath: "src/a.ts" },
        { ...commitDetail.files[0]!, path: "src/modified.ts", oldPath: "src/modified.ts" },
      ],
    });
    const { jumpToDefinition } = await import("../actions.ts");
    jumpToDefinition(
      {
        name: "existingHelper",
        kind: "function",
        path: "src/modified.ts",
        line: 42,
        prStatus: "none",
      },
      { rev: oid, surface: "commit" },
    );
    expect(useUi.getState().activeCommit?.blob).toBeUndefined();
    expect(useUi.getState().activeCommit).toMatchObject({
      oid,
      path: "src/modified.ts",
      focus: { path: "src/modified.ts", line: 42, side: "RIGHT", fullContext: true },
    });
  });

  it("tracks desiredPath across chained renames in both directions and clears it before an 'added' commit", async () => {
    const c1 = "1".repeat(40);
    const c2 = "2".repeat(40);
    const c3 = "3".repeat(40);
    const c0 = "0".repeat(40);
    const tab = { repoPath: "octo/purr", oid: c3, path: "src/c.ts", tab: "tab-r" };
    resetUi({ pr: null, activeCommit: tab, commitTabs: [tab] });

    const details: Record<string, CommitDetailPayload> = {
      [c3]: {
        ...commitDetail,
        oid: c3,
        short: "3333333",
        parents: [c2],
        parent: c2,
        files: [
          {
            path: "src/c.ts",
            oldPath: "src/b.ts",
            status: "renamed",
            blob: "b3",
            additions: 1,
            deletions: 0,
            generated: false,
            reviewed: false,
          },
        ],
      },
      [c2]: {
        ...commitDetail,
        oid: c2,
        short: "2222222",
        parents: [c1],
        parent: c1,
        files: [
          {
            path: "src/b.ts",
            oldPath: "src/a.ts",
            status: "renamed",
            blob: "b2",
            additions: 1,
            deletions: 0,
            generated: false,
            reviewed: false,
          },
        ],
      },
      [c1]: {
        ...commitDetail,
        oid: c1,
        short: "1111111",
        parents: [c0],
        parent: c0,
        files: [
          {
            path: "src/a.ts",
            oldPath: "src/a.ts",
            status: "added",
            blob: "b1",
            additions: 5,
            deletions: 0,
            generated: false,
            reviewed: false,
          },
        ],
      },
      [c0]: {
        ...commitDetail,
        oid: c0,
        short: "0000000",
        parents: [],
        parent: null,
        files: [
          {
            path: "README.md",
            oldPath: "README.md",
            status: "added",
            blob: "b0",
            additions: 1,
            deletions: 0,
            generated: false,
            reviewed: false,
          },
        ],
      },
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/next")) {
          if (url.includes(c1)) return new Response(JSON.stringify({ next: c2 }), { status: 200 });
          if (url.includes(c2)) return new Response(JSON.stringify({ next: c3 }), { status: 200 });
          return new Response(JSON.stringify({ next: null }), { status: 200 });
        }
        if (url.includes("/diff")) {
          return new Response(JSON.stringify(commitDiff), { status: 200 });
        }
        for (const [sha, d] of Object.entries(details)) {
          if (url.includes(sha)) return new Response(JSON.stringify(d), { status: 200 });
        }
        return new Response(JSON.stringify(details[c3]), { status: 200 });
      }),
    );

    const { rerender } = renderWithData(<CommitViewer commit={useUi.getState().activeCommit!} />);
    await waitFor(() =>
      expect(screen.getByText("src/c.ts").closest("li")?.getAttribute("aria-pressed")).toBe("true"),
    );

    // c3 (c.ts <- b.ts) -> Previous -> c2 (b.ts <- a.ts)
    fireEvent.click(screen.getByRole("button", { name: /Previous commit/ }));
    rerender(<CommitViewer commit={useUi.getState().activeCommit!} />);
    await waitFor(() =>
      expect(screen.getByText("src/b.ts").closest("li")?.getAttribute("aria-pressed")).toBe("true"),
    );
    expect(useUi.getState().activeCommit?.desiredPath).toBe("src/b.ts");

    // c2 -> Previous -> c1 (a.ts added)
    fireEvent.click(screen.getByRole("button", { name: /Previous commit/ }));
    rerender(<CommitViewer commit={useUi.getState().activeCommit!} />);
    await waitFor(() =>
      expect(screen.getByText("src/a.ts").closest("li")?.getAttribute("aria-pressed")).toBe("true"),
    );
    expect(useUi.getState().activeCommit?.desiredPath).toBe("src/a.ts");

    // Forward: c1 (a.ts) -> Next -> c2 (resolves oldPath a.ts -> updates desiredPath to b.ts!) -> Next -> c3 (c.ts!)
    fireEvent.click(screen.getByRole("button", { name: /Next commit/ }));
    await waitFor(() => expect(useUi.getState().activeCommit?.oid).toBe(c2));
    rerender(<CommitViewer commit={useUi.getState().activeCommit!} />);
    await waitFor(() => expect(useUi.getState().activeCommit?.desiredPath).toBe("src/b.ts"));

    fireEvent.click(screen.getByRole("button", { name: /Next commit/ }));
    await waitFor(() => expect(useUi.getState().activeCommit?.oid).toBe(c3));
    rerender(<CommitViewer commit={useUi.getState().activeCommit!} />);
    await waitFor(() => expect(useUi.getState().activeCommit?.desiredPath).toBe("src/c.ts"));

    // Now step back to c1 (status: "added") and step Previous to c0: desiredPath clears (no false "was not modified" banner!)
    act(() =>
      useUi.setState({
        activeCommit: {
          repoPath: "octo/purr",
          oid: c1,
          path: "src/a.ts",
          desiredPath: "src/a.ts",
          tab: "tab-r",
        },
      }),
    );
    rerender(<CommitViewer commit={useUi.getState().activeCommit!} />);
    await waitFor(() =>
      expect(screen.getByText("src/a.ts").closest("li")?.getAttribute("aria-pressed")).toBe("true"),
    );
    fireEvent.click(screen.getByRole("button", { name: /Previous commit/ }));
    rerender(<CommitViewer commit={useUi.getState().activeCommit!} />);
    await waitFor(() =>
      expect(screen.getByText("README.md").closest("li")?.getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    expect(useUi.getState().activeCommit?.desiredPath).toBeUndefined();
    expect(screen.queryByText(/was not modified/)).toBeNull();
  });
});
