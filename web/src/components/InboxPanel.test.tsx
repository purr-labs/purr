import { projectReview } from "../queries/reviewMutations.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { DiffFile, DiffLine, DiffResponse } from "@purr/api-types";

import {
  emptyChurn,
  fixtureRef,
  makeComment,
  makeFile,
  makeFileThread,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { renderWithData } from "../test/fixtures.tsx";
import { reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { lineDraftKey, replyDraftKey, setInboxCursor, useUi } from "../store.ts";
import { InboxPanel } from "./InboxPanel.tsx";

const acting = vi.hoisted(() => ({
  login: null as string | null,
  /** When set, the login each PR's tab acts as, by PR number: what a caption must ask by its PR. */
  byPr: null as Record<number, string> | null,
}));
vi.mock("../queries/auth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queries/auth.ts")>()),
  useActingLogin: (pr?: { number: number } | null) =>
    acting.byPr === null ? acting.login : pr ? (acting.byPr[pr.number] ?? null) : null,
}));

const threads = () => [
  makeThread({
    id: "T_a",
    path: "a.ts",
    line: 1,
    originalLine: 1,
    comments: [makeComment({ id: "C_a", author: "alice", body: "rename this" })],
  }),
  makeThread({
    id: "T_b",
    path: "b.ts",
    line: 2,
    originalLine: 2,
    comments: [makeComment({ id: "C_b", author: "bob", body: "why not a map?" })],
  }),
  makeThread({
    id: "T_r",
    path: "b.ts",
    line: 9,
    originalLine: 9,
    isResolved: true,
    comments: [makeComment({ id: "C_r", author: "rae", body: "already fixed" })],
  }),
];

const openInbox = (
  overrides: Parameters<typeof resetUi>[0] = {},
  reviewThreads = threads(),
  sessionOverride?: ReturnType<typeof makeSession>,
): ReturnType<typeof renderWithData> => {
  resetUi({ inboxOpen: true, ...overrides });
  const review = makeReview({ threads: reviewThreads });
  const session =
    sessionOverride ??
    queryClient.getQueryData<ReturnType<typeof makeSession>>(sessionKey(fixtureRef)) ??
    makeSession();
  // The actions read/write the app-wide client; the components render from
  // the test provider's — seed both so wiring tests see one truth.
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  return renderWithData(<InboxPanel />, { review, session });
};

const panelOf = (result: ReturnType<typeof renderWithData>): HTMLElement => {
  const panel = result.container.querySelector<HTMLElement>("[data-inbox-panel]");
  if (!panel) throw new Error("inbox panel not rendered");
  return panel;
};

afterEach(() => vi.unstubAllGlobals());

/** Routes the expanded thread's excerpt /diff fetch apart from the mutations. */
const routedFetch = (url: string): Promise<{ ok: boolean; json: () => Promise<unknown> }> =>
  Promise.resolve({
    ok: true,
    json: () =>
      Promise.resolve(
        url.includes("/diff")
          ? ({
              files: [],
              revs: { left: "base-sha", right: "head-sha" },
              whitespaceOnly: false,
            } satisfies DiffResponse)
          : makeReview({ threads: threads() }),
      ),
  });

describe("InboxPanel list and progress", () => {
  it("renders nothing while closed", () => {
    resetUi({ inboxOpen: false });
    const { container } = renderWithData(<InboxPanel />, { review: makeReview() });
    expect(container.querySelector("[data-inbox-panel]")).toBeNull();
  });

  it("shows filter-independent progress and the unresolved queue grouped by file", () => {
    const result = openInbox();
    expect(screen.getByText("1 of 3 resolved · 2 to go")).toBeTruthy();
    // Default filter: unresolved only — the resolved thread is hidden.
    expect(screen.getByText(/rename this/)).toBeTruthy();
    expect(screen.getByText(/why not a map\?/)).toBeTruthy();
    expect(screen.queryByText(/already fixed/)).toBeNull();
    // Grouped by file, in path order.
    const files = [...result.container.querySelectorAll("[data-inbox-file]")].map(
      (node) => node.textContent,
    );
    expect(files).toEqual(["a.ts", "b.ts"]);
  });

  it("a queue row carries its first comment's severity, never a reply's", () => {
    const result = openInbox({}, [
      makeThread({
        id: "T_s",
        path: "a.ts",
        line: 1,
        originalLine: 1,
        comments: [
          makeComment({ id: "C_s", author: "copilot", body: "leaks a handle", severity: "low" }),
          makeComment({ id: "C_s2", author: "alice", body: "closing it now" }),
        ],
      }),
      makeThread({
        id: "T_reply",
        path: "a.ts",
        line: 3,
        originalLine: 3,
        comments: [
          makeComment({ id: "C_q", author: "alice", body: "is this safe?" }),
          makeComment({ id: "C_q2", author: "copilot", body: "no", severity: "high" }),
        ],
      }),
      ...threads(),
    ]);
    const heads = [...panelOf(result).querySelectorAll("[data-inbox-item-head]")];
    const labelled = heads.flatMap((head) =>
      [...head.querySelectorAll("[data-comment-severity]")].map((label) => [
        head.textContent?.includes("leaks a handle"),
        label.getAttribute("data-comment-severity"),
        label.textContent,
      ]),
    );
    expect(labelled).toEqual([[true, "low", "Low"]]);
  });

  it("the filter chips widen the queue", () => {
    openInbox();
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByText(/already fixed/)).toBeTruthy();
    expect(useUi.getState().inboxFilter).toBe("all");
    fireEvent.click(screen.getByRole("button", { name: "Resolved" }));
    expect(screen.queryByText(/rename this/)).toBeNull();
    expect(screen.getByText(/already fixed/)).toBeTruthy();
  });

  it("celebrates when every thread is resolved", () => {
    openInbox(
      {},
      threads().map((thread) => ({ ...thread, isResolved: true })),
    );
    expect(screen.getByText("All 3 threads resolved 🎉")).toBeTruthy();
    expect(screen.getByText(/nothing unresolved/i)).toBeTruthy();
  });
});

