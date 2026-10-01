import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { CommitDetailPayload, DiffResponse } from "@purr/api-types";

import { makeSession, renderWithData, resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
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
      screen.getByText((_content, node) => node?.textContent === "+ const newBlame = true;"),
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
    const snapshotBtn = screen.getByRole("button", { name: "View file at commit" });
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
      activeCommit: { ...commitRef, path: "src/blame.ts" },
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
        screen.getByText((_content, node) => node?.textContent === "+ export const Viewer = true;"),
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
