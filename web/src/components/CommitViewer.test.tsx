import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { CommitDetailPayload, DiffResponse } from "@purr/api-types";

import { makeSession, renderWithData, resetUi } from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { findController } from "../lib/findController.ts";
import { COMMIT_MAIN_PANEL_ID } from "../lib/findSources.ts";
import { CommitViewer } from "./CommitViewer.tsx";

const session = makeSession({
  repo: "octo/purr",
  base: "base-sha",
  head: "head-sha",
});

const commitRef = {
  owner: "octo",
  repo: "purr",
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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });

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
          node?.tagName === "TD" && node.textContent === "+ const newBlame = true;",
      ),
    ).toBeTruthy();
  });

  it("offers 'View file snapshot' which opens a pinned blob split panel", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });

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
      pr: { owner: "octo", repo: "purr", number: 1 },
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

    expect(blameItem.className).toMatch(/selected/);
    expect(viewerItem.className).not.toMatch(/selected/);

    // Switch to second file
    fireEvent.click(viewerItem);

    await waitFor(() => {
      expect(viewerItem.className).toMatch(/selected/);
      expect(blameItem.className).not.toMatch(/selected/);
    });

    await waitFor(() =>
      expect(
        screen.getByText(
          (_content, node) =>
            node?.tagName === "TD" && node.textContent === "+ export const Viewer = true;",
        ),
      ).toBeTruthy(),
    );

    // Switch back with keyboard
    fireEvent.keyDown(blameItem, { key: "Enter" });

    await waitFor(() => {
      expect(blameItem.className).toMatch(/selected/);
      expect(viewerItem.className).not.toMatch(/selected/);
    });
  });

  it("falls back to the first available file if the requested path is not in the commit", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });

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
      expect(blameItem.className).toMatch(/selected/);
    });
  });

  it("updates selected path when commit prop changes", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });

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
    expect(blameItem.className).toMatch(/selected/);

    rerender(<CommitViewer commit={{ ...commitRef, path: "src/viewer.ts" }} />);

    await waitFor(() => {
      expect(viewerItem.className).toMatch(/selected/);
      expect(blameItem.className).not.toMatch(/selected/);
    });
  });

  it("isolates split view selection side via data-selecting-side", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 }, view: "split" });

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
          url.includes("/commit/next")
            ? { next }
            : url.includes("/diff")
              ? commitDiff
              : { ...commitDetail, parent: "p".repeat(40) },
      };
    });

  it("are there without a line history, and change what the tab shows", async () => {
    const tab = { ...commitRef, path: "src/blame.ts", tab: "tab-1" };
    resetUi({
      pr: { owner: "octo", repo: "purr", number: 1 },
      activeCommit: tab,
      commitTabs: [tab],
    });
    const requests: string[] = [];
    vi.stubGlobal("fetch", routedNext(requests, "n".repeat(40)));
    renderWithData(<CommitViewer commit={tab} />, { session });
    const previous = await screen.findByRole("button", { name: /Previous commit/ });
    expect(
      requests.some((url) => url.includes("/commit/next")),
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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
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
    const focused = container.querySelector('[data-new-line="41"]');
    await waitFor(() => expect(focused?.className).toMatch(/flash/));
    expect(scrolled.mock.contexts).toContain(focused);
  });

  it("offers Show whitespace when hiding it hides the focused line's change", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 }, hideWhitespace: true });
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
      pr: { owner: "octo", repo: "purr", number: 1 },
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
    const earlier = await screen.findByRole("button", { name: /Earlier change to this line/ });
    await waitFor(() => expect(earlier.hasAttribute("disabled")).toBe(false));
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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    vi.stubGlobal("fetch", routed([], []));
    renderWithData(<CommitViewer commit={{ ...commitRef, parent: "p".repeat(40) }} />, { session });
    await waitFor(() => expect(screen.getByText("feat: add super blame feature")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Earlier change/ })).toBeNull();
  });
  it("offers Show whitespace when hiding it hides the whole commit's change", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 }, hideWhitespace: true });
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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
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
      expect(scrolled.mock.contexts).toContain(container.querySelector('[data-new-line="41"]')),
    );
  });

  it("a newly focused line selects its file again, whatever was picked meanwhile", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    vi.stubGlobal(
      "fetch",
      routed([], [walkRecord, { kind: "end", reason: "first-seen", nextIndex: 3 }]),
    );
    const first = { ...navRef, focus: { path: "src/blame.ts", line: 41 } };
    const { rerender } = renderWithData(<CommitViewer commit={first} />, { session });
    const other = (await screen.findByText("src/viewer.ts")).closest("li")!;
    fireEvent.click(other);
    await waitFor(() => expect(other.className).toMatch(/selected/));
    rerender(<CommitViewer commit={{ ...first, focus: { path: "src/blame.ts", line: 1 } }} />);
    await waitFor(() =>
      expect(screen.getByText("src/blame.ts").closest("li")!.className).toMatch(/selected/),
    );
  });

  it("a paused read-ahead says so and retries", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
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
      pr: { owner: "octo", repo: "purr", number: 1 },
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
  owner: "octo",
  repo: "purr",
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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 }, commitTabs: [], activeCommit: null });
    const tab = tabOf("a".repeat(40), "p".repeat(40));
    openCommitSession(tab.owner, tab.repo, tab.oid, undefined, {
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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 }, commitTabs: [], activeCommit: null });
    const oid = "a".repeat(40);
    openCommitSession("octo", "purr", oid, undefined, { parent: "p".repeat(40) });
    openCommitSession("octo", "purr", oid, undefined, { parent: "q".repeat(40) });
    const [first, second] = useUi.getState().commitTabs;
    closeCommitSession(first!);
    expect(useUi.getState().commitTabs).toEqual([second]);
  });

  it("stepping into a commit another tab shows changes only the active tab", async () => {
    const { openCommitSession, stepToEarlierCommit, stepToLaterCommit } =
      await import("../actions.ts");
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 }, commitTabs: [], activeCommit: null });
    const a = tabOf("a".repeat(40), "p".repeat(40));
    const b = tabOf("b".repeat(40), "q".repeat(40));
    openCommitSession(b.owner, b.repo, b.oid, undefined, { parent: b.parent, nav: b.nav });
    openCommitSession(a.owner, a.repo, a.oid, undefined, { parent: a.parent, nav: a.nav });
    const before = useUi.getState().commitTabs[0];
    stepToEarlierCommit({ owner: b.owner, repo: b.repo, oid: b.oid, parent: b.parent, nav: b.nav });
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
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 }, view: "unified" });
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

    // 1. Unified view before highlight arrives: escaped text, no syntax spans
    const unifiedRows = container.querySelectorAll("tbody tr");
    expect(unifiedRows).toHaveLength(4); // 1 hunk header + 3 lines
    expect(unifiedRows[1]!.querySelectorAll("td")[2]!.querySelector(".code-body")!.innerHTML).toBe(
      "const shared = 1 &lt; 2;",
    );
    expect(unifiedRows[2]!.querySelectorAll("td")[2]!.querySelector(".code-body")!.innerHTML).toBe(
      "const oldVal = true;",
    );
    expect(unifiedRows[3]!.querySelectorAll("td")[2]!.querySelector(".code-body")!.innerHTML).toBe(
      "const newVal = false;",
    );
    expect(container.querySelector('[class*="hl-"]')).toBeNull();

    // PR-scoped highlight route was requested for both parent and commit
    expect(
      requestedUrls.some((u) =>
        u.startsWith("/api/pr/octo/purr/1/highlight?rev=parent-commit-sha&path=src%2Fblame.ts"),
      ),
    ).toBe(true);
    expect(
      requestedUrls.some((u) =>
        u.startsWith(`/api/pr/octo/purr/1/highlight?rev=${commitRef.oid}&path=src%2Fblame.ts`),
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
        unifiedRows[2]!.querySelectorAll("td")[2]!.querySelector(".hl-attr")?.textContent,
      ).toBe("true"),
    );
    expect(unifiedRows[3]!.querySelectorAll("td")[2]!.querySelector(".hl-attr")?.textContent).toBe(
      "false",
    );

    // 3. Switch to split view: left and right cells take their side's server HTML
    act(() => {
      useUi.setState({ view: "split" });
    });

    const splitRows = container.querySelectorAll("tbody tr");
    expect(splitRows).toHaveLength(3); // 1 hunk header + 1 context pair + 1 del/add pair
    const leftCode = splitRows[2]!.querySelector<HTMLElement>('td[data-side="LEFT"]:nth-child(2)')!;
    const rightCode = splitRows[2]!.querySelector<HTMLElement>(
      'td[data-side="RIGHT"]:nth-child(4)',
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
        u.startsWith("/api/repos/octo/purr/highlight?rev=parent-commit-sha&path=src%2Fblame.ts"),
      ),
    ).toBe(true);
    expect(
      requestedUrls.some((u) =>
        u.startsWith(`/api/repos/octo/purr/highlight?rev=${commitRef.oid}&path=src%2Fblame.ts`),
      ),
    ).toBe(true);
    expect(requestedUrls.some((u) => u.includes("/api/pr/"))).toBe(false);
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
    const scroller = container.querySelector<HTMLElement>("[data-find-root]")!;
    scroller.scrollTo = vi.fn();
    const controller = findController(COMMIT_MAIN_PANEL_ID);
    act(() => controller.open("const"));
    await waitFor(() => expect(controller.getSnapshot().index.matches).toHaveLength(2));
    expect(controller.getSnapshot().index.matches.map((m) => m.side)).toEqual(["LEFT", "RIGHT"]);
    expect(container.querySelectorAll("mark.find-match")).toHaveLength(2);
    expect(container.querySelectorAll("mark.find-current")).toHaveLength(1);
    fireEvent.click(screen.getByText("Search whole file…"));
    expect(useUi.getState().searchPanelOpen).toBe(true);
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
  container.querySelector<HTMLElement>("[data-find-root]")!.scrollTo = vi.fn();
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
          kind: "commit",
          pane: COMMIT_MAIN_PANEL_ID,
          oid: commitRef.oid,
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
    'td[data-code-cell][data-side="RIGHT"][data-line="2"]',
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
  const scroller = container.querySelector<HTMLElement>("[data-find-root]")!;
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

  const tableWrap = container.querySelector<HTMLElement>("[data-commit-table-wrap]")!;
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