describe("InboxPanel cursor and keyboard", () => {
  it("clicking a thread expands it with its comment chain and actions", () => {
    openInbox();
    fireEvent.click(screen.getByText(/rename this/));
    expect(useUi.getState().inboxCursor).toBe("T_a");
    // The full comment card (author + actions) renders in the detail.
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resolve" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Jump to diff" })).toBeTruthy();
  });

  it("an expanded thread's images are minted as its PR's, never left unloaded as a global read", async () => {
    const mine = [
      makeThread({
        id: "T_i",
        path: "a.ts",
        line: 1,
        originalLine: 1,
        comments: [
          makeComment({
            id: "C_i",
            author: "alice",
            body: "see ![shot](https://github.com/user-attachments/assets/abc)",
          }),
        ],
      }),
    ];
    const minted: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/asset-urls")) {
          minted.push(url);
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
          const { urls } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
            urls: string[];
          };
          const text = JSON.stringify({
            urls: urls.map((_, at) => ({ kind: "minted", url: `/api/pr/L1/asset/t${at}` })),
          });
          const response = new Response(text, { headers: { "content-type": "application/json" } });
          response.json = () => Promise.resolve(JSON.parse(text));
          return Promise.resolve(response);
        }
        if (url.includes("/review")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeReview({ threads: mine })),
          });
        }
        return routedFetch(url);
      }),
    );
    openInbox({}, mine);
    fireEvent.click(screen.getByText(/alice: see/));
    await waitFor(() =>
      expect(
        document.querySelector('[data-inbox-panel] img[alt="shot"]')?.getAttribute("src"),
      ).toBe("/api/pr/L1/asset/t0"),
    );
    expect(minted).toEqual(["/api/pr/L1/asset-urls"]);
  });

  it("n/p step the cursor through the filtered queue, wrapping", () => {
    const result = openInbox();
    const panel = panelOf(result);
    fireEvent.keyDown(panel, { key: "n" });
    expect(useUi.getState().inboxCursor).toBe("T_a");
    fireEvent.keyDown(panel, { key: "n" });
    expect(useUi.getState().inboxCursor).toBe("T_b");
    fireEvent.keyDown(panel, { key: "n" });
    expect(useUi.getState().inboxCursor).toBe("T_a");
    fireEvent.keyDown(panel, { key: "p" });
    expect(useUi.getState().inboxCursor).toBe("T_b");
  });

  it("handled keys never bubble past the panel; unhandled ones do", () => {
    const result = openInbox();
    const panel = panelOf(result);
    const seen: string[] = [];
    const listener = (event: KeyboardEvent): void => {
      seen.push(event.key);
    };
    document.addEventListener("keydown", listener);
    try {
      fireEvent.keyDown(panel, { key: "n" });
      fireEvent.keyDown(panel, { key: "j" });
      expect(seen).toEqual(["j"]);
    } finally {
      document.removeEventListener("keydown", listener);
    }
  });

  it("typing in the reply box disables the queue keys", () => {
    openInbox({ inboxCursor: "T_a" });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const textarea = screen.getByPlaceholderText("Reply…");
    fireEvent.keyDown(textarea, { key: "n" });
    expect(useUi.getState().inboxCursor).toBe("T_a");
  });

  it("a reply started elsewhere (the diff) opens here with its text: Cancel keeps the saved draft, Delete draft removes it", () => {
    openInbox({ inboxCursor: "T_a", drafts: { [replyDraftKey("T_a")]: "started in the diff" } });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const textarea = screen.getByPlaceholderText<HTMLTextAreaElement>("Reply…");
    expect(textarea.value).toBe("started in the diff");
    textarea.value = "started in the diff + scratch edit";
    fireEvent.blur(textarea);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(useUi.getState().drafts[replyDraftKey("T_a")]).toBe("started in the diff");

    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete draft" }));
    expect(useUi.getState().drafts[replyDraftKey("T_a")]).toBeUndefined();
  });

  it("Enter on a focused button activates the button, never jump-to-diff", () => {
    // Button activation happens on Enter KEYDOWN, which bubbles to the panel
    // root — the queue's Enter=jump binding must yield, or keyboard users
    // could never Reply from the panel.
    openInbox({ inboxCursor: "T_a" });
    const reply = screen.getByRole("button", { name: "Reply" });
    reply.focus();
    fireEvent.keyDown(reply, { key: "Enter" });
    // No jump happened: the path/panel selection is untouched.
    expect(useUi.getState().path).toBeNull();
  });

  it("e resolves the cursor thread from the keyboard", async () => {
    const spy = vi.fn(routedFetch);
    vi.stubGlobal("fetch", spy);
    const result = openInbox({ inboxCursor: "T_a" });
    fireEvent.keyDown(panelOf(result), { key: "e" });
    await waitFor(() => {
      expect(spy.mock.calls.some(([url]) => url.includes("/review/resolve"))).toBe(true);
    });
  });
});

