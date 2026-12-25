import { configure as configureTestingLibrary } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useContext, type ReactElement } from "react";
import type { ReviewPayload } from "@purr/api-types";

import { deleteComment } from "../actions.ts";
import {
  expectNoMutations,
  expectMutationCount,
  fixtureRef,
  getSeededReview,
  makeAuth,
  makeComment,
  makeReview,
  makeSession,
  makeThread,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";
import { reviewKey, sessionKey } from "../queries.ts";
import { authKey } from "../queries/keys.ts";
import {
  adoptPrDetails,
  closeTab,
  conversationDraftKey,
  lineDraftKey,
  openTab,
  saveDraftFor,
  useUi,
} from "../store.ts";
import { editDraftKey, reviewBodyDraftKey } from "../lib/drafts.ts";
import * as actions from "../actions.ts";
import { ReviewBar, reviewBarRecipe } from "./ReviewBar.tsx";
import { isInflight, resetInflight, reviewBodyUploadKey, runQueued } from "../lib/inflight.ts";
import { ReviewContext } from "../queries/review.ts";
import {
  ActivePrActingContext,
  actingKey,
  adoptActing,
  installPrScope,
} from "../queries/acting.ts";
import { ApiError } from "../api.ts";
const acting = vi.hoisted(() => ({ login: null as string | null }));
vi.mock("../queries/auth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queries/auth.ts")>()),
  useActingLogin: () => acting.login,
}));

/**
 * A fetch stub answering any review MUTATION with an empty review payload —
 * same convention as `DiffPane.test.tsx`'s helper of the same name.
 *
 * A plain GET is answered from the shared client's current cache instead, not
 * with that empty payload: `/api/pr/:o/:r/:n/review` is the read of record, and
 * the actions layer re-reads it to reconcile when two mutations overlap (see
 * `adoptReview`). Answering that read with "this PR has no threads at all" would
 * be an unfaithful server, and it made this file order-dependent — the drawer's
 * blur-persist can legitimately overlap an edit, and the reconciling read then
 * emptied the very list the test was about to click in.
 */
const stubReviewFetch = (): ReturnType<typeof vi.fn> => {
  const fetchSpy = vi.fn((_url: string, init?: RequestInit) =>
    Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve(
          (init?.method ?? "GET") === "GET"
            ? (queryClient.getQueryData(reviewKey(fixtureRef)) ??
                getSeededReview(fixtureRef) ??
                makeReview())
            : makeReview(),
        ),
    }),
  );
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
};

/**
 * Renders `ReviewBar` against the actions module's own singleton query
 * client (rather than `renderWithData`'s disposable one) — `updateComment`/
 * `deleteComment` write their refreshed review payload onto that singleton,
 * so a test asserting the drawer reacts to its own edit/delete needs to be
 * reading from the same client the action wrote to. Same pattern
 * `DiffPane.test.tsx` uses for its own comment-editing tests.
 */
const renderOnSharedClient = (review = makeReview()): void => {
  queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  render(
    <QueryClientProvider client={queryClient}>
      <ReviewBar />
    </QueryClientProvider>,
  );
};

interface DeferredUpload {
  promise: Promise<string>;
  resolve: (url: string) => void;
}

/** An upload the test resolves by hand, to act during the in-flight window. */
const deferredUpload = (): DeferredUpload => {
  let resolve: (url: string) => void = noopResolve;
  const promise = new Promise<string>((r) => {
    resolve = r;
  });
  return { promise, resolve: (url) => resolve(url) };
};

function noopResolve(): void {
  // replaced synchronously by the Promise executor above
}

/** The review bar's overall-comment textarea. */
const bodyComposer = (): HTMLTextAreaElement =>
  screen.getByPlaceholderText<HTMLTextAreaElement>("Overall comment…");

/** Pastes a small PNG into the overall-comment box. */
const pastePngIntoBody = (): void => {
  const file = new File([new Uint8Array([137, 80])], "s.png", { type: "image/png" });
  fireEvent.paste(bodyComposer(), { clipboardData: { files: [file], types: ["Files"] } });
};

const pendingReview = () =>
  makeReview({
    pending: { id: "PRR_1", body: "so far so good" },
    threads: [
      makeThread({
        comments: [makeComment({ pending: true }), makeComment({ id: "c2", pending: true })],
      }),
    ],
  });

// Transient failures settle after the production quick-retry window.
configureTestingLibrary({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

/** An acting answer naming `identityKey`, at its own revision. */
const answer = (identityKey: string) => ({
  identityKey,
  login: identityKey,
  revision: `rev-${identityKey}`,
  notice: null,
  choices: [],
  previousRevision: null,
  scopes: {
    repo: { key: "octo/purr", label: "octo/purr" },
    owner: { key: "octo", label: "octo" },
  },
});

/** The drawer rendered against one identity's review view. */
/**
 * A fake server for the deferred body save: records each body write with
 * the revision it was sent under, and answers the PR's acting query with
 * whatever `actingNow` returns.
 */
const bodyServer = (actingNow: () => ReturnType<typeof answer>) => {
  const writes: { body: string; revision: string | null }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.split("?")[0]!.endsWith("/review/body") && init?.method === "POST") {
        writes.push({
          body: typeof init.body === "string" ? JSON.parse(init.body).body : "",
          revision: new Headers(init.headers).get("x-purr-account"),
        });
      }
      const payload = url.includes("/acting")
        ? actingNow()
        : url.endsWith("/session")
          ? makeSession()
          : makeReview({ pending: { id: "review-A", body: "previously saved" } });
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "x-purr-account": actingNow().revision, "content-type": "application/json" },
      });
    }),
  );
  return writes;
};

/** Types `text`, pastes a file whose upload stays pending, then blurs and closes the drawer. */
const typePasteAndClose = async (text: string): Promise<void> => {
  bodyComposer().value = text;
  bodyComposer().selectionStart = text.length;
  bodyComposer().selectionEnd = text.length;
  pastePngIntoBody();
  await waitFor(() => expect(actions.uploadAttachment).toHaveBeenCalledTimes(1));
  fireEvent.blur(bodyComposer());
  act(() => useUi.setState({ drawerOpen: false }));
};

const withReview = (review: ReviewPayload): ReactElement => (
  <ReviewContext.Provider value={review}>
    <ReviewBar />
  </ReviewContext.Provider>
);

/**
 * The drawer over the review the acting identity reads (`views`, by identity key). The app keys the
 * review by the acting answer's revision, so the two always change in one render; a test that
 * changes them in two steps shows one identity the other's review in between.
 */
const ActingReview = ({ views }: { views: Record<string, ReviewPayload> }): ReactElement | null => {
  const key = useContext(ActivePrActingContext)?.acting?.identityKey;
  const review = key == null ? undefined : views[key];
  return review === undefined ? null : (
    <div data-testid="acting" data-identity={key}>
      {withReview(review)}
    </div>
  );
};

/* An edit refused while its queued comment is being posted (409 `outbox-sending`). */

const queuedComment = (body = "as queued") =>
  makeComment({
    id: "local:e1",
    pending: true,
    local: true,
    body,
    viewerCanUpdate: true,
    viewerCanDelete: true,
  });
const queued = makeReview({
  threads: [makeThread({ id: "local:e1", path: "src/widget.ts", comments: [queuedComment()] })],
});
// The replay posted it: the refresh swaps the local row for GitHub's comment.
const posted = makeReview({
  threads: [
    makeThread({
      id: "PRRT_1",
      path: "src/widget.ts",
      comments: [makeComment({ id: "PRRC_1", pending: true, body: "as queued" })],
    }),
  ],
});

/** Answers every PATCH with `patch`, anything else with the queued review. */
const outboxServer = (patch: () => Response): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "PATCH"
        ? patch()
        : new Response(JSON.stringify(queued), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
    ),
  );
};
const refused = (): Response =>
  new Response(
    JSON.stringify({
      error: "This comment is being posted. Try again in a moment.",
      code: "outbox-sending",
    }),
    { status: 409, headers: { "content-type": "application/json" } },
  );