describe("InboxPanel actions", () => {
  it("reply & resolve posts the reply, then the resolve", async () => {
    const spy = vi.fn(routedFetch);
    vi.stubGlobal("fetch", spy);
    openInbox({ inboxCursor: "T_a" });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const textarea = screen.getByPlaceholderText("Reply…");
    fireEvent.change(textarea, { target: { value: "fixed!" } });
    fireEvent.click(screen.getByRole("button", { name: "Reply & resolve" }));
    await waitFor(() => {
      const urls = spy.mock.calls.map(([url]) => url);
      expect(urls.some((url) => url.includes("/review/replies"))).toBe(true);
      expect(urls.some((url) => url.includes("/review/resolve"))).toBe(true);
    });
  });

  it("a failed reply & resolve has moved on; Show brings the composer back with its text", async () => {
    const spy = vi.fn((url: string) =>
      url.includes("/review/replies")
        ? Promise.resolve({ ok: false, json: () => Promise.resolve({ error: "GitHub said no" }) })
        : routedFetch(url),
    );
    vi.stubGlobal("fetch", spy);
    openInbox({ inboxCursor: "T_a" });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    fireEvent.change(screen.getByPlaceholderText("Reply…"), { target: { value: "fixed!" } });
    fireEvent.click(screen.getByRole("button", { name: "Reply & resolve" }));
    expect(useUi.getState().inboxCursor).toBe("T_b");
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/^Reply failed/));
    act(() => useUi.getState().toast?.action?.run());
    expect(useUi.getState().inboxCursor).toBe("T_a");
    const textarea = await screen.findByPlaceholderText<HTMLTextAreaElement>("Reply…");
    expect(textarea.value).toBe("fixed!");
    expect(spy.mock.calls.some(([url]) => url.includes("/review/resolve"))).toBe(false);
  });

  it("stepping back onto a thread whose reply is sending shows no composer", async () => {
    const { spy, release } = heldFetch("/review/replies", () => makeReview({ threads: threads() }));
    vi.stubGlobal("fetch", spy);
    openInbox({ inboxCursor: "T_a" });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    fireEvent.change(screen.getByPlaceholderText("Reply…"), { target: { value: "fixed!" } });
    fireEvent.click(screen.getByRole("button", { name: "Reply & resolve" }));
    act(() => useUi.setState({ inboxCursor: "T_a" }));
    // The text is the reply in flight, not an unsent draft to reopen.
    expect(screen.queryByPlaceholderText("Reply…")).toBeNull();
    release();
    await waitFor(() => expect(useUi.getState().drafts[replyDraftKey("T_a")]).toBeUndefined());
    expect(screen.queryByPlaceholderText("Reply…")).toBeNull();
  });

  it("n onto a thread with a leftover draft lands on its actions, not in a composer", () => {
    const result = openInbox({
      inboxCursor: "T_a",
      drafts: { [replyDraftKey("T_b")]: "half-written" },
    });
    fireEvent.keyDown(panelOf(result), { key: "n" });
    expect(useUi.getState().inboxCursor).toBe("T_b");
    expect(screen.queryByPlaceholderText("Reply…")).toBeNull();
    expect(screen.getByRole("button", { name: "Resolve" })).toBeTruthy();
  });

  it("moving the cursor closes an open composer; its text stays the thread's draft", () => {
    const result = openInbox({ inboxCursor: "T_a" });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const textarea = screen.getByPlaceholderText("Reply…");
    fireEvent.change(textarea, { target: { value: "half-written" } });
    fireEvent.blur(textarea);
    act(() => setInboxCursor("T_b"));
    act(() => setInboxCursor("T_a"));
    expect(screen.queryByPlaceholderText("Reply…")).toBeNull();
    fireEvent.click(within(panelOf(result)).getByRole("button", { name: "Reply" }));
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Reply…").value).toBe("half-written");
  });

  it("a reply landing never closes the composer the reader opened on the next thread", async () => {
    const { spy, release } = heldFetch("/review/replies", () => makeReview({ threads: threads() }));
    vi.stubGlobal("fetch", spy);
    openInbox({ inboxCursor: "T_a" });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    fireEvent.change(screen.getByPlaceholderText("Reply…"), { target: { value: "fixed!" } });
    fireEvent.click(screen.getByRole("button", { name: "Reply & resolve" }));
    expect(useUi.getState().inboxCursor).toBe("T_b");
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    release();
    await waitFor(() => expect(useUi.getState().drafts[replyDraftKey("T_a")]).toBeUndefined());
    expect(useUi.getState().inboxReplyTo).toBe("T_b");
    expect(screen.getByPlaceholderText("Reply…")).toBeTruthy();
  });

  it("Show reopens the composer even for a reader who stepped back during the send", async () => {
    let fail!: () => void;
    const held = new Promise<void>((resolve) => {
      fail = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        url.includes("/review/replies")
          ? held.then(() => ({
              ok: false,
              json: () => Promise.resolve({ error: "GitHub said no" }),
            }))
          : routedFetch(url),
      ),
    );
    openInbox({ inboxCursor: "T_a" });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    fireEvent.change(screen.getByPlaceholderText("Reply…"), { target: { value: "fixed!" } });
    fireEvent.click(screen.getByRole("button", { name: "Reply & resolve" }));
    act(() => setInboxCursor("T_a"));
    fail();
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/^Reply failed/));
    act(() => useUi.getState().toast?.action?.run());
    const textarea = await screen.findByPlaceholderText<HTMLTextAreaElement>("Reply…");
    expect(textarea.value).toBe("fixed!");
  });

  it("a local (unsynced) thread offers no GitHub-side actions", () => {
    openInbox({ inboxCursor: "local:out-1" }, [
      makeThread({
        id: "local:out-1",
        path: "a.ts",
        comments: [makeComment({ id: "local:c1", body: "offline note", local: true })],
      }),
    ]);
    expect(screen.getAllByText(/pending sync/).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  });
});

describe("InboxPanel file-level threads", () => {
  it("labels a file-level thread '(file)' in the queue, not 'no line anchor'", () => {
    const result = openInbox({}, [
      makeFileThread({
        id: "T_file",
        path: "a.ts",
        comments: [makeComment({ id: "C_file", author: "alice", body: "rewrite this file" })],
      }),
    ]);
    expect(panelOf(result).textContent).toContain("(file)");
    expect(panelOf(result).textContent).not.toContain("no line anchor");
  });

  it("shows a file-level note instead of a diff excerpt, and never fetches one", async () => {
    const spy = vi.fn(routedFetch);
    vi.stubGlobal("fetch", spy);
    openInbox({ inboxCursor: "T_file" }, [
      makeFileThread({
        id: "T_file",
        path: "a.ts",
        comments: [makeComment({ id: "C_file", body: "rewrite this file" })],
      }),
    ]);
    await screen.findByText(/file-level comment/i);
    expect(spy.mock.calls.some(([url]) => url.includes("/diff"))).toBe(false);
  });

  it("offers a jump for a file-level thread, distinct from a truly anchor-less one", () => {
    const withFile = openInbox({ inboxCursor: "T_file" }, [
      makeFileThread({
        id: "T_file",
        path: "a.ts",
        comments: [makeComment({ id: "C_file", body: "rewrite this file" })],
      }),
    ]);
    expect(screen.queryByRole("button", { name: "Jump to diff" })).toBeTruthy();
    withFile.unmount();

    openInbox({ inboxCursor: "T_gone" }, [
      makeThread({
        id: "T_gone",
        path: "a.ts",
        line: null,
        originalLine: null,
        comments: [makeComment({ id: "C_gone", body: "long gone" })],
      }),
    ]);
    expect(screen.queryByRole("button", { name: "Jump to diff" })).toBeNull();
  });

  it("jumping to a file-level thread opens the file without a line flash", () => {
    openInbox({ inboxCursor: "T_file" }, [
      makeFileThread({
        id: "T_file",
        path: "a.ts",
        comments: [makeComment({ id: "C_file", body: "rewrite this file" })],
      }),
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Jump to diff" }));
    expect(useUi.getState().path).toBe("a.ts");
    expect(useUi.getState().flashLine).toBeNull();
  });

  it("an outdated thread offers 'Changes since' and 'View commit' actions", () => {
    const session = makeSession({
      commits: [
        {
          oid: "c1oid",
          short: "c1oid00",
          author: "octocat",
          date: "2026-08-30",
          subject: "first commit",
          body: "",
          files: [makeFile("src/widget.ts")],
          reviewedCount: 0,
          fileCount: 1,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    queryClient.setQueryData(sessionKey(fixtureRef), session);
    const outdated = makeThread({
      id: "T_outdated",
      path: "src/widget.ts",
      originalCommit: "c1oid",
      isOutdated: true,
      line: null,
      originalLine: 5,
    });
    openInbox({ inboxCursor: "T_outdated" }, [outdated]);
    expect(screen.getByRole("button", { name: "Changes since c1oid00" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "View commit c1oid00" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Changes since c1oid00" }));
    expect(useUi.getState().scope).toBe("since:c1oid");
  });

  it("an outdated thread whose originalCommit was force-pushed off the PR still offers 'Changes since' without 'View commit'", () => {
    const rewrittenOid = "deadbeef00000000000000000000000000000000";
    const outdated = makeThread({
      id: "T_force_pushed",
      path: "src/widget.ts",
      originalCommit: rewrittenOid,
      isOutdated: true,
      line: null,
      originalLine: 7,
    });
    const result = openInbox({ inboxCursor: "T_force_pushed" }, [outdated]);
    expect(screen.getByRole("button", { name: "Changes since deadbee" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /View commit/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Jump to diff" })).toBeNull();

    // Pressing 'o' in the inbox jumps straight to `since:<rewrittenOid>`, to
    // land on the row that view places the thread on.
    fireEvent.keyDown(panelOf(result), { key: "o" });
    expect(useUi.getState().scope).toBe(`since:${rewrittenOid}`);
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().revealRequest).toMatchObject({
      scroll: "thread",
      thread: "T_force_pushed",
    });
  });

  it("an outdated thread whose originalCommit did not touch the file offers 'View commit' for the last touching commit", () => {
    const session = makeSession({
      commits: [
        {
          oid: "c1oid",
          short: "c1oid00",
          author: "octocat",
          date: "2026-08-30",
          subject: "first commit",
          body: "",
          files: [makeFile("src/widget.ts")],
          reviewedCount: 0,
          fileCount: 1,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
        {
          oid: "c2merge",
          short: "c2merge0",
          author: "octocat",
          date: "2026-08-31",
          subject: "merge commit",
          body: "",
          files: [makeFile("other.ts")],
          reviewedCount: 0,
          fileCount: 1,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    queryClient.setQueryData(sessionKey(fixtureRef), session);
    const outdated = makeThread({
      id: "T_merge",
      path: "src/widget.ts",
      originalCommit: "c2merge",
      isOutdated: true,
      line: null,
      originalLine: 5,
    });
    openInbox({ inboxCursor: "T_merge" }, [outdated]);
    expect(screen.getByRole("button", { name: "Changes since c2merge0" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "View commit c1oid00" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "View commit c1oid00" }));
    expect(useUi.getState().scope).toBe("c1oid");
  });

  it("offers 'Copy link' in the comment menu (no duplicate footer button) and 'y' keyboard shortcut, including on pending comments", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      const thread = makeThread({
        id: "T_link",
        path: "a.ts",
        line: 1,
        comments: [
          makeComment({
            id: "C_link",
            pending: true,
            url: "https://github.com/octo/purr/pull/7#discussion_r999",
          }),
        ],
      });
      const result = openInbox({ inboxCursor: "T_link" }, [thread]);
      const actions = result.container.querySelector<HTMLElement>("[data-thread-actions]");
      expect(actions).toBeTruthy();
      expect(within(actions!).queryByRole("button", { name: "Copy link" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /Copy link/ }));
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(
          "https://github.com/octo/purr/pull/7#discussion_r999",
        ),
      );
      await waitFor(() => expect(useUi.getState().toast?.message).toBe("Link copied"));

      // 'y' shortcut in panel works for pending comments with a URL too
      writeText.mockClear();
      fireEvent.keyDown(panelOf(result), { key: "y" });
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(
          "https://github.com/octo/purr/pull/7#discussion_r999",
        ),
      );
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });
});

const contextRow = (oldNumber: number, newNumber: number, text: string): DiffLine => ({
  type: "context",
  oldNumber,
  newNumber,
  text,
});

describe("InboxPanel excerpt", () => {
  it("renders ~7 lines around the anchor with the anchor row marked", async () => {
    const file: DiffFile = {
      oldPath: "a.ts",
      oldBlob: null,
      newBlob: null,
      path: "a.ts",
      status: "modified",
      binary: false,
      displayPath: "a.ts",
      additions: 1,
      deletions: 0,
      hunks: [
        {
          header: "@@ -1,3 +1,4 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "add", oldNumber: null, newNumber: 1, text: "const anchor = 1;" },
            contextRow(1, 2, "after one"),
            contextRow(2, 3, "after two"),
          ],
        },
      ],
    };
    const response: DiffResponse = {
      files: [file],
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              url.includes("/review")
                ? (queryClient.getQueryData(reviewKey(fixtureRef)) ??
                    makeReview({ threads: threads() }))
                : response,
            ),
        }),
      ),
    );
    const result = openInbox({ inboxCursor: "T_a" });
    await screen.findByText("const anchor = 1;");
    const anchorRow = result.container.querySelector(
      '[data-excerpt-table] tr[data-excerpt-anchor="true"]',
    );
    expect(anchorRow?.textContent).toContain("const anchor = 1;");
    expect(anchorRow?.getAttribute("data-excerpt-type")).toBe("add");
  });

  it("says so when the anchor line is gone from the current diff", async () => {
    const response: DiffResponse = {
      files: [
        {
          oldPath: "a.ts",
          oldBlob: null,
          newBlob: null,
          path: "a.ts",
          status: "modified",
          binary: false,
          displayPath: "a.ts",
          additions: 0,
          deletions: 0,
          hunks: [],
        },
      ],
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              url.includes("/review")
                ? (queryClient.getQueryData(reviewKey(fixtureRef)) ?? makeReview())
                : response,
            ),
        }),
      ),
    );
    openInbox({ inboxCursor: "T_a" }, [
      makeThread({
        id: "T_a",
        path: "a.ts",
        line: null,
        originalLine: 41,
        isOutdated: true,
        comments: [makeComment({ id: "C_a", body: "old note" })],
      }),
    ]);
    await screen.findByText(/no longer part of the current diff/i);
  });

  it("syntax-highlights live thread and draft excerpts from server blobs and sanitizes HTML", async () => {
    const file: DiffFile = {
      oldPath: "a.ts",
      oldBlob: "base-blob-a",
      newBlob: "head-blob-a",
      path: "a.ts",
      status: "modified",
      binary: false,
      displayPath: "a.ts",
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -1,2 +1,2 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "del", oldNumber: 1, newNumber: null, text: "const oldVal = 1 < 2;" },
            { type: "add", oldNumber: null, newNumber: 1, text: "const newVal = 2;" },
            contextRow(2, 2, "return newVal;"),
          ],
        },
      ],
    };
    const response: DiffResponse = {
      files: [file],
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/highlight?")) {
          const isLeft = url.includes("rev=base-sha");
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve(
                isLeft
                  ? {
                      blob: "base-blob-a",
                      language: "typescript",
                      lines: [
                        '<img src=x onerror="alert(1)"><script>alert(1)</script><span class="hl-keyword evil" onclick="alert(1)">const</span> oldVal = <span class="hl-attr">1</span> &lt; <span class="hl-attr">2</span>;',
                        '<span class="hl-keyword">return</span> newVal;',
                      ],
                    }
                  : {
                      blob: "head-blob-a",
                      language: "typescript",
                      lines: [
                        '<span class="hl-keyword">const</span> newVal = <span class="hl-attr">2</span>;',
                        '<span class="hl-keyword">return</span> newVal;',
                      ],
                    },
              ),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              url.includes("/review")
                ? (queryClient.getQueryData(reviewKey(fixtureRef)) ??
                    makeReview({ threads: threads() }))
                : response,
            ),
        });
      }),
    );

    const draftKey = lineDraftKey("a.ts", "RIGHT", 1);
    const result = openInbox({
      inboxCursor: "T_a",
      drafts: { [draftKey]: "unsent line note" },
    });

    await waitFor(() => {
      const cells = [
        ...result.container.querySelectorAll("[data-excerpt-table] [data-excerpt-code]"),
      ];
      expect(cells).toHaveLength(3);
      expect(cells[0]?.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(cells[0]?.querySelector("script")).toBeNull();
      expect(cells[0]?.querySelector("[onerror]")).toBeNull();
      expect(cells[0]?.querySelector(".evil")).toBeNull();
      expect(cells[0]?.querySelector("[onclick]")).toBeNull();
      expect(cells[1]?.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(cells[1]?.querySelector(".hl-attr")?.textContent).toBe("2");
      expect(cells[2]?.querySelector(".hl-keyword")?.textContent).toBe("return");
    });

    act(() => setInboxCursor(`draft:${draftKey}`));
    await waitFor(() => {
      const draftCells = [
        ...result.container.querySelectorAll("[data-excerpt-table] [data-excerpt-code]"),
      ];
      expect(draftCells).toHaveLength(3);
      expect(draftCells[1]?.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(draftCells[2]?.querySelector(".hl-keyword")?.textContent).toBe("return");
    });
  });

  it("skips blob highlighting for generated files and for unused diff sides", async () => {
    const file: DiffFile = {
      oldPath: "a.ts",
      oldBlob: "base-blob-a",
      newBlob: "head-blob-a",
      path: "a.ts",
      status: "modified",
      binary: false,
      displayPath: "a.ts",
      additions: 1,
      deletions: 0,
      hunks: [
        {
          header: "@@ -1,1 +1,2 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "add", oldNumber: null, newNumber: 1, text: "const addedOnly = 1;" },
            contextRow(1, 2, "return addedOnly;"),
          ],
        },
      ],
    };
    const response: DiffResponse = {
      files: [file],
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
    };
    const highlightUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/highlight?")) {
          highlightUrls.push(url);
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                blob: "head-blob-a",
                language: "typescript",
                lines: [
                  '<span class="hl-keyword">const</span> addedOnly = 1;',
                  '<span class="hl-keyword">return</span> addedOnly;',
                ],
              }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              url.includes("/review")
                ? (queryClient.getQueryData(reviewKey(fixtureRef)) ??
                    makeReview({ threads: threads() }))
                : response,
            ),
        });
      }),
    );

    // 1. Generated file in session.headFiles: zero /highlight requests, plain escaped text
    const generatedSession = makeSession({
      headFiles: [makeFile("a.ts", { generated: true })],
    });
    const genResult = openInbox({ inboxCursor: "T_a" }, threads(), generatedSession);
    await screen.findByText("const addedOnly = 1;");
    expect(highlightUrls).toEqual([]);
    expect(genResult.container.querySelector("[data-excerpt-table] .hl-keyword")).toBeNull();
    genResult.unmount();

    // 2. Non-generated file with no del rows: fetches only head-sha, never base-sha
    queryClient.clear();
    const normalSession = makeSession({
      headFiles: [makeFile("a.ts", { generated: false })],
    });
    const normalResult = openInbox({ inboxCursor: "T_a" }, threads(), normalSession);
    await waitFor(() => {
      expect(
        normalResult.container.querySelector("[data-excerpt-table] .hl-keyword")?.textContent,
      ).toBe("const");
    });
    expect(highlightUrls).toHaveLength(1);
    expect(highlightUrls[0]).toContain("rev=head-sha");
  });
});