/** Edits the queued comment from the drawer and saves `text`; the server refuses it. */
const editAndSave = async (text: string): Promise<void> => {
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  const textarea = document.querySelector<HTMLTextAreaElement>("[data-pending-item] textarea")!;
  fireEvent.change(textarea, { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(useUi.getState().toast?.message).toBe("Being posted — try again in a moment"),
  );
};

/** The refused edit's unsent-drafts entry, as the list resolves it. */
const resolvedPostingEdit = () => {
  const text = useUi.getState().drafts["posting-edit|local:e1"] ?? "";
  return {
    kind: "posting-edit" as const,
    key: "posting-edit|local:e1",
    commentId: "local:e1",
    text,
  };
};

describe("ReviewBar", () => {
  beforeEach(() => resetUi({ drawerOpen: true }));
  afterEach(() => {
    vi.unstubAllGlobals();
    // Spies are per-test; restoring keeps a late async settle from one test
    // reaching another test's mock (uploads are serialized process-wide).
    vi.restoreAllMocks();
    queryClient.clear();
  });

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
    expect(document.querySelector("[data-pill]")!.textContent).toBe("2");
    expect(screen.getByPlaceholderText("Overall comment…")).toHaveProperty(
      "value",
      "so far so good",
    );
    expect(screen.queryByText(/No pending review/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Discard pending review" }).hasAttribute("disabled"),
    ).toBe(false);
  });

  it("with a pending review: lists each pending comment, path:line first then a snippet", () => {
    const review = makeReview({
      pending: { id: "PRR_1", body: "" },
      threads: [
        makeThread({
          path: "src/widget.ts",
          line: 3,
          comments: [makeComment({ id: "c1", pending: true, body: "**bold** point here" })],
        }),
        makeThread({
          id: "PRRT_2",
          path: "README.md",
          line: 9,
          comments: [makeComment({ id: "c2", pending: true, body: "a".repeat(100) })],
        }),
      ],
    });
    renderWithData(<ReviewBar />, { review });
    const list = screen.getByLabelText("Pending comments");
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    // File order then line: README.md sorts before src/widget.ts.
    expect(rows[0]?.textContent).toContain("README.md:9");
    expect(rows[1]?.textContent).toContain("src/widget.ts:3");
    // Markdown-stripped and truncated.
    expect(rows[1]?.textContent).toContain("bold point here");
    expect(rows[0]?.textContent?.length).toBeLessThan(120);
  });

  it("an anchor-less pending comment renders as an unclickable row, still counted", () => {
    const review = makeReview({
      pending: { id: "PRR_1", body: "" },
      threads: [
        makeThread({
          path: "README.md",
          line: null,
          originalLine: null,
          side: "RIGHT",
          comments: [makeComment({ id: "c1", pending: true, body: "stray" })],
        }),
      ],
    });
    renderWithData(<ReviewBar />, { review });
    // Counted in the header pill, matching pendingCommentCount.
    expect(document.querySelector("[data-pill]")!.textContent).toBe("1");
    const list = screen.getByLabelText("Pending comments");
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list.textContent).toContain("README.md (no line anchor)");
    expect(list.textContent).toContain("stray");
    // No button — nothing to jump to.
    expect(screen.queryByRole("button", { name: /README\.md/ })).toBeNull();
  });

  it("clicking a pending comment jumps to its file/line and closes the drawer", async () => {
    const review = makeReview({
      pending: { id: "PRR_1", body: "" },
      threads: [
        makeThread({
          path: "src/widget.ts",
          line: 3,
          side: "RIGHT",
          comments: [makeComment({ id: "c1", pending: true, body: "look here" })],
        }),
      ],
    });
    renderWithData(<ReviewBar />, { review });
    fireEvent.click(screen.getByRole("button", { name: /src\/widget\.ts:3/ }));
    expect(useUi.getState().drawerOpen).toBe(false);
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().flashLine).toBe("RIGHT:3");
  });

  it("clicking a pending comment exits folder view — the flash-scroll target only exists in single-file view", async () => {
    // Folder view: `dir` open with the comment's file inside it. A jump that
    // stayed in folder view (e.g. via `selectFile`) would leave DiffPane's
    // flash-scroll effect gated off (`file` is null in folder view) and
    // FolderDiff only scrolls section headers — the flash would never be
    // visible.
    resetUi({ drawerOpen: true, dir: "src", path: "src/widget.ts" });
    const review = makeReview({
      pending: { id: "PRR_1", body: "" },
      threads: [
        makeThread({
          path: "src/widget.ts",
          line: 3,
          side: "RIGHT",
          comments: [makeComment({ id: "c1", pending: true, body: "look here" })],
        }),
      ],
    });
    renderWithData(<ReviewBar />, { review });
    fireEvent.click(screen.getByRole("button", { name: /src\/widget\.ts:3/ }));
    expect(useUi.getState().dir).toBeNull();
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().flashLine).toBe("RIGHT:3");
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

  it.each(["GitHub", "Demo"])(
    "a failed review load on a %s change names its provider and disables submission entirely",
    async (providerName) => {
      // Submitting against unknown pending state could split a real pending
      // review — the bar must refuse, not degrade to an empty payload.
      resetUi({ drawerOpen: true, pr: { ...fixtureRef, providerName } });
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("gh exploded")));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      // The PR's session is loaded (its provider offers the bar); only the review read fails.
      client.setQueryData(sessionKey(fixtureRef), makeSession());
      render(
        <QueryClientProvider client={client}>
          <ReviewBar />
        </QueryClientProvider>,
      );
      await waitFor(() =>
        expect(
          screen.getByText(new RegExp(`Couldn't load review data from ${providerName}`)),
        ).toBeTruthy(),
      );
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    },
  );

  it("a failed submit surfaces a toast and re-enables the buttons", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/review") && (init?.method ?? "GET") === "GET") {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(pendingReview()),
          });
        }
        return Promise.resolve({
          ok: false,
          json: () => Promise.resolve({ error: "review already submitted" }),
        });
      }),
    );
    renderWithData(<ReviewBar />, { review: pendingReview() });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false),
    );
    expect(useUi.getState().toast?.message).toMatch(/Submit failed: review already submitted/);
  });

  it("marks offline-outbox comments in the pending list with the pending-sync chip", () => {
    renderWithData(<ReviewBar />, {
      review: makeReview({
        threads: [
          makeThread({
            comments: [makeComment({ pending: true })],
          }),
          makeThread({
            id: "local:abc",
            path: "src/offline.ts",
            comments: [
              makeComment({
                id: "local:abc",
                body: "queued while offline",
                pending: true,
                local: true,
                url: null,
              }),
            ],
          }),
        ],
      }),
    });
    // Both count as pending, but only the outbox one carries the chip.
    expect(document.querySelector("[data-pill]")!.textContent).toBe("2");
    const items = screen.getAllByRole("listitem");
    const localItem = items.find((item) => item.textContent?.includes("src/offline.ts"))!;
    expect(localItem.querySelector("[data-local-chip]")?.textContent).toContain("pending sync");
    const syncedItem = items.find((item) => item.textContent?.includes("src/widget.ts"))!;
    expect(syncedItem.querySelector("[data-local-chip]")).toBeNull();
  });

  it("offers no Edit/Delete when the viewer isn't allowed to touch the comment", () => {
    renderWithData(<ReviewBar />, { review: pendingReview() });
    expect(screen.queryByText("Edit")).toBeNull();
    expect(screen.queryByText("Delete")).toBeNull();
  });

  it("Edit expands the row into the full-body editor; Save PATCHes review/comments with the new body", async () => {
    const fetchSpy = stubReviewFetch();
    renderOnSharedClient(
      makeReview({
        threads: [
          makeThread({
            path: "src/widget.ts",
            line: 3,
            comments: [
              makeComment({
                id: "c1",
                pending: true,
                body: "look here",
                viewerCanUpdate: true,
              }),
            ],
          }),
        ],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    // The snippet view is gone; the editor shows the full body.
    expect(document.querySelector("[data-pending-snippet]")).toBeNull();
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-pending-item] textarea");
    expect(textarea?.value).toBe("look here");
    fireEvent.change(textarea!, { target: { value: "sharper wording" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/comments"),
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ id: "c1", body: "sharper wording" }),
        }),
      ),
    );
    // The row collapses back to its snippet view once the save lands.
    await waitFor(() => expect(screen.queryByText("Save")).toBeNull());
  });

  it("pressing Enter on Edit button opens editor and does not close drawer or jump", () => {
    renderOnSharedClient(
      makeReview({
        threads: [
          makeThread({
            path: "src/widget.ts",
            line: 3,
            comments: [
              makeComment({
                id: "c1",
                pending: true,
                body: "look here",
                viewerCanUpdate: true,
              }),
            ],
          }),
        ],
      }),
    );
    const editBtn = screen.getByRole("button", { name: "Edit" });
    fireEvent.keyDown(editBtn, { key: "Enter" });
    fireEvent.click(editBtn);
    expect(useUi.getState().drawerOpen).toBe(true);
    expect(document.querySelector("[data-pending-item] textarea")).toBeTruthy();
  });

  // `updateComment` used to be void, and this row's editor closed
  // unconditionally on Save (`.finally(() => setEditing(false))`) — a failed
  // PATCH discarded the revised body regardless of outcome. The SAME pending
  // comment renders in the diff card's `ThreadComment` too (see
  // "DiffPane comment editing" > "a failed PATCH keeps..."); both must behave
  // identically since they share `editCommentKey`.
  it("a failed Save keeps the editor open with the revised body intact", async () => {
    const fetchSpy = vi.fn(() =>
      Promise.resolve({ ok: false, json: () => Promise.resolve({ error: "kaboom" }) }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    renderOnSharedClient(
      makeReview({
        threads: [
          makeThread({
            path: "src/widget.ts",
            line: 3,
            comments: [
              makeComment({ id: "c1", pending: true, body: "look here", viewerCanUpdate: true }),
            ],
          }),
        ],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-pending-item] textarea")!;
    fireEvent.change(textarea, { target: { value: "a paragraph of careful feedback" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/Edit failed/i));
    // Still editing, and the revised text is still there — not discarded.
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(textarea.value).toBe("a paragraph of careful feedback");
  });

  it("cancelling an edit restores the row without any request", () => {
    const fetchSpy = stubReviewFetch();
    renderWithData(<ReviewBar />, {
      review: makeReview({
        threads: [
          makeThread({
            comments: [
              makeComment({ id: "c1", pending: true, body: "look here", viewerCanUpdate: true }),
            ],
          }),
        ],
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("look here")).toBeTruthy();
    expectNoMutations(fetchSpy);
  });

  it("Delete asks twice — the menu item arms, the confirming click DELETEs review/comments", async () => {
    const fetchSpy = stubReviewFetch();
    renderOnSharedClient(
      makeReview({
        threads: [
          makeThread({
            comments: [
              makeComment({ id: "c1", pending: true, body: "look here", viewerCanDelete: true }),
            ],
          }),
        ],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expectNoMutations(fetchSpy);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/comments"),
        expect.objectContaining({ method: "DELETE", body: JSON.stringify({ id: "c1" }) }),
      ),
    );
  });

  it("deleting the last pending comment updates the count/empty state", async () => {
    // `stubReviewFetch`'s response is the empty review — no pending comments.
    stubReviewFetch();
    renderOnSharedClient(
      makeReview({
        threads: [
          makeThread({
            comments: [
              makeComment({ id: "c1", pending: true, body: "look here", viewerCanDelete: true }),
            ],
          }),
        ],
      }),
    );
    expect(document.querySelector("[data-pill]")!.textContent).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.getByText(/No pending review/)).toBeTruthy());
    expect(document.querySelector("[data-pill]")).toBeNull();
  });

  it("a local (offline-outbox) pending comment edits/deletes through the same id-transparent actions", async () => {
    const fetchSpy = stubReviewFetch();
    const review = makeReview({
      threads: [
        makeThread({
          id: "local:thread",
          path: "src/offline.ts",
          comments: [
            makeComment({
              id: "local:abc",
              pending: true,
              local: true,
              body: "queued while offline",
              viewerCanUpdate: true,
              viewerCanDelete: true,
            }),
          ],
        }),
      ],
    });
    // oxlint-disable-next-line typescript/no-misused-promises -- fetch mock returns the response promise
    fetchSpy.mockImplementation((_url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const payload =
        method === "PATCH"
          ? {
              ...review,
              receipt: { committed: 1, queued: true },
              threads: review.threads.map((thread) => ({
                ...thread,
                comments: thread.comments.map((comment) => ({
                  ...comment,
                  body: "amended offline",
                })),
              })),
            }
          : method === "DELETE"
            ? { ...makeReview(), receipt: { committed: 1, queued: true } }
            : (queryClient.getQueryData(reviewKey(fixtureRef)) ?? review);
      return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
    });
    renderOnSharedClient(review);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-pending-item] textarea");
    fireEvent.change(textarea!, { target: { value: "amended offline" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/comments"),
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ id: "local:abc", body: "amended offline" }),
        }),
      ),
    );
    await waitFor(() => expect(screen.getByText("amended offline")).toBeTruthy());
    fetchSpy.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/comments"),
        expect.objectContaining({
          method: "DELETE",
          body: JSON.stringify({ id: "local:abc" }),
        }),
      ),
    );
  });

  it("clicking Edit or an armed Delete does not also jump the row (stopPropagation)", async () => {
    const review = makeReview({
      threads: [
        makeThread({
          path: "src/widget.ts",
          line: 3,
          side: "RIGHT",
          comments: [
            makeComment({
              id: "c1",
              pending: true,
              body: "look here",
              viewerCanUpdate: true,
              viewerCanDelete: true,
            }),
          ],
        }),
      ],
    });
    renderWithData(<ReviewBar />, { review });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(useUi.getState().drawerOpen).toBe(true);
    expect(useUi.getState().path).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(useUi.getState().drawerOpen).toBe(true);
    expect(useUi.getState().path).toBeNull();
  });

  it("Save is single-flight: a fast double-click only sends one PATCH", async () => {
    const fetchSpy = stubReviewFetch();
    renderOnSharedClient(
      makeReview({
        threads: [
          makeThread({
            comments: [
              makeComment({ id: "c1", pending: true, body: "look here", viewerCanUpdate: true }),
            ],
          }),
        ],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-pending-item] textarea");
    fireEvent.change(textarea!, { target: { value: "sharper wording" } });
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expectMutationCount(fetchSpy, "PATCH", 1));
    // Give any stray second call a chance to have fired before asserting it didn't.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expectMutationCount(fetchSpy, "PATCH", 1);
  });

  it("Delete confirm is single-flight: a fast double-click only sends one DELETE", async () => {
    const fetchSpy = stubReviewFetch();
    renderOnSharedClient(
      makeReview({
        threads: [
          makeThread({
            comments: [
              makeComment({ id: "c1", pending: true, body: "look here", viewerCanDelete: true }),
            ],
          }),
        ],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const confirm = screen.getByRole("button", { name: "Delete" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expectMutationCount(fetchSpy, "DELETE", 1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expectMutationCount(fetchSpy, "DELETE", 1);
  });

  it("a rapid double-click on Approve submits the review exactly once", async () => {
    // The duplicate here would post a SECOND review to GitHub — the least
    // recoverable of all the duplicates, and the reason the guard is at the
    // action layer rather than only in this component's `busy` flag.
    // Typed by URL so the call-log assertions below can read it.
    const spy = vi.fn<(url: string) => Promise<never>>(() => new Promise(() => {}));
    vi.stubGlobal("fetch", spy);
    renderWithData(<ReviewBar />, { review: pendingReview() });
    const approve = screen.getByRole("button", { name: "Approve" });
    fireEvent.click(approve);
    fireEvent.click(approve);
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Submitting…" })).toHaveLength(1),
    );
    expect(spy.mock.calls.filter(([url]) => url.includes("/review/submit"))).toHaveLength(1);
  });

  it("shows a delete started on ANOTHER surface as pending on this row", async () => {
    // The drawer's Edit/Delete used to be guarded by a component-local ref,
    // which could only ever speak for its own button — the same pending comment
    // is also rendered (and deletable) in the diff view's thread card. Keyed in
    // the shared registry, a delete issued anywhere shows up everywhere it can
    // be issued from, which is what actually prevents the second request.
    const spy = vi.fn<(url: string) => Promise<never>>(() => new Promise(() => {}));
    vi.stubGlobal("fetch", spy);
    const review = makeReview({
      threads: [
        makeThread({
          comments: [
            makeComment({ id: "c1", pending: true, body: "look here", viewerCanDelete: true }),
          ],
        }),
      ],
    });
    // Issued from outside this component, before it even renders.
    void deleteComment("c1");
    renderOnSharedClient(review);
    const deleting = await screen.findByRole("button", { name: "Deleting…" });
    expect(deleting.hasAttribute("disabled")).toBe(true);
    expect(spy.mock.calls.filter(([url]) => url.includes("/review/comments"))).toHaveLength(1);
  });

  it("offers Copy link and Copy markdown on synced pending comments in the drawer, and shows Saving… when an edit is in flight elsewhere", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const spy = vi.fn<(url: string) => Promise<never>>(() => new Promise(() => {}));
    vi.stubGlobal("fetch", spy);
    try {
      const review = makeReview({
        threads: [
          makeThread({
            comments: [
              makeComment({
                id: "c_pend",
                pending: true,
                body: "nit: `const` here",
                url: "https://github.com/octo/purr/pull/7#discussion_r42",
                viewerCanUpdate: true,
              }),
            ],
          }),
        ],
      });
      renderOnSharedClient(review);

      fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy link" }));
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith(
          "https://github.com/octo/purr/pull/7#discussion_r42",
        ),
      );

      fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy markdown" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("nit: `const` here"));

      void actions.updateComment("c_pend", "updated from diff pane");
      const savingBtn = await screen.findByRole("button", { name: "Saving…" });
      expect(savingBtn.hasAttribute("disabled")).toBe(true);
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  /** The drawer on a tab a link opened by its locator alone, its PR's pending review cached. */
  const renderOpening = (): ReturnType<typeof stubReviewFetch> => {
    const fetchSpy = stubReviewFetch();
    resetUi({
      drawerOpen: true,
      pr: { locator: fixtureRef.locator },
      tabs: [{ locator: fixtureRef.locator }],
    });
    queryClient.setQueryData(reviewKey(fixtureRef), pendingReview());
    // The provider's column is known (the bar exists only where it offers pending reviews)
    // while the tab's own details are still to come.
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    render(
      <QueryClientProvider client={queryClient}>
        <ReviewBar />
      </QueryClientProvider>,
    );
    return fetchSpy;
  };
  const writesOf = (fetchSpy: ReturnType<typeof stubReviewFetch>) =>
    fetchSpy.mock.calls.filter(([, init]) => (init?.method ?? "GET") !== "GET");

  it("while the tab is opening, shows the saved overall comment read-only, and writes nothing", () => {
    const fetchSpy = renderOpening();
    expect(bodyComposer().value).toBe("so far so good");
    expect(bodyComposer().readOnly).toBe(true);
    expect(bodyComposer().getAttribute("aria-label")).toBe("Overall comment (Loading…)");
    expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(true);
    expect(
      screen.getByRole("button", { name: "Discard pending review" }).hasAttribute("disabled"),
    ).toBe(true);
    fireEvent.blur(bodyComposer());
    expect(writesOf(fetchSpy)).toEqual([]);
  });

  it("while the tab is opening, a restored draft can be edited but not sent", async () => {
    const fetchSpy = stubReviewFetch();
    const convoKey = conversationDraftKey();
    const lineKey = lineDraftKey("src/widget.ts", "RIGHT", 8);
    resetUi({
      drawerOpen: true,
      pr: { locator: fixtureRef.locator },
      tabs: [{ locator: fixtureRef.locator }],
      drafts: { [convoKey]: "Unposted conversation comment", [lineKey]: "Unposted line comment" },
    });
    queryClient.setQueryData(reviewKey(fixtureRef), pendingReview());
    // The provider's column is known (the bar exists only where it offers pending reviews)
    // while the tab's own details are still to come.
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    render(
      <QueryClientProvider client={queryClient}>
        <ReviewBar />
      </QueryClientProvider>,
    );
    const dialog = screen.getByRole("dialog", { name: "Review" });
    const editButtons = within(dialog).getAllByRole("button", { name: /^Edit draft on / });
    expect(editButtons).toHaveLength(2);
    for (const edit of editButtons) {
      fireEvent.click(edit);
      const card = dialog.querySelector<HTMLElement>(
        '[data-draft-editor], [data-comment-card][data-draft="true"]',
      )!;
      const editor = card.querySelector("textarea")!;
      expect(editor.readOnly).toBe(false);
      const send = within(card).getByRole("button", {
        name: /^(Comment|Add review comment|Start a review)$/,
      });
      expect(send.hasAttribute("disabled")).toBe(true);
      fireEvent.click(send);
      fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
      fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
      await new Promise((resolve) => setTimeout(resolve, 20));
      fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
    }
    expect(fetchSpy.mock.calls.filter(([, init]) => (init?.method ?? "GET") !== "GET")).toEqual([]);
    expect(useUi.getState().drafts[convoKey]).toBe("Unposted conversation comment");
    expect(useUi.getState().drafts[lineKey]).toBe("Unposted line comment");
  });

  it("a restored edit of a review the viewer cannot edit is kept to copy or discard, and saves nothing", async () => {
    const fetchSpy = stubReviewFetch();
    const key = editDraftKey("PRR_locked");
    resetUi({ drawerOpen: true, drafts: { [key]: "A revised summary" } });
    // The review is on the timeline, but its provider edits no submitted review.
    queryClient.setQueryData(reviewKey(fixtureRef), {
      ...pendingReview(),
      timeline: [
        {
          type: "review",
          id: "PRR_locked",
          at: "2026-12-01T00:00:00Z",
          actor: "octocat",
          state: "COMMENTED",
          body: "The summary",
          url: null,
          commentCount: 0,
          viewerCanUpdate: false,
        },
      ],
    });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    render(
      <QueryClientProvider client={queryClient}>
        <ReviewBar />
      </QueryClientProvider>,
    );
    const dialog = screen.getByRole("dialog", { name: "Review" });
    fireEvent.click(within(dialog).getByRole("button", { name: /^Edit draft on / }));
    const card = dialog.querySelector<HTMLElement>("[data-draft-editor]")!;
    expect(card.querySelector("textarea")?.value).toBe("A revised summary");
    expect(card.querySelector("[data-draft-locked]")).not.toBeNull();
    const save = within(card).getByRole("button", { name: "Save" });
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(card.querySelector("textarea")!, { key: "Enter", metaKey: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchSpy.mock.calls.filter(([, init]) => (init?.method ?? "GET") !== "GET")).toEqual([]);
    expect(useUi.getState().drafts[key]).toBe("A revised summary");
  });

  it("while the tab is opening, the submit shortcut keeps a restored edit draft whose comment is not in the review", async () => {
    const fetchSpy = stubReviewFetch();
    const key = editDraftKey("PRRC_gone");
    resetUi({
      drawerOpen: true,
      pr: { locator: fixtureRef.locator },
      tabs: [{ locator: fixtureRef.locator }],
      drafts: { [key]: "An edit to a comment this review does not hold" },
    });
    // Offline, so the draft is listed though the review cannot vouch for its comment.
    queryClient.setQueryData(reviewKey(fixtureRef), { ...pendingReview(), offline: true });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    render(
      <QueryClientProvider client={queryClient}>
        <ReviewBar />
      </QueryClientProvider>,
    );
    const dialog = screen.getByRole("dialog", { name: "Review" });
    fireEvent.click(within(dialog).getByRole("button", { name: /^Edit draft on / }));
    const editor = () => dialog.querySelector<HTMLTextAreaElement>("[data-draft-editor] textarea");
    expect(editor()?.value).toBe("An edit to a comment this review does not hold");
    fireEvent.keyDown(editor()!, { key: "Enter", metaKey: true });
    fireEvent.keyDown(editor()!, { key: "Enter", ctrlKey: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(editor()).not.toBeNull();
    expect(useUi.getState().drafts[key]).toBe("An edit to a comment this review does not hold");
    expect(fetchSpy.mock.calls.filter(([, init]) => (init?.method ?? "GET") !== "GET")).toEqual([]);
  });

  it("once the PR is described, the overall comment is editable, and clearing it saves an empty body", async () => {
    const fetchSpy = renderOpening();
    act(() => {
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
      adoptPrDetails(fixtureRef);
    });
    expect(bodyComposer().readOnly).toBe(false);
    expect(bodyComposer().value).toBe("so far so good");
    fireEvent.change(bodyComposer(), { target: { value: "" } });
    fireEvent.blur(bodyComposer());
    await waitFor(() =>
      expect(writesOf(fetchSpy).map(([url]) => url)).toEqual([
        expect.stringMatching(/\/review\/body\?op=/),
      ]),
    );
    expect(JSON.parse(String(writesOf(fetchSpy)[0]?.[1]?.body))).toEqual({ body: "" });
  });

  /**
   * The overall comment persists on blur, and that blur is SKIPPED while an
   * attachment is uploading (saving then would persist a literal
   * `![Uploading …]()`). The skipped save has to be replayed when the upload
   * settles — including when the drawer has closed and unmounted the textarea
   * in the meantime, which previously dropped the body on the floor entirely.
   */
  describe("body save across an attachment upload", () => {
    it("saves the swapped body even if the drawer closes mid-upload", async () => {
      const pending = deferredUpload();
      vi.spyOn(actions, "uploadAttachment").mockReturnValue(pending.promise);
      const setBody = vi.spyOn(actions, "setReviewBody").mockResolvedValue(undefined);
      renderWithData(<ReviewBar />, { review: pendingReview() });

      bodyComposer().value = "look at this ";
      bodyComposer().selectionStart = bodyComposer().value.length;
      bodyComposer().selectionEnd = bodyComposer().value.length;
      pastePngIntoBody();
      // Blur is skipped because an upload is in flight.
      fireEvent.blur(bodyComposer());
      expect(setBody).not.toHaveBeenCalled();

      // The user closes the drawer; the textarea unmounts.
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.queryByPlaceholderText("Overall comment…")).toBeNull();

      pending.resolve("https://x.test/a.png");
      await waitFor(() => {
        expect(setBody).toHaveBeenCalledWith(
          "look at this ![s.png](https://x.test/a.png)",
          expect.anything(),
          // The binding the paste began.
          expect.objectContaining({ pr: fixtureRef.locator }),
        );
      });
    });

    it("pins the save to the PR the body was written for", async () => {
      vi.spyOn(actions, "uploadAttachment").mockResolvedValue("https://x.test/a.png");
      const setBody = vi.spyOn(actions, "setReviewBody").mockResolvedValue(undefined);
      renderWithData(<ReviewBar />, { review: pendingReview() });
      pastePngIntoBody();
      await waitFor(() => expect(setBody).toHaveBeenCalled());
      // An explicit ref, not a late `activePr()` lookup that could have moved on.
      expect(setBody.mock.calls[0]?.[1]).toMatchObject({
        locator: fixtureRef.locator,
      });
    });

    it("does not persist an in-flight placeholder", async () => {
      const pending = deferredUpload();
      vi.spyOn(actions, "uploadAttachment").mockReturnValue(pending.promise);
      const setBody = vi.spyOn(actions, "setReviewBody").mockResolvedValue(undefined);
      renderWithData(<ReviewBar />, { review: pendingReview() });
      pastePngIntoBody();
      // Cleared here so a still-settling upload from an earlier test (uploads
      // are serialized process-wide) can't be mistaken for this one's saves.
      setBody.mockClear();
      fireEvent.blur(bodyComposer());
      // Nothing saved yet, and certainly nothing containing the placeholder.
      expect(setBody).not.toHaveBeenCalled();
      pending.resolve("https://x.test/a.png");
      await waitFor(() => expect(setBody).toHaveBeenCalled());
      for (const call of setBody.mock.calls) {
        expect(call[0]).not.toContain("Uploading");
      }
    });
  });

  describe("across PRs, open in both", () => {
    const other = { ...fixtureRef, locator: "L2", number: 77 };
    const line = lineDraftKey("src/a.ts", "RIGHT", 3);
    /** Both PRs' data cached and their drawers open, as going between them by link finds them. */
    const openBoth = (): void => {
      resetUi({
        pr: fixtureRef,
        drawerOpen: true,
        routeSettled: true,
        drafts: { [line]: "for the first" },
      });
      for (const ref of [fixtureRef, other]) {
        queryClient.setQueryData(sessionKey(ref), makeSession());
        queryClient.setQueryData(reviewKey(ref), makeReview());
      }
      stubReviewFetch();
      renderWithData(<ReviewBar />, { client: queryClient, review: makeReview() });
      act(() => openTab(other));
      act(() => useUi.setState({ drawerOpen: true, drafts: { [line]: "for the second" } }));
    };

    it("never shows one PR's draft editor in the other", async () => {
      openBoth();
      fireEvent.click(await screen.findByRole("button", { name: /^Edit draft/ }));
      const editor = await screen.findByDisplayValue<HTMLTextAreaElement>("for the second");
      editor.value = "for the second, typed on";
      act(() => openTab(fixtureRef));
      await waitFor(() => expect(screen.getByText("for the first")).toBeTruthy());
      expect(screen.queryByDisplayValue(/for the second/)).toBeNull();
      expect(useUi.getState().drafts[line]).toBe("for the first");
      expect(useUi.getState().stash[other.locator]?.drafts[line]).toBe("for the second, typed on");
    });

    it("keeps an overall comment typed in one PR out of the other, and has it on return", async () => {
      openBoth();
      const setBody = vi.spyOn(actions, "setReviewBody").mockResolvedValue(undefined);
      await waitFor(() => expect(bodyComposer()).toBeTruthy());
      bodyComposer().value = "about the second";
      act(() => openTab(fixtureRef));
      await waitFor(() => expect(bodyComposer().value).toBe(""));
      fireEvent.blur(bodyComposer());
      expect(setBody).not.toHaveBeenCalled();
      expect(useUi.getState().drafts[reviewBodyDraftKey(null)]).toBeUndefined();
      act(() => openTab(other));
      await waitFor(() => expect(bodyComposer().value).toBe("about the second"));
    });

    it("keeps no unsaved copy of an overall comment its blur already saved", async () => {
      openBoth();
      const setBody = vi.spyOn(actions, "setReviewBody").mockResolvedValue(undefined);
      await waitFor(() => expect(bodyComposer()).toBeTruthy());
      bodyComposer().value = "about the second";
      fireEvent.blur(bodyComposer());
      expect(setBody).toHaveBeenCalledWith("about the second", expect.objectContaining(other));
      act(() => openTab(fixtureRef));
      expect(useUi.getState().stash[other.locator]?.drafts).toEqual({ [line]: "for the second" });
    });
  });

  describe("an upload into the overall comment, left for another PR and come back to", () => {
    const other = { ...fixtureRef, locator: "L2", number: 77 };
    const link = "![s.png](https://x.test/a.png)";
    const FINISHING = /An upload is finishing/;
    const actionsDisabled = (): boolean[] =>
      ["Comment", "Discard pending review"].map(
        (name) => screen.getByRole<HTMLButtonElement>("button", { name }).disabled,
      );
    const typeAtEnd = (text: string): void => {
      bodyComposer().value = text;
      bodyComposer().selectionStart = text.length;
      bodyComposer().selectionEnd = text.length;
    };
    const go = async (to: typeof fixtureRef): Promise<void> => {
      act(() => openTab(to));
      act(() => useUi.setState({ drawerOpen: true }));
      await waitFor(() => expect(bodyComposer()).toBeTruthy());
    };
    /** The drawer with `files` pasted after "look ", their uploads the test's to settle. */
    const startUploads = (files = 1) => {
      resetUi({ pr: fixtureRef, drawerOpen: true, routeSettled: true });
      for (const ref of [fixtureRef, other]) {
        queryClient.setQueryData(sessionKey(ref), makeSession());
        queryClient.setQueryData(reviewKey(ref), pendingReview());
      }
      stubReviewFetch();
      const uploads = Array.from({ length: files }, () => Promise.withResolvers<string>());
      const upload = vi.spyOn(actions, "uploadAttachment");
      for (const { promise } of uploads) upload.mockReturnValueOnce(promise);
      const setBody = vi.spyOn(actions, "setReviewBody").mockResolvedValue(undefined);
      renderWithData(<ReviewBar />, { client: queryClient, review: pendingReview() });
      typeAtEnd("look ");
      for (const _ of uploads) pastePngIntoBody();
      const land = (index = 0): Promise<void> =>
        act(async () => uploads[index]!.resolve("https://x.test/a.png"));
      const fail = (index = 0): Promise<void> =>
        act(async () => uploads[index]!.reject(new Error("boom")));
      return { setBody, land, fail };
    };
    /** Goes to the other PR and comes back with the upload still out. */
    const leaveAndReturn = async (files = 1) => {
      const started = startUploads(files);
      await go(other);
      await go(fixtureRef);
      return started;
    };

    it("is read-only and says why, and holds Submit and Discard, until it settles", async () => {
      const { setBody, land } = await leaveAndReturn();
      expect(bodyComposer().readOnly).toBe(true);
      expect(bodyComposer().value).toMatch(/^look /);
      expect(screen.getByRole("textbox", { name: /upload is finishing/ })).toBe(bodyComposer());
      expect(screen.getByText(FINISHING).closest('[role="status"]')).not.toBeNull();
      expect(actionsDisabled()).toEqual([true, true]);
      const before = bodyComposer().value;
      pastePngIntoBody();
      fireEvent.blur(bodyComposer());
      expect(bodyComposer().value).toBe(before);
      expect(actions.uploadAttachment).toHaveBeenCalledTimes(1);
      expect(setBody).not.toHaveBeenCalled();
      await land();
      await waitFor(() => expect(bodyComposer().readOnly).toBe(false));
      expect(screen.queryByText(FINISHING)).toBeNull();
      expect(actionsDisabled()).toEqual([false, false]);
    });

    it("then shows the text with its link, saved once, and can be edited", async () => {
      const { setBody, land } = await leaveAndReturn();
      const box = bodyComposer();
      await land();
      await waitFor(() => expect(bodyComposer().readOnly).toBe(false));
      expect(bodyComposer()).toBe(box);
      expect(box.value).toBe(`look ${link}`);
      expect(setBody.mock.calls.map(([body]) => body)).toEqual([`look ${link}`]);
      typeAtEnd("look again");
      fireEvent.blur(box);
      expect(setBody).toHaveBeenLastCalledWith("look again", expect.objectContaining(fixtureRef));
      expect(box.value).toBe("look again");
    });

    it("shows the text also when its saving and the end of the wait show at once", async () => {
      startUploads(0);
      const out = Promise.withResolvers<void>();
      act(() => void runQueued(reviewBodyUploadKey(other), () => out.promise));
      await go(other);
      expect(bodyComposer().readOnly).toBe(true);
      act(() => {
        saveDraftFor(other, reviewBodyDraftKey(null), `look ${link}`);
        resetInflight();
      });
      expect(bodyComposer().readOnly).toBe(false);
      expect(bodyComposer().value).toBe(`look ${link}`);
      out.resolve();
    });

    it("then shows the typed text without a placeholder when it fails", async () => {
      const { setBody, fail } = await leaveAndReturn();
      await fail();
      await waitFor(() => expect(bodyComposer().readOnly).toBe(false));
      expect(bodyComposer().value).toBe("look ");
      expect(setBody.mock.calls.map(([body]) => body)).toEqual(["look "]);
      expect(actionsDisabled()).toEqual([false, false]);
    });

    it("waits for both of two files, and saves once with both links", async () => {
      const { setBody, land } = await leaveAndReturn(2);
      await land(0);
      await waitFor(() => expect(bodyComposer().value).toContain(link));
      expect(bodyComposer().readOnly).toBe(true);
      expect(actionsDisabled()).toEqual([true, true]);
      expect(setBody).not.toHaveBeenCalled();
      await land(1);
      await waitFor(() => expect(bodyComposer().readOnly).toBe(false));
      expect(bodyComposer().value).toBe(`look ${link}${link}`);
      expect(setBody.mock.calls.map(([body]) => body)).toEqual([`look ${link}${link}`]);
    });

    it("leaves the other PR's drawer as it is", async () => {
      const { land } = startUploads();
      await go(other);
      expect(bodyComposer().value).toBe("so far so good");
      expect(bodyComposer().readOnly).toBe(false);
      expect(actionsDisabled()).toEqual([false, false]);
      typeAtEnd("about the other");
      await land();
      expect(bodyComposer().value).toBe("about the other");
      expect(screen.queryByText(FINISHING)).toBeNull();
    });

    it("holds nothing once it settles after its PR's tab closed", async () => {
      const { fail } = startUploads();
      await go(other);
      act(() => closeTab(fixtureRef));
      expect(isInflight(reviewBodyUploadKey(fixtureRef))).toBe(true);
      await fail();
      await waitFor(() => expect(isInflight(reviewBodyUploadKey(fixtureRef))).toBe(false));
    });

    it("stays editable while its drawer stays open", async () => {
      const { setBody, land } = startUploads();
      expect(bodyComposer().readOnly).toBe(false);
      expect(screen.queryByText(FINISHING)).toBeNull();
      expect(actionsDisabled()).toEqual([true, true]);
      bodyComposer().value += " and on";
      await land();
      await waitFor(() => expect(actionsDisabled()).toEqual([false, false]));
      expect(bodyComposer().value).toBe(`look ${link} and on`);
      expect(setBody.mock.calls.map(([body]) => body)).toEqual([`look ${link} and on`]);
      // Saved: leaving keeps no unsaved copy of it.
      await go(other);
      expect(useUi.getState().stash[fixtureRef.locator]?.drafts).toEqual({});
    });

    describe("in a drawer closed and opened again on its PR", () => {
      const toggle = (drawerOpen: boolean): void => act(() => useUi.setState({ drawerOpen }));
      const bodies = (setBody: ReturnType<typeof startUploads>["setBody"]) =>
        setBody.mock.calls.map(([body]) => body);

      it.each([true, false])(
        "waits with the typed text, then shows what is saved (uploaded: %s)",
        async (uploaded) => {
          const { setBody, land, fail } = startUploads();
          bodyComposer().value += " and on";
          toggle(false);
          toggle(true);
          expect(bodyComposer().readOnly).toBe(true);
          expect(bodyComposer().value).toMatch(/^look .* and on$/);
          expect(screen.getByText(FINISHING)).toBeTruthy();
          expect(actionsDisabled()).toEqual([true, true]);
          await (uploaded ? land() : fail());
          await waitFor(() => expect(bodyComposer().readOnly).toBe(false));
          const text = `look ${uploaded ? link : ""} and on`;
          expect(bodyComposer().value).toBe(text);
          expect(bodies(setBody)).toEqual([text]);
          expect(actionsDisabled()).toEqual([false, false]);
          // The box is the reader's again: the next file is this drawer's own.
          vi.mocked(actions.uploadAttachment).mockReturnValueOnce(new Promise(() => {}));
          pastePngIntoBody();
          expect(bodyComposer().value).toContain("Uploading");
          expect(bodyComposer().readOnly).toBe(false);
        },
      );

      it("waits again when closed while it waits", async () => {
        const { setBody, land } = startUploads();
        toggle(false);
        toggle(true);
        toggle(false);
        toggle(true);
        expect(bodyComposer().readOnly).toBe(true);
        expect(bodyComposer().value).toMatch(/^look /);
        toggle(false);
        await land();
        await waitFor(() => expect(isInflight(reviewBodyUploadKey(fixtureRef))).toBe(false));
        toggle(true);
        expect(bodyComposer().readOnly).toBe(false);
        expect(bodyComposer().value).toBe(`look ${link}`);
        expect(bodies(setBody)).toEqual([`look ${link}`]);
      });

      it("also waits after going to the other PR and back", async () => {
        const { setBody, land } = startUploads();
        toggle(false);
        toggle(true);
        await go(other);
        await go(fixtureRef);
        expect(bodyComposer().readOnly).toBe(true);
        expect(bodyComposer().value).toMatch(/^look /);
        await land();
        await waitFor(() => expect(bodyComposer().readOnly).toBe(false));
        expect(bodyComposer().value).toBe(`look ${link}`);
        expect(bodies(setBody)).toEqual([`look ${link}`]);
      });

      it("waits for both of two files, and saves once", async () => {
        const { setBody, land, fail } = startUploads(2);
        toggle(false);
        await land(0);
        toggle(true);
        expect(bodyComposer().readOnly).toBe(true);
        expect(bodyComposer().value).toContain(link);
        expect(setBody).not.toHaveBeenCalled();
        await fail(1);
        await waitFor(() => expect(bodyComposer().readOnly).toBe(false));
        expect(bodyComposer().value).toBe(`look ${link}`);
        expect(bodies(setBody)).toEqual([`look ${link}`]);
      });

      it("keeps the text when saving it fails", async () => {
        const { setBody, land } = startUploads();
        setBody.mockRestore();
        vi.stubGlobal(
          "fetch",
          vi.fn((_url: string, init?: RequestInit) =>
            Promise.resolve(
              new Response(
                JSON.stringify(init?.method === "POST" ? { error: "no" } : pendingReview()),
                {
                  status: init?.method === "POST" ? 400 : 200,
                  headers: { "content-type": "application/json" },
                },
              ),
            ),
          ),
        );
        toggle(false);
        toggle(true);
        await land();
        await waitFor(() =>
          expect(useUi.getState().toast?.message).toMatch(/Saving the review body failed/),
        );
        await waitFor(() => expect(bodyComposer().readOnly).toBe(false));
        expect(bodyComposer().value).toBe(`look ${link}`);
        toggle(false);
        toggle(true);
        expect(bodyComposer().value).toBe(`look ${link}`);
      });

      it("saves the text as emptied before closing", async () => {
        const { setBody, land } = startUploads();
        bodyComposer().value = "";
        toggle(false);
        toggle(true);
        await land();
        await waitFor(() => expect(bodies(setBody)).toEqual([""]));
      });
    });

    it("ignores a refused file: nothing is uploading", () => {
      startUploads(0);
      const file = new File(["x"], "a.exe", { type: "application/x-msdownload" });
      fireEvent.paste(bodyComposer(), { clipboardData: { files: [file], types: ["Files"] } });
      expect(actionsDisabled()).toEqual([false, false]);
    });
  });

  describe("across identities", () => {
    let uninstall: (() => void) | undefined;
    afterEach(() => uninstall?.());

    /** Seeds `identityKey` as the PR's acting identity. */
    const actAs = (identityKey: string): void => {
      queryClient.setQueryData(actingKey(fixtureRef), answer(identityKey));
    };
    const switchTo = async (identityKey: string): Promise<void> => {
      await act(async () => {
        queryClient.setQueryData(
          actingKey(fixtureRef),
          adoptActing(fixtureRef, answer(identityKey)),
        );
      });
    };

    it("keeps one identity's edit and pending-thread reply drafts while another identity acts", async () => {
      resetUi({
        pr: fixtureRef,
        drawerOpen: false,
        routeSettled: true,
        drafts: { "edit|c1": "unsent correction", "reply|t1": "unsent reply" },
      });
      uninstall = installPrScope();
      actAs("A");
      const forA = makeReview({
        threads: [
          makeThread({ comments: [makeComment({ id: "c1", viewerCanUpdate: true })] }),
          makeThread({ id: "t1", comments: [makeComment({ id: "p1", pending: true })] }),
        ],
      });
      // B can read the comment but not edit it, and cannot see A's pending thread.
      const forB = makeReview({
        threads: [makeThread({ comments: [makeComment({ id: "c1", viewerCanUpdate: false })] })],
      });
      const shownTo = (identityKey: string): Promise<void> =>
        waitFor(() =>
          expect(screen.getByTestId("acting").getAttribute("data-identity")).toBe(identityKey),
        );
      renderWithData(<ActingReview views={{ A: forA, B: forB }} />, { client: queryClient });
      await waitFor(() => expect(useUi.getState().draftMeta["edit|c1"]?.owner).toBe("A"));
      expect(useUi.getState().draftMeta["reply|t1"]?.owner).toBe("A");

      await switchTo("B");
      await shownTo("B");
      expect(useUi.getState().drafts["edit|c1"]).toBe("unsent correction");
      expect(useUi.getState().drafts["reply|t1"]).toBe("unsent reply");

      // Back as A, both are listed as A's unsent drafts again.
      await switchTo("A");
      await shownTo("A");
      act(() => useUi.setState({ drawerOpen: true }));
      const list = await screen.findByRole("list", { name: "Unsent draft list" });
      expect(within(list).getByText(/unsent correction/)).toBeTruthy();
      expect(within(list).getByText(/unsent reply/)).toBeTruthy();
    });

    it("never deletes a draft with no recorded identity because the acting identity cannot reach its target", async () => {
      resetUi({
        pr: fixtureRef,
        drawerOpen: false,
        routeSettled: true,
        drafts: { "edit|c1": "older correction" },
      });
      uninstall = installPrScope();
      actAs("B");
      renderWithData(
        withReview(
          makeReview({
            threads: [
              makeThread({ comments: [makeComment({ id: "c1", viewerCanUpdate: false })] }),
            ],
          }),
        ),
        { client: queryClient },
      );
      await act(async () => {});
      expect(useUi.getState().drafts["edit|c1"]).toBe("older correction");
      expect(useUi.getState().draftMeta["edit|c1"]).toBeUndefined();
    });

    it("keeps the acting identity's own edit draft once its comment can no longer be edited, to copy or discard", async () => {
      resetUi({
        pr: fixtureRef,
        drawerOpen: true,
        routeSettled: true,
        drafts: { "edit|c1": "my unsent correction" },
        draftMeta: { "edit|c1": { owner: "A" } },
      });
      uninstall = installPrScope();
      actAs("A");
      renderWithData(
        withReview(
          makeReview({
            threads: [
              makeThread({ comments: [makeComment({ id: "c1", viewerCanUpdate: false })] }),
            ],
          }),
        ),
        { client: queryClient },
      );
      const list = await screen.findByRole("list", { name: "Unsent draft list" });
      expect(within(list).getByText(/my unsent correction/)).toBeTruthy();
      await act(async () => {});
      expect(useUi.getState().drafts["edit|c1"]).toBe("my unsent correction");
    });

    it("still drops the acting identity's drafts once their comment and thread are deleted", async () => {
      resetUi({
        pr: fixtureRef,
        drawerOpen: false,
        routeSettled: true,
        drafts: { "edit|c1": "unsent correction", "reply|t1": "unsent reply" },
      });
      uninstall = installPrScope();
      actAs("A");
      const forA = makeReview({
        threads: [
          makeThread({ id: "t1", comments: [makeComment({ id: "c1", viewerCanUpdate: true })] }),
        ],
      });
      const view = renderWithData(withReview(forA), { client: queryClient });
      await waitFor(() => expect(useUi.getState().draftMeta["edit|c1"]?.owner).toBe("A"));
      await act(async () => view.rerender(withReview(makeReview())));
      expect(useUi.getState().drafts["edit|c1"]).toBeUndefined();
      expect(useUi.getState().drafts["reply|t1"]).toBeUndefined();
    });

    describe("an edit refused while its queued comment is being posted", () => {
      beforeEach(() => {
        resetUi({ pr: fixtureRef, drawerOpen: true, routeSettled: true });
        uninstall = installPrScope();
        actAs("A");
      });

      it("survives the swap to the posted comment in the unsent-drafts list, with Copy and Discard", async () => {
        outboxServer(refused);
        const view = renderWithData(withReview(queued), { client: queryClient });
        await editAndSave("a correction");

        await act(async () => view.rerender(withReview(posted)));
        const list = await screen.findByRole("list", { name: "Unsent draft list" });
        expect(within(list).getByText(/a correction/)).toBeTruthy();
        expect(within(list).getByText(/posted comment/)).toBeTruthy();
        expect(within(list).queryByRole("button", { name: /^Edit draft/ })).toBeNull();
        expect(within(list).getByRole("button", { name: /^Copy draft/ })).toBeTruthy();

        fireEvent.click(within(list).getByRole("button", { name: /^Discard draft/ }));
        expect(useUi.getState().drafts["posting-edit|local:e1"]).toBeUndefined();
      });

      it("opens on the comment while it is still queued, and a save clears it", async () => {
        outboxServer(refused);
        renderWithData(withReview(queued), { client: queryClient });
        await editAndSave("a correction");
        const list = await screen.findByRole("list", { name: "Unsent draft list" });
        expect(within(list).getByText(/a correction/)).toBeTruthy();

        outboxServer(
          () =>
            new Response(JSON.stringify(queued), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        );
        act(() => actions.jumpToDraft(resolvedPostingEdit()));
        expect(useUi.getState().drafts["edit|local:e1"]).toBe("a correction");
        await expect(actions.updateComment("local:e1", "a correction")).resolves.toBe(true);
        expect(useUi.getState().drafts["posting-edit|local:e1"]).toBeUndefined();
      });
    });

    it("saves the body as the same identity when its upload succeeds", async () => {
      resetUi({ pr: fixtureRef, drawerOpen: true, routeSettled: true });
      uninstall = installPrScope();
      actAs("A");
      vi.spyOn(actions, "uploadAttachment").mockResolvedValue("https://x.test/a.png");
      const writes: unknown[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url.split("?")[0]!.endsWith("/review/body") && init?.method === "POST") {
            writes.push({
              ...(typeof init.body === "string" ? JSON.parse(init.body) : {}),
              revision: new Headers(init.headers).get("x-purr-account"),
            });
          }
          const payload = url.includes("/acting") ? answer("A") : makeReview();
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "x-purr-account": "rev-A", "content-type": "application/json" },
          });
        }),
      );
      renderWithData(<ReviewBar />, { client: queryClient, review: makeReview() });
      bodyComposer().value = "see ";
      bodyComposer().selectionStart = 4;
      bodyComposer().selectionEnd = 4;
      pastePngIntoBody();
      await waitFor(() => expect(writes).toHaveLength(1));
      expect(writes[0]).toEqual({ body: "see ![s.png](https://x.test/a.png)", revision: "rev-A" });
    });

    it("writes nothing when an upload is refused after the PR's identity moved", async () => {
      resetUi({ pr: fixtureRef, drawerOpen: true, routeSettled: true });
      uninstall = installPrScope();
      actAs("A");
      const pending = Promise.withResolvers<string>();
      vi.spyOn(actions, "uploadAttachment").mockReturnValue(pending.promise);
      const writes: unknown[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (url.split("?")[0]!.endsWith("/review/body") && init?.method === "POST") {
            writes.push(typeof init.body === "string" ? JSON.parse(init.body) : init.body);
          }
          const payload = url.includes("/acting")
            ? answer("B")
            : url.endsWith("/session")
              ? makeSession()
              : makeReview();
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "x-purr-account": "rev-B", "content-type": "application/json" },
          });
        }),
      );
      renderWithData(<ReviewBar />, {
        client: queryClient,
        review: makeReview({ pending: { id: "review-A", body: "A-only overall comment" } }),
      });
      pastePngIntoBody();
      await waitFor(() => expect(actions.uploadAttachment).toHaveBeenCalledTimes(1));
      fireEvent.blur(bodyComposer());
      act(() => useUi.setState({ drawerOpen: false }));
      await switchTo("B");
      const settled = vi.spyOn(actions, "setReviewBody");
      await act(async () => {
        pending.reject(new ApiError("The tab account changed", 409, "account-changed"));
      });
      await waitFor(() => expect(settled).toHaveBeenCalled());
      await act(async () => {
        await settled.mock.results[0]?.value;
      });
      expect(writes).toEqual([]);
    });

    it("keeps the body as its user's unsaved body when that user reauthenticates mid-upload", async () => {
      resetUi({ pr: fixtureRef, drawerOpen: true, routeSettled: true });
      uninstall = installPrScope();
      let current = answer("A");
      queryClient.setQueryData(actingKey(fixtureRef), current);
      const pending = Promise.withResolvers<string>();
      vi.spyOn(actions, "uploadAttachment").mockReturnValue(pending.promise);
      const writes = bodyServer(() => current);
      const review = makeReview({ pending: { id: "review-A", body: "previously saved" } });
      const view = renderWithData(withReview(review), { client: queryClient });
      await typePasteAndClose("newly typed analysis");
      current = { ...answer("A"), revision: "rev-A-reauthenticated" };
      await act(async () => {
        queryClient.setQueryData(actingKey(fixtureRef), adoptActing(fixtureRef, current));
      });
      const settled = vi.spyOn(actions, "setReviewBody");
      await act(async () => {
        pending.reject(new ApiError("The tab account changed", 409, "account-changed"));
      });
      await waitFor(() => expect(settled).toHaveBeenCalled());
      await act(async () => {
        await settled.mock.results[0]?.value;
      });
      // Re-authenticating ends the binding the paste began: nothing is sent under it.
      expect(writes).toEqual([]);
      await act(async () => view.rerender(withReview(review)));
      act(() => useUi.setState({ drawerOpen: true }));
      expect(bodyComposer().value).toBe("newly typed analysis");
    });

    it("keeps the body for its own user when another user acts as the upload settles", async () => {
      resetUi({ pr: fixtureRef, drawerOpen: true, routeSettled: true });
      uninstall = installPrScope();
      let current = answer("A");
      queryClient.setQueryData(actingKey(fixtureRef), current);
      const pending = Promise.withResolvers<string>();
      vi.spyOn(actions, "uploadAttachment").mockReturnValue(pending.promise);
      const writes = bodyServer(() => current);
      const review = makeReview({ pending: { id: "review-A", body: "previously saved" } });
      const view = renderWithData(withReview(review), { client: queryClient });
      await typePasteAndClose("newly typed analysis");
      current = answer("B");
      await switchTo("B");
      const settled = vi.spyOn(actions, "setReviewBody");
      await act(async () => {
        pending.reject(new ApiError("The tab account changed", 409, "account-changed"));
      });
      await waitFor(() => expect(settled).toHaveBeenCalled());
      await act(async () => {
        await settled.mock.results[0]?.value;
      });
      expect(writes).toEqual([]);

      // B is not offered A's text as its own body.
      act(() => useUi.setState({ drawerOpen: true }));
      expect(bodyComposer().value).toBe("previously saved");
      act(() => useUi.setState({ drawerOpen: false }));

      // Back as A, the drawer shows what A typed.
      current = answer("A");
      await switchTo("A");
      await act(async () => view.rerender(withReview(review)));
      act(() => useUi.setState({ drawerOpen: true }));
      expect(bodyComposer().value).toBe("newly typed analysis");
      expect(writes).toEqual([]);
    });
  });

  describe("self-review event blocking", () => {
    it("disables Approve and Request changes when viewer is author", () => {
      const session = makeSession({
        viewerLogin: "octocat",
        pr: {
          ...makeSession().pr,
          author: "octocat",
        },
      });
      renderWithData(<ReviewBar />, { session, review: pendingReview() });
      const approve = screen.getByRole("button", { name: "Approve" });
      const requestChanges = screen.getByRole("button", { name: "Request changes" });
      const comment = screen.getByRole("button", { name: "Comment" });

      expect(approve.hasAttribute("disabled")).toBe(true);
      expect(requestChanges.hasAttribute("disabled")).toBe(true);
      expect(comment.hasAttribute("disabled")).toBe(false);

      const wrap = approve.closest("[data-tooltip-disabled-wrap]");
      expect(wrap).toBeTruthy();
      fireEvent.focus(wrap!);
      expect(screen.getByRole("tooltip").textContent).toContain(
        "GitHub does not allow approving your own pull request",
      );
    });

    it("keeps all review events enabled when viewer is not author", () => {
      const session = makeSession({
        viewerLogin: "reviewer-bob",
        pr: {
          ...makeSession().pr,
          author: "octocat",
        },
      });
      renderWithData(<ReviewBar />, { session, review: pendingReview() });
      expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);
      expect(screen.getByRole("button", { name: "Request changes" }).hasAttribute("disabled")).toBe(
        false,
      );
      expect(screen.getByRole("button", { name: "Comment" }).hasAttribute("disabled")).toBe(false);
    });

    it("the self-review block still uses the tab's own login only", () => {
      // Characterization (spec §4: court counts every identity, write guards
      // do not). The author is another of your identities; the tab acts as
      // work, so GitHub accepts work's approval and nothing is blocked.
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      client.setQueryData(authKey(), makeAuth({ login: "octocat", you: ["octocat", "work"] }));
      const session = makeSession({
        viewerLogin: "work",
        pr: { ...makeSession().pr, author: "octocat" },
      });
      renderWithData(<ReviewBar />, { session, review: pendingReview(), client });
      expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);
      expect(screen.getByRole("button", { name: "Request changes" }).hasAttribute("disabled")).toBe(
        false,
      );
    });

    it("keeps all review events enabled when viewer is null (offline)", () => {
      const session = makeSession({
        viewerLogin: null,
        pr: {
          ...makeSession().pr,
          author: "octocat",
        },
      });
      renderWithData(<ReviewBar />, { session, review: pendingReview() });
      expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);
      expect(screen.getByRole("button", { name: "Request changes" }).hasAttribute("disabled")).toBe(
        false,
      );
      expect(screen.getByRole("button", { name: "Comment" }).hasAttribute("disabled")).toBe(false);
    });

    it("renders all three review verdict choices without pre-biasing Approve as btn-primary", () => {
      const session = makeSession({
        viewerLogin: "reviewer-bob",
        pr: { ...makeSession().pr, author: "octocat" },
      });
      renderWithData(<ReviewBar />, { session, review: pendingReview() });
      for (const name of ["Approve", "Comment", "Request changes"]) {
        expect(screen.getByRole("button", { name }).classList.contains("btn-primary")).toBe(false);
      }
    });

    it("locks verdict submission while a pending comment edit is open, then unlocks on Cancel", () => {
      const session = makeSession({
        viewerLogin: "reviewer-bob",
        pr: { ...makeSession().pr, author: "octocat" },
      });
      const review = makeReview({
        pending: { id: "PRR_1", body: "so far so good" },
        threads: [
          makeThread({
            comments: [makeComment({ id: "c1", pending: true, viewerCanUpdate: true })],
          }),
        ],
      });
      renderWithData(<ReviewBar />, { session, review });
      expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);

      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(true);
      expect(screen.getByRole("button", { name: "Comment" }).hasAttribute("disabled")).toBe(true);
      expect(screen.getByRole("button", { name: "Request changes" }).hasAttribute("disabled")).toBe(
        true,
      );

      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);
    });
  });

  it("drawer actions does not apply margin-left: auto to all buttons", () => {
    const raw = reviewBarRecipe.raw();
    expect(raw.drawerSubmitRow).toMatchObject({ justifyContent: "flex-end" });
    expect(raw.drawerActions).not.toHaveProperty("& button");
  });

  it("submit review popper constrains long pending-comment file paths without horizontal scroll", () => {
    const raw = reviewBarRecipe.raw();
    expect(raw.pendingList).toMatchObject({
      overflowY: "auto",
      overflowX: "hidden",
    });
    expect(raw.pendingList).not.toHaveProperty("overflow");
    expect(raw.pendingHead).toMatchObject({ minWidth: "[0]" });
    expect(raw.pendingLoc).toMatchObject({
      minWidth: "[0]",
      overflowWrap: "anywhere",
    });
  });
});

describe("ReviewBar acting identity", () => {
  beforeEach(() => {
    resetUi({ drawerOpen: true });
    acting.login = null;
  });
  afterEach(() => {
    acting.login = null;
    queryClient.clear();
  });

  it("titles the drawer with the identity the review is submitted as", () => {
    acting.login = "jane";
    renderWithData(<ReviewBar />);
    expect(screen.getByText("Submit review as @jane")).toBeTruthy();
  });

  it("titles the drawer plainly while signed out", () => {
    renderWithData(<ReviewBar />);
    expect(screen.getByText("Submit review")).toBeTruthy();
    expect(screen.queryByText(/Submit review as/)).toBeNull();
  });
});