/** The mini-diff table's code cells on one side. */
const suggestionCode = (kind: string): string[] =>
  [
    ...document.querySelectorAll(
      `table[data-suggestion-diff] tr[data-row-kind="${kind}"] [data-excerpt-code]`,
    ),
  ].map((node) => node.textContent ?? "");

describe("InboxPanel suggestion blocks", () => {
  /** The file the excerpt renders from doubles as the suggestion anchor's source. */
  const suggestionDiff: DiffResponse = {
    files: [
      {
        oldPath: "a.ts",
        oldBlob: null,
        newBlob: null,
        path: "a.ts",
        status: "modified",
        binary: false,
        displayPath: "a.ts",
        additions: 1,
        deletions: 0,
        hunks: [
          {
            header: "@@ -1,2 +1,2 @@",
            oldStart: 1,
            newStart: 1,
            lines: [
              { type: "add", oldNumber: null, newNumber: 1, text: "  const a = 1;" },
              contextRow(1, 2, "after one"),
            ],
          },
        ],
      },
    ],
    revs: { left: "base-sha", right: "head-sha" },
    whitespaceOnly: false,
  };

  const stubDiff = (): void => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              url.includes("/highlight/snippets")
                ? { snippets: [{ status: "plain" }] }
                : url.includes("/review")
                  ? (queryClient.getQueryData(reviewKey(fixtureRef)) ??
                    makeReview({ threads: threads() }))
                  : suggestionDiff,
            ),
        }),
      ),
    );
  };

  it("renders a thread comment's suggestion as a mini diff against the anchored line", async () => {
    stubDiff();
    openInbox({ inboxCursor: "T_a" }, [
      makeThread({
        id: "T_a",
        path: "a.ts",
        line: 1,
        originalLine: 1,
        comments: [makeComment({ id: "C_a", body: "nit:\n```suggestion\n  const a = 2;\n```" })],
      }),
    ]);
    // Wait for the excerpt query (the anchor's source) to land, not just for
    // the comment card — the block renders before the diff arrives.
    await screen.findAllByText(/const a = 1;/);
    await screen.findByText("Suggested change");
    expect(suggestionCode("del")).toEqual(["  const a = 1;"]);
    expect(suggestionCode("add")).toEqual(["  const a = 2;"]);
    expect(screen.getByText("nit:")).toBeTruthy();
  });

  it("offers the suggest affordance in the inbox reply box, prefilled from the anchor", async () => {
    stubDiff();
    openInbox({ inboxCursor: "T_a" }, [
      makeThread({
        id: "T_a",
        path: "a.ts",
        line: 1,
        originalLine: 1,
        comments: [makeComment({ id: "C_a", body: "please fix" })],
      }),
    ]);
    await screen.findByText(/const a = 1;/);
    fireEvent.click(screen.getByText("Reply"));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-reply-box] textarea")!;
    textarea.setSelectionRange(0, 0);
    fireEvent.click(screen.getByRole("button", { name: "Suggest a change" }));
    expect(textarea.value).toBe("```suggestion\n  const a = 1;\n```\n");
  });

  it("highlights removed rows from the excerpt file's blob and added rows via the snippets route", async () => {
    const diffWithBlob: DiffResponse = {
      ...suggestionDiff,
      files: [{ ...suggestionDiff.files[0]!, oldBlob: "base-blob-a", newBlob: "head-blob-a" }],
    };
    const snippetLanguages: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/highlight/snippets")) {
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : { snippets: [] };
          snippetLanguages.push(body.snippets?.[0]?.language ?? "");
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                snippets: [
                  {
                    status: "ok",
                    lines: [
                      '  <span class="hl-keyword">const</span> a = <span class="hl-attr">2</span>;',
                    ],
                  },
                ],
              }),
          });
        }
        if (url.includes("/highlight?")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                blob: "head-blob-a",
                language: "typescript",
                lines: [
                  '  <span class="hl-keyword">const</span> a = <span class="hl-attr">1</span>;',
                  "after one",
                ],
              }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              url.includes("/review")
                ? (queryClient.getQueryData(reviewKey(fixtureRef)) ??
                    makeReview({ threads: threads() }))
                : diffWithBlob,
            ),
        });
      }),
    );

    openInbox({ inboxCursor: "T_a" }, [
      makeThread({
        id: "T_a",
        path: "a.ts",
        line: 1,
        originalLine: 1,
        comments: [makeComment({ id: "C_a", body: "nit:\n```suggestion\n  const a = 2;\n```" })],
      }),
    ]);

    await waitFor(() => {
      const delCode = document.querySelector(
        'table[data-suggestion-diff] tr[data-row-kind="del"] [data-excerpt-code]',
      );
      const addCode = document.querySelector(
        'table[data-suggestion-diff] tr[data-row-kind="add"] [data-excerpt-code]',
      );
      expect(delCode?.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(delCode?.querySelector(".hl-attr")?.textContent).toBe("1");
      expect(addCode?.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(addCode?.querySelector(".hl-attr")?.textContent).toBe("2");
    });
    expect(snippetLanguages).toEqual(["typescript"]);
  });
});

/**
 * A fetch stub that holds every request whose URL contains `suffix` open until
 * `release` is called (everything else, notably the excerpt's /diff, is routed
 * normally) — the "GitHub is being slow" window a duplicate click lands in.
 */
const heldFetch = (
  suffix: string,
  payload: () => unknown,
): {
  spy: ReturnType<typeof vi.fn<(url: string) => Promise<unknown>>>;
  release: () => void;
  urls: () => string[];
} => {
  // Assigned synchronously by the Promise executor below, hence the assertion.
  let unblock!: () => void;
  const held = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const spy = vi.fn((url: string) =>
    url.includes(suffix)
      ? held.then(() => ({ ok: true, json: () => Promise.resolve(payload()) }))
      : routedFetch(url),
  );
  return { spy, release: () => unblock(), urls: () => spy.mock.calls.map(([url]) => url) };
};

/** What GitHub returns once T_a really is resolved — the payload the cursor
 * advance is gated on (it only moves when the CACHE says the thread resolved). */
const resolvedReview = (): ReturnType<typeof makeReview> =>
  makeReview({
    threads: threads().map((thread) =>
      thread.id === "T_a" ? { ...thread, isResolved: true } : thread,
    ),
  });

const countOf = (urls: string[], suffix: string): number =>
  urls.filter((url) => url.includes(suffix)).length;

/**
 * The user's bug, verbatim: "I clicked on 'Done' and nothing happened, so I
 * clicked again. I ended with 2 Done comments." These drive the inbox with a
 * reply request that never settles until the test releases it — the exact
 * window a second click used to land in.
 */
describe("InboxPanel in-flight guard", () => {
  it("two rapid Done clicks issue exactly ONE reply and ONE resolve", async () => {
    const { spy, release, urls } = heldFetch("/review/replies", () =>
      makeReview({ threads: threads() }),
    );
    vi.stubGlobal("fetch", spy);
    openInbox({ inboxCursor: "T_a" });
    const done = screen.getByRole("button", { name: "Done" });
    fireEvent.click(done);
    // The second click of the double-click: the reply is still in flight.
    fireEvent.click(done);
    await waitFor(() => expect(countOf(urls(), "/review/replies")).toBe(1));
    release();
    await waitFor(() => expect(countOf(urls(), "/review/resolve")).toBe(1));
    expect(countOf(urls(), "/review/replies")).toBe(1);
  });

  it("shows Done as pending and disabled while its reply is in flight", async () => {
    const { spy, release } = heldFetch("/review/replies", () => makeReview({ threads: threads() }));
    vi.stubGlobal("fetch", spy);
    openInbox({ inboxCursor: "T_a" });
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    // The cursor moves on at once; going back finds the reply still sending.
    expect(useUi.getState().inboxCursor).toBe("T_b");
    act(() => useUi.setState({ inboxCursor: "T_a" }));
    const sending = await screen.findByRole("button", { name: "Sending…" });
    expect(sending.hasAttribute("disabled")).toBe(true);
    // The other reply affordances for the same thread share the key.
    expect(screen.getByRole("button", { name: "Replying…" }).hasAttribute("disabled")).toBe(true);
    release();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Sending…" })).toBeNull());
  });

  it("a second e resolves the NEXT thread, never the in-flight one again", async () => {
    let unblock!: () => void;
    const held = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const resolved: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: { body?: string }) => {
        if (!url.includes("/review/resolve")) return routedFetch(url);
        resolved.push(JSON.parse(init?.body ?? "{}").threadId);
        return held.then(() => ({ ok: true, json: () => Promise.resolve(resolvedReview()) }));
      }),
    );
    const result = openInbox({ inboxCursor: "T_a" });
    fireEvent.keyDown(panelOf(result), { key: "e" });
    // Moved on before GitHub answers, so the second press is the next thread's.
    expect(useUi.getState().inboxCursor).toBe("T_b");
    fireEvent.keyDown(panelOf(result), { key: "e" });
    unblock();
    await waitFor(() => expect(resolved).toEqual(["T_a", "T_b"]));
  });

  it("resolve is optimistic: the thread reads resolved before the request lands", async () => {
    const { spy, release } = heldFetch("/review/resolve", resolvedReview);
    vi.stubGlobal("fetch", spy);
    openInbox({ inboxCursor: "T_a" });
    fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
    // The projected review resolves while the request remains held, so the
    // inbox can reorder immediately without waiting for the server.
    const cached = queryClient.getQueryData<ReturnType<typeof makeReview>>(reviewKey(fixtureRef))!;
    await waitFor(() =>
      expect(
        projectReview(queryClient, fixtureRef, cached).threads.find((thread) => thread.id === "T_a")
          ?.isResolved,
      ).toBe(true),
    );
    release();
    await waitFor(() => expect(useUi.getState().inboxCursor).not.toBe("T_a"));
  });

  it("rolls the optimistic resolve back, with a toast, when the request fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        url.includes("/review/resolve")
          ? Promise.resolve({
              ok: false,
              json: () => Promise.resolve({ error: "GitHub said no" }),
            })
          : routedFetch(url),
      ),
    );
    openInbox({ inboxCursor: "T_a" });
    fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
    await waitFor(() => expect(useUi.getState().toast?.message).toContain("Resolve failed"));
    const cached = queryClient.getQueryData<ReturnType<typeof makeReview>>(reviewKey(fixtureRef));
    expect(cached?.threads.find((thread) => thread.id === "T_a")?.isResolved).toBe(false);
    // The cursor moved on at click and stays there; the toast leads back.
    expect(useUi.getState().inboxCursor).toBe("T_b");
    act(() => useUi.getState().toast?.action?.run());
    expect(useUi.getState().inboxCursor).toBe("T_a");
  });
});

describe("InboxPanel first-load skeleton", () => {
  it("shows skeleton rows (not an empty pane) while review data is still loading", () => {
    resetUi({ inboxOpen: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const { container } = render(
      <QueryClientProvider client={client}>
        <InboxPanel />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("status").textContent).toBe("Loading review data…");
    expect(container.querySelectorAll("[data-skeleton-row]").length).toBeGreaterThan(0);
  });
});

describe("InboxPanel failed load", () => {
  it.each(["GitHub", "Demo"])("names the %s change's provider", async (providerName) => {
    queryClient.clear();
    resetUi({ inboxOpen: true, pr: { ...fixtureRef, providerName } });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify({ error: "refused" }), { status: 400 })),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(sessionKey(fixtureRef), makeSession());
    render(
      <QueryClientProvider client={client}>
        <InboxPanel />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(
        screen.getByText(new RegExp(`Couldn't load review data from ${providerName}`)),
      ).toBeTruthy(),
    );
  });
});

describe("InboxPanel button focus & resolve Undo toast", () => {
  it("n and p step threads even when a button inside the Inbox has focus, while Enter activates the button", () => {
    openInbox({ inboxCursor: null });
    const allFilterBtn = screen.getByRole("button", { name: "All" });
    allFilterBtn.focus();

    fireEvent.keyDown(allFilterBtn, { key: "n" });
    expect(useUi.getState().inboxCursor).toBe("T_a");
    fireEvent.keyDown(allFilterBtn, { key: "n" });
    expect(useUi.getState().inboxCursor).toBe("T_b");
    fireEvent.keyDown(allFilterBtn, { key: "p" });
    expect(useUi.getState().inboxCursor).toBe("T_a");

    // Enter on a focused button does not hijack into jumpToThread
    expect(useUi.getState().path).toBeNull();
    fireEvent.keyDown(allFilterBtn, { key: "Enter" });
    expect(useUi.getState().path).toBeNull();

    // ⌘↵ on a focused thread header button opens the thread in a split pane
    const threadHeadBtn = document.querySelector<HTMLElement>("[data-inbox-item-head]")!;
    threadHeadBtn.focus();
    const panelsBefore = useUi.getState().panels.panels.length;
    fireEvent.keyDown(threadHeadBtn, { key: "Enter", metaKey: true });
    expect(useUi.getState().panels.panels.length).toBe(panelsBefore + 1);
  });

  it("resolving from the Inbox shows a Thread resolved Undo toast that unresolves and returns to the thread", async () => {
    const baseThreads = threads();
    const resolvedA = { ...baseThreads[0]!, isResolved: true };
    const fetchSpy = vi.fn((url: string) => {
      const payload = url.includes("/diff")
        ? { revs: { left: "b", right: "h" }, whitespaceOnly: false, files: [] }
        : url.includes("/review/unresolve")
          ? makeReview({ threads: baseThreads })
          : makeReview({ threads: [resolvedA, ...baseThreads.slice(1)] });
      return Promise.resolve(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchSpy);

    const result = openInbox({ inboxCursor: "T_a" }, baseThreads);
    fireEvent.keyDown(panelOf(result), { key: "e" });

    // Appears synchronously at 0ms before fetch settles
    expect(useUi.getState().toast?.message).toBe("Thread resolved");
    expect(useUi.getState().toast?.action?.label).toBe("Undo");
    expect(useUi.getState().inboxCursor).toBe("T_b");

    act(() => {
      useUi.getState().toast?.action?.run();
    });
    await waitFor(() => {
      expect(fetchSpy.mock.calls.some(([url]) => url.includes("/review/unresolve"))).toBe(true);
      expect(useUi.getState().inboxCursor).toBe("T_a");
    });
  });
});

describe("InboxPanel names the identity", () => {
  afterEach(() => {
    acting.login = null;
    acting.byPr = null;
  });

  it("an inbox reply names its PR's identity", () => {
    acting.byPr = { [fixtureRef.number]: "work", [fixtureRef.number + 1]: "home" };
    openInbox({ inboxCursor: "T_a", pr: fixtureRef });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const row = screen.getByRole("button", { name: "Reply & resolve" }).parentElement!;
    expect(within(row).getAllByText("as @work")).toHaveLength(1);
  });

  it("captions the reply box and the thread's reply row 'as @jane'", () => {
    acting.login = "jane";
    openInbox({ inboxCursor: "T_a" });
    const actions = document.querySelector<HTMLElement>("[data-thread-actions]")!;
    expect(within(actions).getAllByText("as @jane")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const row = screen.getByRole("button", { name: "Reply & resolve" }).parentElement!;
    expect(within(row).getAllByText("as @jane")).toHaveLength(1);
  });

  it("has no caption while signed out", () => {
    openInbox({ inboxCursor: "T_a" });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(screen.queryByText(/^as @/)).toBeNull();
  });
});
