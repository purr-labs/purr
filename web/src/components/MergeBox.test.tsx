// The merge box in the DOM. `lib/mergeBox.test.ts` already covers what the view
// SAYS for every state; this file covers the things only a real render can prove:
// that step 1 sends nothing, that Confirm is a distinct element BELOW the editor,
// that the arming window swallows a fast second click, that a rapid double-click
// still issues exactly one request, and that the post-merge state renders off the
// poller's `prState`.
//
// jsdom does no layout, so the position rule of §3.1 ("Confirm never renders at
// the coordinates step 1 occupied") is asserted STRUCTURALLY — Confirm is a
// different element, inside the expanded editor, after the commit-title input in
// DOM order. That is the invariant the CSS then realises; a pixel assertion is
// simply not available here, and this test's doc says so rather than implying a
// stronger guarantee than it checks.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";

import { QueryClient } from "@tanstack/react-query";

import { MergeBox, MERGE_ARMING_MS } from "./MergeBox.tsx";
import { ConversationPane } from "./ConversationPane.tsx";
import { mergeBoxView } from "../lib/mergeBox.ts";
import { BYPASS_BUTTON, BYPASS_CHECKBOX, TARGET_CHANGED_NOTICE } from "../lib/mergeCopy.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import {
  clientOnOrigin,
  emptyReview,
  unchangedStatus,
  fixtureRef,
  makeChecksPayload,
  makeMergeBox,
  makeConnectivity,
  makeMergeOperation,
  mergeRead,
  makeSession,
  makeStatus,
  mergePrContext,
  renderWithData,
  resetUi,
  restingMergeUi,
  seedSession,
} from "../test/fixtures.tsx";
import { authOn, OTHER_HOST, readyHost, seedHosts, TEST_HOST } from "../test/hosts.ts";
import { queryClient } from "../queryClient.ts";
import {
  checksKey,
  mergeBoxKey,
  mergeOperationsKey,
  reviewKey,
  sessionKey,
  statusKey,
} from "../queries.ts";
import { useUi } from "../store.ts";
import { setPrDraft } from "../actions.ts";

const acting = vi.hoisted(() => ({ login: null as string | null }));
vi.mock("../queries/auth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queries/auth.ts")>()),
  useActingLogin: () => acting.login,
}));

import type {
  MergeBoxPayload,
  MergeOperationView,
  MergeReadPayload,
  PrRefPayload,
  StateAction,
} from "@purr/api-types";

/** The response a successful merge answers with. */
const mergedResponse = {
  checks: makeChecksPayload({
    prState: "MERGED",
    lifecycle: {
      merged: {
        by: "octocat",
        at: "2026-09-02T00:00:00Z",
        commitOid: "f".repeat(40),
        into: "main",
      },
      closedAt: "2026-09-02T00:00:00Z",
    },
  }),
  mergeCommitOid: "f".repeat(40),
  branchDeleted: false,
  operation: makeMergeOperation({ state: "merged" }),
};

/**
 * The fetch shape this file stubs. Held in a module-level handle rather than read
 * back off the global through `vi.mocked(fetch)`, so URL and body reads are typed
 * `string`/`RequestInit` and need no casts (the global's own signature is
 * `RequestInfo | URL`, which nothing here ever passes).
 */
type StubbedFetch = (url: string, init?: RequestInit) => Promise<unknown>;

let fetchSpy: ReturnType<typeof vi.fn<StubbedFetch>>;

/** Every `POST .../merge` the stub saw. The one number most tests assert on. */
const mergeCalls = (): Parameters<StubbedFetch>[] =>
  fetchSpy.mock.calls.filter(([url]) => url.endsWith("/merge"));

/** The JSON body of the first recorded merge request. */
const mergeRequestBody = (): Record<string, unknown> => {
  const body = mergeCalls()[0]?.[1]?.body;
  if (typeof body !== "string") throw new Error("expected a JSON string merge body");
  // oxlint-disable-next-line no-unsafe-type-assertion -- the stub recorded what the app itself sent
  return JSON.parse(body) as Record<string, unknown>;
};

const renderBox = (
  mergeBox: MergeBoxPayload = makeMergeBox(),
  extra: Parameters<typeof renderWithData>[1] = {},
): void => {
  // `actions.ts` reads the session off its own singleton client, so both need it.
  queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  renderWithData(<MergeBox />, { mergeBox, ...extra });
};

const startButton = (): HTMLElement => screen.getByRole("button", { name: /Squash and merge/ });
const confirmButton = (): HTMLElement | null =>
  document.querySelector<HTMLElement>("[data-merge-confirm]");

/**
 * Waits out the arming window on REAL timers, then waits for the re-render that flips
 * Confirm's `aria-disabled` to "false".
 *
 * Real timers deliberately, for every test that needs Confirm ARMED. React's scheduler
 * captures the real `setImmediate`, so under fake timers
 * `advanceTimersByTimeAsync(MERGE_ARMING_MS + 10)` fires the arming timeout but the
 * `armed: true` state commit still rides a real macrotask: a `fireEvent.click` on the
 * next line could land first, the click was refused, and the test failed for a reason
 * unrelated to what it checked (1 in 3 full-suite runs). Draining that reliably from
 * inside fake timers means fighting `waitFor`, which itself wants to advance them.
 * The window is 300ms — waiting it out costs a few hundred milliseconds per test and
 * removes the whole class of problem, which is the trade the real-timer cases further
 * down this file already make.
 *
 * The one test that asserts behaviour WITHIN the window keeps fake timers, because it
 * never needs the armed state at all.
 */
const armConfirm = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, MERGE_ARMING_MS + 20));
  await waitFor(() => expect(confirmButton()?.getAttribute("aria-disabled")).toBe("false"));
};

beforeEach(() => {
  resetUi();
  resetDismissStackForTests();
  fetchSpy = vi.fn<StubbedFetch>(() =>
    Promise.resolve({ ok: true, json: () => Promise.resolve(mergedResponse) }),
  );
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  queryClient.clear();
});

describe("step 1 sends nothing", () => {
  it("renders the split button with no Confirm at all until it is pressed", () => {
    renderBox();
    expect(startButton()).toBeTruthy();
    expect(confirmButton()).toBeNull();
  });

  it("expands the editor and issues NO request", () => {
    renderBox();
    fireEvent.click(startButton());
    expect(confirmButton()).not.toBeNull();
    expect(mergeCalls()).toHaveLength(0);
  });

  it("shows GitHub's default commit message, unedited", () => {
    renderBox();
    fireEvent.click(startButton());
    expect(document.querySelector<HTMLInputElement>("[data-merge-commit-title]")?.value).toBe(
      "Add widgets (#7)",
    );
    expect(document.querySelector<HTMLTextAreaElement>("[data-merge-commit-body]")?.value).toBe(
      "Co-authored-by: someone <s@s>",
    );
  });
});

describe("the layout that defeats a double-click (§3.1)", () => {
  it("makes Confirm a DIFFERENT element from step 1", () => {
    renderBox();
    fireEvent.click(startButton());
    expect(confirmButton()).not.toBe(startButton());
  });

  it("renders Confirm inside the expanded editor, after the commit title input", () => {
    // The structural form of the position rule: whatever the CSS does, Confirm is
    // downstream of the input in document order, so the second click of a
    // double-click at step 1's coordinates cannot be over it.
    renderBox();
    fireEvent.click(startButton());
    const expanded = document.querySelector("[data-merge-expanded]")!;
    expect(expanded.contains(confirmButton())).toBe(true);
    expect(expanded.contains(startButton())).toBe(false);
    const title = document.querySelector("[data-merge-commit-title]")!;
    // `DOCUMENT_POSITION_FOLLOWING` — Confirm comes after the input.
    expect(
      title.compareDocumentPosition(confirmButton()!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeGreaterThan(0);
  });

  it("puts Confirm LAST among the box's own buttons", () => {
    renderBox();
    fireEvent.click(startButton());
    const buttons = [...document.querySelectorAll<HTMLElement>("[data-merge-box] button")];
    const confirmIndex = buttons.indexOf(confirmButton()!);
    expect(confirmIndex).toBeGreaterThan(buttons.indexOf(startButton()));
  });
});

describe("the arming window (§3.1)", () => {
  it("ignores a Confirm click within the arming window", () => {
    vi.useFakeTimers();
    renderBox();
    fireEvent.click(startButton());
    // The belt-and-braces case: a touchpad reporting the second click of a
    // double-click after the layout shifted Confirm under the cursor.
    fireEvent.click(confirmButton()!);
    expect(mergeCalls()).toHaveLength(0);
    expect(confirmButton()?.getAttribute("aria-disabled")).toBe("true");
  });

  it("accepts a Confirm click once the window has passed", async () => {
    renderBox();
    fireEvent.click(startButton());
    await armConfirm();
    fireEvent.click(confirmButton()!);
    await waitFor(() => expect(mergeCalls()).toHaveLength(1));
  });

  it("issues exactly ONE request under a rapid double-click on Confirm", async () => {
    // Belt and braces to the belt and braces: even past the arming window, the
    // single-flight registry makes the second click ride the first promise (§3.2).
    renderBox();
    fireEvent.click(startButton());
    await armConfirm();
    const confirm = confirmButton()!;
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(mergeCalls()).toHaveLength(1));
    // Settle: a second request arriving after the first must still fail the test.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mergeCalls()).toHaveLength(1);
  });

  it("sends the head oid the box was computed for", async () => {
    renderBox(makeMergeBox({ headRefOid: "b".repeat(40) }));
    fireEvent.click(startButton());
    await armConfirm();
    fireEvent.click(confirmButton()!);
    await waitFor(() => expect(mergeRequestBody().expectedHeadOid).toBe("b".repeat(40)));
  });
});

describe("per-PR isolation of the box's own gesture (round-2 finding 1)", () => {
  /**
   * The box holds its whole gesture in component state: the typed subject, the
   * delete-branch tick, whether the editor is open, and the head oid it was opened
   * FOR. This pane is not remounted on a tab switch — only `PrDock` was keyed — so
   * all of that used to carry across, and the second PR's box opened pre-ticked,
   * pre-filled, and showing the head-moved notice because the FIRST PR's pinned oid
   * did not match. A Confirm there would have sent `deleteBranch: true` for a PR the
   * user never ticked it on.
   *
   * Renders `ConversationPane` rather than `MergeBox` directly, because the `key`
   * that fixes it lives at that boundary — testing `MergeBox` alone cannot see it.
   */
  const otherRef: PrRefPayload = {
    locator: "L3",
    repoPath: "octo/purr",
    repoName: "purr",
    repoOwner: "octo",
    number: 3,
  };

  const seedBoth = (client: QueryClient): void => {
    for (const [ref, head] of [
      [fixtureRef, "a".repeat(40)],
      [otherRef, "c".repeat(40)],
    ] as const) {
      client.setQueryData(sessionKey(ref), makeSession());
      client.setQueryData(reviewKey(ref), emptyReview);
      client.setQueryData(statusKey(ref), unchangedStatus);
      client.setQueryData(checksKey(ref), makeChecksPayload({ prState: "OPEN" }));
      client.setQueryData(mergeBoxKey(ref), mergeRead(makeMergeBox({ headRefOid: head })));
      queryClient.setQueryData(sessionKey(ref), makeSession());
    }
  };

  it("gives a switched-to PR a pristine box, not the previous PR's gesture", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedBoth(client);
    renderWithData(<ConversationPane />, { client });

    // On #7: open the editor, tick the checkbox, type a subject.
    fireEvent.click(startButton());
    fireEvent.click(screen.getByLabelText("Delete branch after merging"));
    fireEvent.change(document.querySelector("[data-merge-commit-title]")!, {
      target: { value: "#7's own subject" },
    });
    expect(document.querySelector("[data-merge-expanded]")).not.toBeNull();

    // Switch tabs.
    act(() => {
      useUi.setState({ pr: otherRef, tabs: [fixtureRef, otherRef] });
    });
    await waitFor(() => expect(document.querySelector("[data-merge-box]")).not.toBeNull());

    // #3's box is pristine: collapsed, unticked, and no stale-head notice (which
    // would otherwise fire because #7's pinned oid never matches #3's head).
    expect(document.querySelector("[data-merge-expanded]")).toBeNull();
    expect(confirmButton()).toBeNull();
    expect(screen.getByLabelText("Delete branch after merging")).toHaveProperty("checked", false);
    expect(document.querySelector("[data-merge-stale]")).toBeNull();

    // And opening #3's editor shows GitHub's default subject, not #7's text.
    fireEvent.click(startButton());
    expect(document.querySelector<HTMLInputElement>("[data-merge-commit-title]")?.value).toBe(
      "Add widgets (#7)",
    );
  });
});

describe("an empty commit title (finding 6)", () => {
  it("disarms Confirm, and re-arms it when a real title is typed", async () => {
    // A commit with a blank subject is one git will not let you write interactively,
    // and it renders as an empty row in every log and blame from then on. The server
    // refuses it too; this is the half that stops the user finding out only after
    // pressing Confirm on an irreversible action.
    //
    // Fake timers and an explicit advance past the arming window FIRST: without that
    // `aria-disabled` would read "true" for the WINDOW rather than for the empty
    // title, and both halves of this test would prove nothing.
    renderBox();
    fireEvent.click(startButton());
    await armConfirm();

    const title = document.querySelector("[data-merge-commit-title]")!;
    fireEvent.change(title, { target: { value: "   " } });
    expect(confirmButton()?.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(confirmButton()!);
    expect(mergeCalls()).toHaveLength(0);

    fireEvent.change(title, { target: { value: "a real subject" } });
    expect(confirmButton()?.getAttribute("aria-disabled")).toBe("false");
  });

  it("never blocks REBASE on an empty title — it sends none at all", () => {
    const view = mergeBoxView(
      makeMergeBox(),
      restingMergeUi({
        method: "REBASE",
        expanded: true,
        armed: true,
        snapshot: { prKey: "octo/purr#7", action: "merge", pin: "pin-merge" },
      }),
      mergePrContext,
    );
    expect(view.editor).toBeNull();
    expect(view.canConfirm).toBe(true);
  });
});

describe("Cancel and Escape collapse to step 1, keeping the edited text", () => {
  it("keeps the user's commit title across a Cancel", () => {
    renderBox();
    fireEvent.click(startButton());
    fireEvent.change(document.querySelector("[data-merge-commit-title]")!, {
      target: { value: "my own subject" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(confirmButton()).toBeNull();
    fireEvent.click(startButton());
    expect(document.querySelector<HTMLInputElement>("[data-merge-commit-title]")?.value).toBe(
      "my own subject",
    );
  });

  it("collapses on Escape rather than closing anything else", () => {
    renderBox();
    fireEvent.click(startButton());
    // The shared dismiss stack's own capture listener on `document`.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(confirmButton()).toBeNull();
  });
});

describe("the head moving under an open editor (§3.4)", () => {
  it("says so, disables the button, and offers no Confirm at all", () => {
    renderBox(makeMergeBox(), { status: makeStatus({ changed: true, headMoved: true }) });
    expect(document.querySelector("[data-merge-stale]")?.textContent).toMatch(
      /New commits since this box was opened/,
    );
    expect(startButton()).toHaveProperty("disabled", true);
    fireEvent.click(startButton());
    expect(confirmButton()).toBeNull();
    expect(mergeCalls()).toHaveLength(0);
  });

  it("collapses an ALREADY-expanded editor when the gate stops allowing a merge", () => {
    // The collapse path itself: the box is open on a mergeable PR, then the state
    // it was computed for stops being mergeable. It must drop back to step 1 so
    // the user re-reads the strip before acting (§3.4). Driven here through the
    // review-drawer mutual exclusion, which calls the SAME `collapse()`.
    renderBox();
    fireEvent.click(startButton());
    expect(confirmButton()).not.toBeNull();
    act(() => useUi.setState({ drawerOpen: true }));
    expect(confirmButton()).toBeNull();
    // The edited text survives — see the Cancel case above for the same property
    // asserted end-to-end.
  });

  it("collapses and disables Confirm when a REFETCH comes back on a different head", async () => {
    // Finding 1, the HIGH. `ui.headMoved` (the poller) is NOT this fact: a box
    // refetched after a 409 `head_moved` can describe a new head while the poller
    // reports no drift at all, because the failed mutation reseeded its baseline.
    // Confirm stayed live, and its next click merged a head whose diff was never in
    // the session — "merge whatever is at head now", which is the one thing §3.3
    // makes unrepresentable.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    renderBox(makeMergeBox({ headRefOid: "a".repeat(40) }), { client });
    fireEvent.click(startButton());
    expect(confirmButton()).not.toBeNull();

    // The refetch lands on a NEW head. The poller is deliberately left quiet.
    // `waitFor`, not a bare assertion: React Query notifies its observers through a
    // scheduled batch, so the re-render is one macrotask away from `setQueryData`.
    act(() => {
      client.setQueryData(
        mergeBoxKey(fixtureRef),
        mergeRead(makeMergeBox({ headRefOid: "b".repeat(40) })),
      );
    });
    await waitFor(() => expect(confirmButton()).toBeNull());
    expect(document.querySelector("[data-merge-stale]")?.textContent).toMatch(
      /New commits since this box was opened/,
    );
    // And step 1 is still usable — collapsing to it only means something if it
    // works. Pressing it accepts the new head and re-opens the editor on it.
    expect(startButton()).toHaveProperty("disabled", false);
    fireEvent.click(startButton());
    expect(confirmButton()).not.toBeNull();
    expect(document.querySelector("[data-merge-stale]")).toBeNull();
    expect(mergeCalls()).toHaveLength(0);
  });

  it("issues exactly ONE POST across the 409 → refetch → click-again sequence", async () => {
    // The realistic chain from the review, end to end. The second click must not
    // send: by then the box describes head B, and the editor it would confirm was
    // opened for head A.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    fetchSpy.mockImplementation((url) =>
      url.endsWith("/merge")
        ? Promise.resolve({
            ok: false,
            status: 409,
            json: () =>
              Promise.resolve({
                error: "new commits landed on this pull request",
                code: "head_moved",
              }),
          })
        : Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) }),
    );
    renderBox(makeMergeBox({ headRefOid: "a".repeat(40) }), { client });
    fireEvent.click(startButton());
    await new Promise((resolve) => setTimeout(resolve, MERGE_ARMING_MS + 20));
    await waitFor(() => expect(confirmButton()?.getAttribute("aria-disabled")).toBe("false"));

    fireEvent.click(confirmButton()!);
    await waitFor(() => expect(mergeCalls()).toHaveLength(1));

    // The refusal's refetch answers with the new head.
    act(() => {
      client.setQueryData(
        mergeBoxKey(fixtureRef),
        mergeRead(makeMergeBox({ headRefOid: "b".repeat(40) })),
      );
    });
    // Confirm is gone; there is nothing left to click a second time.
    await waitFor(() => expect(confirmButton()).toBeNull());
    expect(mergeCalls()).toHaveLength(1);
  });

  it("keeps Confirm disarmed while the box is REFETCHING (§4.3)", () => {
    // Re-arm on SETTLE, not on the invalidate: the window between a refusal and its
    // refetch is otherwise a live Confirm pointed at data purr knows is stale.
    const view = mergeBoxView(
      makeMergeBox(),
      restingMergeUi({
        expanded: true,
        armed: true,
        openedForHeadOid: "a".repeat(40),
        refetching: true,
      }),
      mergePrContext,
    );
    expect(view.canConfirm).toBe(false);
  });
});

describe("offline (§3.5)", () => {
  it("disables the split button with the reason, and makes no request", () => {
    renderBox(makeMergeBox(), {
      connectivity: {
        online: false,
        since: "2026-09-02T00:00:00Z",
        outboxCount: 0,
        lastSync: null,
      },
    });
    const start = startButton();
    expect(start).toHaveProperty("disabled", true);
    fireEvent.click(start);
    expect(confirmButton()).toBeNull();
    expect(mergeCalls()).toHaveLength(0);
  });
});

describe("offline with several servers", () => {
  it.each([
    [TEST_HOST, true],
    [OTHER_HOST, false],
  ])("a PR on %s goes by its own server", (host, disabled) => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    renderBox(makeMergeBox(), { client });
    act(() => {
      useUi.setState({ pr: { ...fixtureRef, host } });
      seedHosts(
        readyHost(authOn(TEST_HOST, "octocat"), makeConnectivity({ online: false })),
        readyHost(authOn(OTHER_HOST, "mona")),
      );
      // Its answers, now read as the account of one of two servers.
      seedSession(client, fixtureRef, makeSession());
      client.setQueryData(mergeBoxKey(fixtureRef), mergeRead(makeMergeBox()));
    });
    expect(startButton()).toHaveProperty("disabled", disabled);
  });
});

describe("the refusing states offer no button at all", () => {
  it("renders a BLOCKED strip with a disabled split button", () => {
    renderBox(
      makeMergeBox({
        gate: "blocked",
        canMerge: false,
        mergeStateStatus: "BLOCKED",
        blocked: { kind: "review_required", requiredApprovals: 2 },
      }),
    );
    expect(screen.getByText("Review required")).toBeTruthy();
    expect(
      screen.getByText("At least 2 approving reviews are required by reviewers with write access."),
    ).toBeTruthy();
    expect(startButton()).toHaveProperty("disabled", true);
    fireEvent.click(startButton());
    expect(confirmButton()).toBeNull();
  });

  it("renders the read-only line for a viewer without write access", () => {
    renderBox(makeMergeBox({ writeAccess: false }));
    expect(
      screen.getByText("Only those with write access to this repository can merge pull requests."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Squash and merge/ })).toBeNull();
  });

  it("renders the kill switch's line instead of any button", () => {
    renderBox(makeMergeBox({ mergeDisabled: true }));
    expect(screen.getByText("Merging from purr is disabled on this machine.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Squash and merge/ })).toBeNull();
  });

  it("replaces the split button with the queue banner", () => {
    renderBox(makeMergeBox({ queueTarget: true }));
    expect(screen.getByText(/merges main through a merge queue/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Squash and merge/ })).toBeNull();
  });
});

describe("the post-merge state (§3.8)", () => {
  it("renders from the poller's prState, with a Delete branch button", () => {
    renderBox(makeMergeBox({ prState: "MERGED", gate: "merged", canMerge: false }), {
      checks: makeChecksPayload({ prState: "MERGED" }),
    });
    expect(screen.getByText("Pull request successfully merged and closed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete branch" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Squash and merge/ })).toBeNull();
  });

  it("says the branch is gone instead of offering to delete it", () => {
    renderBox(
      makeMergeBox({
        prState: "MERGED",
        gate: "merged",
        canMerge: false,
        branchDeletion: {
          automatic: false,
          offered: false,
          headRefDeleted: true,
          fork: false,
          defaultBranch: false,
        },
      }),
      { checks: makeChecksPayload({ prState: "MERGED" }) },
    );
    expect(screen.getByText("widgets was deleted.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete branch" })).toBeNull();
  });

  it("stops offering to merge when the payload says MERGED", () => {
    renderBox(makeMergeBox({ prState: "MERGED", gate: "merged", canMerge: false }), {
      checks: makeChecksPayload({ prState: "MERGED" }),
    });
    expect(screen.getByText("Pull request successfully merged and closed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Squash and merge/ })).toBeNull();
    expect(confirmButton()).toBeNull();
  });

  it("flips to the post-merge state after a merge lands, without a session rebuild", async () => {
    // The merge writes into the client that renders the box; read that one.
    renderBox(makeMergeBox(), { client: queryClient });
    fireEvent.click(startButton());
    // Real timers here: this test awaits the merge's own promise chain (which
    // includes the timeline re-fetch), and `waitFor` under fake timers would need
    // its own advancing. The arming window is short enough to just wait out.
    await new Promise((resolve) => setTimeout(resolve, MERGE_ARMING_MS + 20));
    await waitFor(() => expect(confirmButton()?.getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(confirmButton()!);
    // The projected checks answer updates the box while the held session
    // remains OPEN (§5's accepted gap).
    await waitFor(() =>
      expect(screen.getByText("Pull request successfully merged and closed")).toBeTruthy(),
    );
    expect(queryClient.getQueryData(sessionKey(fixtureRef))).toMatchObject({
      pr: { state: "OPEN" },
    });
  });
});

describe("the method chooser", () => {
  it("offers one menu row per allowed method, with GitHub's explainer", () => {
    renderBox();
    fireEvent.click(screen.getByRole("button", { name: "Choose a merge method" }));
    const options = screen.getAllByRole("menuitem");
    expect(options).toHaveLength(3);
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining("Create a merge commit"),
      expect.stringContaining("Squash and merge"),
      expect.stringContaining("Rebase and merge"),
    ]);
    expect(screen.getByRole("menu").getAttribute("aria-label")).toBe("Merge method");
  });

  it("hides the caret entirely when the repo allows one method", () => {
    renderBox(makeMergeBox({ methods: ["MERGE"], defaultMethod: "MERGE" }));
    expect(screen.queryByRole("button", { name: "Choose a merge method" })).toBeNull();
  });

  it("switching to REBASE drops the editor, since that method has none", () => {
    renderBox();
    fireEvent.click(screen.getByRole("button", { name: "Choose a merge method" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Rebase and merge/ }));
    fireEvent.click(screen.getByRole("button", { name: /Rebase and merge/ }));
    expect(confirmButton()).not.toBeNull();
    expect(document.querySelector("[data-merge-commit-title]")).toBeNull();
  });

  it("declares itself a menu button for assistive tech", () => {
    renderBox();
    const caret = screen.getByRole("button", { name: "Choose a merge method" });
    expect(caret.getAttribute("aria-haspopup")).toBe("menu");
    expect(caret.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(caret);
    expect(caret.getAttribute("aria-expanded")).toBe("true");
  });
});

describe("accessibility", () => {
  it("names the box and the confirm button after the PR", () => {
    renderBox();
    expect(screen.getByRole("region", { name: "Merge #7" })).toBeTruthy();
    fireEvent.click(startButton());
    // §3.6 + a11y: purr's tab strip shows many PRs, so a screen-reader user
    // confirming an irreversible action has to hear which one.
    expect(confirmButton()?.getAttribute("aria-label")).toBe(
      "Confirm squash and merge — #7 into main",
    );
  });

  it("announces the status strip as a live region", () => {
    renderBox();
    expect(document.querySelector("[data-merge-strip]")?.getAttribute("role")).toBe("status");
  });

  it("states the merge target in words under Confirm", () => {
    renderBox();
    fireEvent.click(startButton());
    expect(screen.getByText("widgets → main in octo/purr")).toBeTruthy();
  });
});

describe("the delete-branch checkbox (§1.7)", () => {
  it("is offered UNCHECKED and rides the request when ticked", async () => {
    renderBox();
    const checkbox = screen.getByLabelText("Delete branch after merging");
    expect(checkbox).toHaveProperty("checked", false);
    fireEvent.click(checkbox);
    fireEvent.click(startButton());
    await armConfirm();
    fireEvent.click(confirmButton()!);
    await waitFor(() => expect(mergeRequestBody().deleteBranch).toBe(true));
  });

  it("is a note, not a checkbox, when the repo deletes the branch itself", () => {
    renderBox(
      makeMergeBox({
        branchDeletion: {
          automatic: true,
          offered: false,
          headRefDeleted: false,
          fork: false,
          defaultBranch: false,
        },
      }),
    );
    expect(screen.queryByLabelText("Delete branch after merging")).toBeNull();
    expect(
      screen.getByText("GitHub will delete widgets after merging (repository setting)."),
    ).toBeTruthy();
  });
});

describe("stacked PRs (§5.4)", () => {
  const stack = {
    number: 42,
    size: 3,
    position: 3,
    baseRefName: "master",
    merging: [1005, 1099, 7],
    blockedBy: [],
    complete: true,
    mergeSet: [1005, 1099, 7].map((n) => ({
      number: n,
      nodeId: `PR_${n}`,
      headOid: `${n}`.padEnd(40, "0"),
    })),
  };

  it("labels the button with the stack's own base, and lists the PR numbers once expanded", async () => {
    renderBox(makeMergeBox({ stack }));
    const start = screen.getByRole("button", { name: "Merge 3 pull requests into master" });
    fireEvent.click(start);
    await armConfirm();
    expect(screen.getByText("#1005, #1099, #7")).toBeTruthy();
  });

  const topLayerNote = "Applies to #7's commit. #1005, #1099 merge with GitHub's default messages.";

  it("shows the commit editor with the top-layer note (async-merge §4.2)", () => {
    renderBox(makeMergeBox({ stack }));
    fireEvent.click(screen.getByRole("button", { name: "Merge 3 pull requests into master" }));
    expect(document.querySelector("[data-merge-commit-title]")).not.toBeNull();
    expect(screen.getByText(topLayerNote)).toBeTruthy();
  });

  it("hides the delete-branch checkbox", () => {
    renderBox(makeMergeBox({ stack }));
    expect(screen.queryByLabelText("Delete branch after merging")).toBeNull();
  });

  it("sends the shown commit message and deleteBranch: false", async () => {
    renderBox(makeMergeBox({ stack }));
    fireEvent.click(screen.getByRole("button", { name: "Merge 3 pull requests into master" }));
    await armConfirm();
    fireEvent.click(confirmButton()!);
    await waitFor(() => expect(mergeCalls()).toHaveLength(1));
    const body = mergeRequestBody();
    expect(body.deleteBranch).toBe(false);
    expect(body.commitHeadline).toBe("Add widgets (#7)");
    expect(body.commitBody).toBe("Co-authored-by: someone <s@s>");
  });

  it("keeps today's button copy and editor for the bottom layer alone (k === 1)", () => {
    const bottom = { ...stack, merging: [7], mergeSet: stack.mergeSet.slice(-1) };
    renderBox(makeMergeBox({ stack: bottom }));
    expect(screen.getByRole("button", { name: /Squash and merge/ })).toBeTruthy();
    // One layer: the text is the whole merge, so no top-layer note.
    fireEvent.click(startButton());
    expect(document.querySelector("[data-merge-commit-title]")).not.toBeNull();
    expect(screen.queryByText(topLayerNote)).toBeNull();
  });

  it("renders byte-identical to today's box for a non-stacked payload", () => {
    renderBox(makeMergeBox({ stack: null }));
    fireEvent.click(startButton());
    expect(document.querySelector("[data-merge-commit-title]")).not.toBeNull();
    expect(document.querySelector("[data-merge-stack-note]")).toBeNull();
    expect(screen.getByLabelText("Delete branch after merging")).toBeTruthy();
  });
});

describe("mutual exclusion with the review drawer (§2)", () => {
  it("keeps the user's text when the drawer collapses the box", () => {
    // Only one big-action surface is armed at a time, but the work already put
    // into a commit message is not the thing being un-armed.
    renderBox();
    fireEvent.click(startButton());
    fireEvent.change(document.querySelector("[data-merge-commit-title]")!, {
      target: { value: "still mine" },
    });
    act(() => useUi.setState({ drawerOpen: true }));
    expect(confirmButton()).toBeNull();
    act(() => useUi.setState({ drawerOpen: false }));
    fireEvent.click(startButton());
    expect(document.querySelector<HTMLInputElement>("[data-merge-commit-title]")?.value).toBe(
      "still mine",
    );
  });
});

describe("auto-merge in the DOM", () => {
  it("renders Enable auto-merge and sends /merge/enable-auto on confirm", async () => {
    fetchSpy = vi.fn<StubbedFetch>((url) => {
      if (url.endsWith("/merge/enable-auto")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              autoMerge: {
                enabledAt: "2026-09-02T00:00:00Z",
                mergeMethod: "SQUASH",
                login: "smoke",
              },
            }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchSpy);

    renderBox(
      makeMergeBox({
        canMerge: false,
        gate: "blocked",
        startActions: [{ action: "enable_auto_merge", pin: "pin-auto" }],
      }),
    );

    const btn = screen.getByRole("button", { name: "Enable auto-merge" });
    expect(btn).toBeTruthy();
    fireEvent.click(btn);

    await armConfirm();
    const confirm = confirmButton()!;
    expect(confirm.textContent).toContain("Confirm auto-merge");
    fireEvent.click(confirm);

    await waitFor(() => {
      const calls = fetchSpy.mock.calls.filter(([url]) => url.endsWith("/merge/enable-auto"));
      expect(calls).toHaveLength(1);
    });
  });

  it("renders Disable auto-merge when auto-merge is active and sends /merge/disable-auto", async () => {
    fetchSpy = vi.fn<StubbedFetch>((url) => {
      if (url.endsWith("/merge/disable-auto")) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ disabled: true }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchSpy);

    renderBox(
      makeMergeBox({
        canMerge: false,
        gate: "blocked",
        autoMerge: {
          enabledAt: "2026-09-02T00:00:00Z",
          mergeMethod: "SQUASH",
          login: "smoke",
        },
        cancelActions: ["disable_auto_merge"],
      }),
    );

    expect(screen.getByText("Auto-merge enabled by smoke (squash)")).toBeTruthy();
    expect(
      screen.getByText("This pull request will automatically merge once all requirements are met."),
    ).toBeTruthy();

    const disableBtn = screen.getByRole("button", { name: "Disable auto-merge" });
    expect(disableBtn).toBeTruthy();
    fireEvent.click(disableBtn);

    await waitFor(() => {
      const calls = fetchSpy.mock.calls.filter(([url]) => url.endsWith("/merge/disable-auto"));
      expect(calls).toHaveLength(1);
    });
  });
});

/* ------------------------- offers, bypass, snapshot and operation notices (async-merge §4) */

const freshClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
const renderRead = (read: MergeReadPayload, own = freshClient()): QueryClient => {
  queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  own.setQueryData(mergeBoxKey(fixtureRef), read);
  renderWithData(<MergeBox />, { client: own });
  return own;
};
// React Query notifies its observers on a later tick, so a reread is awaited
// until the box has rendered the new payload's head-and-offers.
const reread = async (
  own: QueryClient,
  box: MergeBoxPayload,
  ops: MergeOperationView[] = [],
): Promise<void> => {
  const read = { ...mergeRead(box), operations: ops };
  act(() => {
    own.setQueryData(mergeBoxKey(fixtureRef), read);
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
};
const box = (): HTMLElement => screen.getByRole("region", { name: "Merge #7" });
const bypassBox = (): HTMLInputElement | null =>
  screen.queryByRole<HTMLInputElement>("checkbox", { name: BYPASS_CHECKBOX });
const mergeAndBypass = (bypassPin = "pin-b", over: Partial<MergeBoxPayload> = {}) =>
  makeMergeBox({
    startActions: [
      { action: "merge", pin: "pin-m" },
      { action: "bypass_merge", pin: bypassPin },
    ],
    ...over,
  });
const blockedBypass = (pin = "pin-b", over: Partial<MergeBoxPayload> = {}) =>
  makeMergeBox({
    gate: "blocked",
    canMerge: false,
    mergeStateStatus: "BLOCKED",
    blocked: { kind: "review_required", requiredApprovals: 1 },
    startActions: [{ action: "bypass_merge", pin }],
    ...over,
  });

describe("offers, bypass consent and operation notices", () => {
  it("keeps Confirm the last button in the box", () => {
    renderBox();
    fireEvent.click(startButton());
    expect(within(box()).getAllByRole("button").at(-1)).toBe(confirmButton());
  });

  it("sends nothing before arming, and exactly one request for an armed double click", async () => {
    renderBox();
    fireEvent.click(startButton());
    fireEvent.click(confirmButton()!);
    expect(mergeCalls()).toHaveLength(0);
    await armConfirm();
    fireEvent.click(confirmButton()!);
    fireEvent.click(confirmButton()!);
    await waitFor(() => expect(mergeCalls()).toHaveLength(1));
  });

  it("collapses and restarts arming when the bypass box is toggled while expanded", async () => {
    renderBox(mergeAndBypass());
    fireEvent.click(startButton());
    await armConfirm();
    fireEvent.click(bypassBox()!);
    expect(confirmButton()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: BYPASS_BUTTON }));
    expect(confirmButton()?.getAttribute("aria-disabled")).toBe("true");
  });

  it("collapses on a pin change, keeps the edits and says the target changed", async () => {
    const own = renderRead(mergeRead(makeMergeBox()));
    fireEvent.click(startButton());
    fireEvent.change(document.querySelector("[data-merge-commit-title]")!, {
      target: { value: "mine" },
    });
    await reread(own, makeMergeBox({ startActions: [{ action: "merge", pin: "pin-moved" }] }));
    expect(confirmButton()).toBeNull();
    expect(screen.getByText(TARGET_CHANGED_NOTICE)).toBeTruthy();
    fireEvent.click(startButton());
    expect(document.querySelector<HTMLInputElement>("[data-merge-commit-title]")!.value).toBe(
      "mine",
    );
    expect(screen.queryByText(TARGET_CHANGED_NOTICE)).toBeNull();
  });

  it("says nothing about the target once the re-read shows the PR merged", async () => {
    const own = renderRead(mergeRead(makeMergeBox()));
    fireEvent.click(startButton());
    await reread(
      own,
      makeMergeBox({ prState: "MERGED", gate: "merged", canMerge: false, startActions: [] }),
    );
    expect(screen.getByText("Pull request successfully merged and closed")).toBeTruthy();
    expect(screen.queryByText(TARGET_CHANGED_NOTICE)).toBeNull();
  });

  it("clears consent on collapse, head change, a vanished offer, and a pin change while collapsed", async () => {
    const own = renderRead(mergeRead(mergeAndBypass()));
    // Head change (same pin, never expanded — so only the head can clear it).
    fireEvent.click(bypassBox()!);
    await reread(own, mergeAndBypass("pin-b", { headRefOid: "c".repeat(40) }));
    expect(bypassBox()!.checked).toBe(false);
    // Collapse.
    fireEvent.click(bypassBox()!);
    fireEvent.click(screen.getByRole("button", { name: BYPASS_BUTTON }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(bypassBox()!.checked).toBe(false);
    // The offer disappears, then comes back under the same pin.
    fireEvent.click(bypassBox()!);
    await reread(
      own,
      makeMergeBox({
        headRefOid: "c".repeat(40),
        startActions: [{ action: "merge", pin: "pin-m" }],
      }),
    );
    expect(bypassBox()).toBeNull();
    await reread(own, mergeAndBypass("pin-b", { headRefOid: "c".repeat(40) }));
    expect(bypassBox()!.checked).toBe(false);
    // The pin changes while collapsed.
    fireEvent.click(bypassBox()!);
    expect(bypassBox()!.checked).toBe(true);
    await reread(own, mergeAndBypass("pin-c", { headRefOid: "c".repeat(40) }));
    expect(bypassBox()!.checked).toBe(false);
    await reread(own, mergeAndBypass("pin-b", { headRefOid: "c".repeat(40) }));
    expect(bypassBox()!.checked).toBe(false);
  });

  it("replaces the start button with a pending notice, moves focus to it, keeps Disable auto-merge", async () => {
    const autoOn = makeMergeBox({
      autoMerge: { enabledAt: "2026-09-01T00:00:00Z", mergeMethod: "SQUASH", login: "alice" },
    });
    const own = renderRead(mergeRead(autoOn));
    startButton().focus();
    await reread(own, autoOn, [makeMergeOperation({ state: "pending", result: undefined })]);
    expect(screen.queryByRole("button", { name: /Squash and merge/ })).toBeNull();
    const notice = screen.getByText(/Merging in the background/).closest("[data-merge-op]");
    expect(notice).not.toBeNull();
    expect(document.activeElement).toBe(notice);
    expect(screen.getByRole("button", { name: "Disable auto-merge" })).toBeTruthy();
  });

  it("posts merge/ack with the op's id and revision on Dismiss", async () => {
    renderRead({
      ...mergeRead(makeMergeBox()),
      operations: [
        makeMergeOperation({ state: "failed", result: { message: "nope" }, revision: "rev-9" }),
      ],
    });
    expect(screen.getByRole("alert").textContent).toContain("Merge failed: nope");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      const ack = fetchSpy.mock.calls.find(([url]) => url.endsWith("/merge/ack"));
      expect(ack).toBeDefined();
      const body = ack![1]!.body;
      expect(typeof body).toBe("string");
      expect(JSON.parse(typeof body === "string" ? body : "")).toEqual({
        opId: "op-1",
        revision: "rev-9",
      });
    });
  });

  it("shows an unknown outcome with its link and Dismiss when there is no box", () => {
    renderRead({
      box: null,
      boxError: { error: "GitHub is unreachable", code: "offline" },
      operations: [makeMergeOperation({ state: "outcome_unknown", result: undefined })],
    });
    expect(screen.getByRole("alert").textContent).toContain(
      "Couldn't confirm whether #7 merged — check on GitHub",
    );
    expect(screen.getByRole("link").getAttribute("href")).toBe(
      "https://github.com/octo/purr/pull/7",
    );
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /merge/i })).toBeNull();
  });

  it("shows one of unknown server with Dismiss, no link, and re-reads nothing from the host", async () => {
    const operation = makeMergeOperation({
      opId: "op-unknown-server",
      state: "outcome_unknown",
      result: undefined,
      url: "https://ghe.example/octo/purr/pull/7",
      serverUnknown: true,
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    try {
      renderRead({
        box: makeMergeBox({ startActions: [] }),
        boxError: null,
        operations: [operation],
      });
      expect(screen.getByRole("alert").textContent).toContain(
        "purr doesn't know which server this merge was on",
      );
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
      await waitFor(() => expect(invalidate).toHaveBeenCalled());
      expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
        mergeOperationsKey(fixtureRef),
      ]);
    } finally {
      invalidate.mockRestore();
    }
  });

  it("an empty stored PR URL does not suppress the link built on the web origin", () => {
    const own = clientOnOrigin("https://ghe.example:8443");
    own.setQueryData(mergeBoxKey(fixtureRef), {
      box: null,
      boxError: { error: "GitHub is unreachable", code: "offline" },
      operations: [makeMergeOperation({ state: "outcome_unknown", result: undefined })],
    });
    renderWithData(<MergeBox />, {
      client: own,
      session: makeSession({ pr: { ...makeSession().pr, url: "" } }),
    });
    expect(screen.getByRole("link").getAttribute("href")).toBe(
      "https://ghe.example:8443/octo/purr/pull/7",
    );
  });

  it("a PR whose provider has no page links nowhere, not even on the web origin", () => {
    const own = clientOnOrigin("https://ghe.example:8443");
    own.setQueryData(mergeBoxKey(fixtureRef), {
      box: null,
      boxError: { error: "GitHub is unreachable", code: "offline" },
      operations: [makeMergeOperation({ state: "outcome_unknown", result: undefined })],
    });
    renderWithData(<MergeBox />, {
      client: own,
      session: makeSession({ pr: { ...makeSession().pr, url: null } }),
    });
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("on a queued target, checking bypass reveals the danger button and sends bypass_merge", async () => {
    renderBox(
      makeMergeBox({
        queueTarget: true,
        startActions: [{ action: "bypass_merge", pin: "pin-q" }],
      }),
    );
    expect(screen.getByText(/through a merge queue/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: BYPASS_BUTTON })).toBeNull();
    fireEvent.click(bypassBox()!);
    const start = screen.getByRole("button", { name: BYPASS_BUTTON });
    expect(start.getAttribute("data-variant")).toBe("danger");
    expect(screen.getByText(/through a merge queue/)).toBeTruthy();
    fireEvent.click(start);
    await armConfirm();
    fireEvent.click(confirmButton()!);
    await waitFor(() => expect(mergeCalls()).toHaveLength(1));
    expect(mergeRequestBody()).toMatchObject({
      action: "bypass_merge",
      pin: "pin-q",
      bypass: true,
    });
  });

  it("offers Disable auto-merge and bypass together on a blocked PR, and bypass sends once", async () => {
    renderBox(
      blockedBypass("pin-b", {
        autoMerge: { enabledAt: "2026-09-01T00:00:00Z", mergeMethod: "SQUASH", login: "alice" },
      }),
    );
    expect(screen.getByRole("button", { name: "Disable auto-merge" })).toBeTruthy();
    fireEvent.click(bypassBox()!);
    fireEvent.click(screen.getByRole("button", { name: BYPASS_BUTTON }));
    await armConfirm();
    fireEvent.click(confirmButton()!);
    fireEvent.click(confirmButton()!);
    await waitFor(() => expect(mergeCalls()).toHaveLength(1));
    expect(mergeRequestBody()).toMatchObject({ action: "bypass_merge", bypass: true });
  });

  it("on 409 confirm_changed, collapses at once, clears consent and keeps edits even if the reread fails", async () => {
    fetchSpy.mockImplementation((url, init) => {
      if (url.endsWith("/merge") && init?.method === "POST") {
        return Promise.resolve({
          ok: false,
          status: 409,
          json: () =>
            Promise.resolve({ error: "The merge target changed", code: "confirm_changed" }),
        });
      }
      return Promise.resolve({
        ok: false,
        status: 502,
        json: () => Promise.resolve({ error: "GitHub is unreachable" }),
      });
    });
    renderBox(mergeAndBypass());
    fireEvent.click(bypassBox()!);
    fireEvent.click(screen.getByRole("button", { name: BYPASS_BUTTON }));
    fireEvent.change(document.querySelector("[data-merge-commit-title]")!, {
      target: { value: "mine" },
    });
    await armConfirm();
    fireEvent.click(confirmButton()!);
    await waitFor(() => expect(confirmButton()).toBeNull());
    expect(screen.getByText(TARGET_CHANGED_NOTICE)).toBeTruthy();
    expect(bypassBox()!.checked).toBe(false);
    fireEvent.click(startButton());
    expect(document.querySelector<HTMLInputElement>("[data-merge-commit-title]")!.value).toBe(
      "mine",
    );
  });
});

describe("a box GitHub couldn't be asked for (async-merge §5)", () => {
  it("states the box error with Retry, and keeps an operation notice beside it", async () => {
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    const client = freshClient();
    client.setQueryData(mergeBoxKey(fixtureRef), {
      box: null,
      boxError: { error: "GitHub is unreachable", code: "offline" },
      operations: [makeMergeOperation({ state: "failed", result: { message: "nope" } })],
    });
    renderWithData(<MergeBox />, { client });
    expect(screen.getByText(/Couldn't load the merge box — GitHub is unreachable/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Merge failed: nope");
  });
});

describe("queue observation refetches the box (async-merge §3.10)", () => {
  /** A client whose status refetches answer with whatever status the test last set. */
  const statusEchoingClient = (): QueryClient => {
    const client = freshClient();
    fetchSpy.mockImplementation((url) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url.endsWith("/status") ? client.getQueryData(statusKey(fixtureRef)) : mergedResponse,
          ),
      }),
    );
    return client;
  };

  it("invalidates the box when the queue entry or auto-merge changes with updatedAt unchanged", async () => {
    const client = statusEchoingClient();
    renderBox(makeMergeBox(), {
      client,
      status: {
        ...unchangedStatus,
        queueRevision: "r1",
      },
    });
    expect(client.getQueryState(mergeBoxKey(fixtureRef))?.isInvalidated).toBe(false);
    // The server decides what counts: an estimate-only move keeps the revision,
    // whatever the payload's other fields say.
    act(() => {
      client.setQueryData(statusKey(fixtureRef), {
        ...unchangedStatus,
        queueEstimateSeconds: 300,
        queueRevision: "r1",
      });
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(client.getQueryState(mergeBoxKey(fixtureRef))?.isInvalidated).toBe(false);
    act(() => {
      client.setQueryData(statusKey(fixtureRef), {
        ...unchangedStatus,
        queueRevision: "r2",
      });
    });
    await waitFor(() =>
      expect(client.getQueryState(mergeBoxKey(fixtureRef))?.isInvalidated).toBe(true),
    );
  });

  it("invalidates an already-open box when the first queue revision arrives", async () => {
    const client = statusEchoingClient();
    renderBox(makeMergeBox(), { client, status: { ...unchangedStatus } });
    expect(client.getQueryState(mergeBoxKey(fixtureRef))?.isInvalidated).toBe(false);
    act(() => {
      client.setQueryData(statusKey(fixtureRef), {
        ...unchangedStatus,
        queueRevision: "first",
      });
    });
    await waitFor(() =>
      expect(client.getQueryState(mergeBoxKey(fixtureRef))?.isInvalidated).toBe(true),
    );
  });

  it("follows the revision alone, whatever the other fields say", async () => {
    const client = statusEchoingClient();
    const status = { ...unchangedStatus, queueRevision: "a" };
    renderBox(makeMergeBox(), { client, status });
    act(() => {
      client.setQueryData(statusKey(fixtureRef), { ...status, queueRevision: "b" });
    });
    await waitFor(() =>
      expect(client.getQueryState(mergeBoxKey(fixtureRef))?.isInvalidated).toBe(true),
    );
  });

  it("invalidates the box when auto-merge is cancelled elsewhere", async () => {
    const client = statusEchoingClient();
    renderBox(makeMergeBox(), {
      client,
      status: {
        ...unchangedStatus,
        queueRevision: "with-auto",
      },
    });
    act(() => {
      client.setQueryData(statusKey(fixtureRef), {
        ...unchangedStatus,
        queueRevision: "without-auto",
      });
    });
    await waitFor(() =>
      expect(client.getQueryState(mergeBoxKey(fixtureRef))?.isInvalidated).toBe(true),
    );
  });
});

describe("the merge queue in the box (async-merge §4.7)", () => {
  const queuedTarget = { queueTarget: true };

  it("merge when ready: no caret, two-step, armed double click sends one enqueue", async () => {
    renderBox(
      makeMergeBox({ ...queuedTarget, startActions: [{ action: "enqueue", pin: "pin-q" }] }),
    );
    expect(screen.queryByRole("button", { name: /merge method/i })).toBeNull();
    const start = screen.getByRole("button", { name: "Merge when ready" });
    expect(start.getAttribute("data-variant")).toBe("verdict");
    expect(start.hasAttribute("data-has-caret")).toBe(false);
    fireEvent.click(start);
    fireEvent.click(confirmButton()!);
    expect(mergeCalls()).toHaveLength(0);
    await armConfirm();
    fireEvent.click(confirmButton()!);
    fireEvent.click(confirmButton()!);
    await waitFor(() => expect(mergeCalls()).toHaveLength(1));
    expect(mergeRequestBody()).toMatchObject({
      action: "enqueue",
      pin: "pin-q",
      deleteBranch: false,
    });
    expect(mergeRequestBody()).not.toHaveProperty("method");
  });

  it("in the queue: the queued strip and Remove from queue, which sends at once", async () => {
    renderBox(
      makeMergeBox({
        ...queuedTarget,
        inQueue: { position: 2, state: "QUEUED" },
        startActions: [],
        cancelActions: ["dequeue"],
      }),
    );
    expect(screen.getByText("Queued to merge")).toBeTruthy();
    expect(screen.getByText("Position 2 in the main merge queue")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove from queue" }));
    await waitFor(() =>
      expect(fetchSpy.mock.calls.some(([url]) => url.endsWith("/merge/dequeue"))).toBe(true),
    );
  });

  it("a queued PR reported MERGED shows no Remove from queue", () => {
    renderBox(
      makeMergeBox({
        ...queuedTarget,
        prState: "MERGED",
        gate: "merged",
        inQueue: { position: 2, state: "QUEUED" },
        startActions: [],
        cancelActions: [],
      }),
    );
    expect(screen.queryByRole("button", { name: "Remove from queue" })).toBeNull();
  });

  describe("update branch in the box (design §4)", () => {
    it("row is hidden when updateBranchOffered is false", () => {
      renderBox(makeMergeBox({ updateBranchOffered: false }));
      expect(screen.queryByRole("button", { name: /Update branch/i })).toBeNull();
    });

    it("row is shown with headline and detail when gate is clean", () => {
      renderBox(makeMergeBox({ updateBranchOffered: true, gate: "clean", baseRefName: "main" }));
      expect(screen.getByRole("button", { name: "Update branch" })).toBeTruthy();
      expect(screen.getByText("This branch is out-of-date with the base branch")).toBeTruthy();
      expect(screen.getByText("Merge the latest changes from main into this branch.")).toBeTruthy();
    });

    it("headline is omitted when gate is behind", () => {
      renderBox(makeMergeBox({ updateBranchOffered: true, gate: "behind", baseRefName: "main" }));
      expect(screen.getByRole("button", { name: "Update branch" })).toBeTruthy();
      // "This branch is out-of-date with the base branch" should only appear once in the document (in the strip)
      const matches = screen.getAllByText("This branch is out-of-date with the base branch");
      expect(matches).toHaveLength(1);
    });

    it("menu switches label from Update branch to Update with rebase", () => {
      renderBox(makeMergeBox({ updateBranchOffered: true, gate: "clean" }));
      expect(screen.getByRole("button", { name: "Update branch" })).toBeTruthy();

      const caret = screen.getByRole("button", { name: "Choose an update method" });
      fireEvent.click(caret);

      const rebaseOption = screen.getByText("Update with rebase");
      fireEvent.click(rebaseOption);

      expect(screen.getByRole("button", { name: "Update with rebase" })).toBeTruthy();
    });

    it("clicking update branch posts method and head, and enters busy state", async () => {
      let resolveFetch!: (res: unknown) => void;
      fetchSpy = vi.fn<StubbedFetch>((url) =>
        url.endsWith("/merge/update-branch")
          ? new Promise((resolve) => {
              resolveFetch = resolve;
            })
          : url.endsWith("/refresh")
            ? Promise.resolve({ ok: true, json: () => Promise.resolve(makeSession()) })
            : Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) }),
      );
      vi.stubGlobal("fetch", fetchSpy);

      const updateBox = makeMergeBox({
        updateBranchOffered: true,
        headRefOid: "1".repeat(40),
        baseRefName: "main",
      });
      renderBox(updateBox);

      const updateBtn = screen.getByRole("button", { name: "Update branch" });
      fireEvent.click(updateBtn);

      await waitFor(() => {
        const updateCall = fetchSpy.mock.calls.find(([url]) =>
          url.endsWith("/merge/update-branch"),
        );
        expect(updateCall).toBeTruthy();
      });

      const updateCall = fetchSpy.mock.calls.find(([url]) => url.endsWith("/merge/update-branch"))!;
      const bodyStr = typeof updateCall[1]?.body === "string" ? updateCall[1].body : "";
      expect(JSON.parse(bodyStr)).toEqual({
        expectedHeadOid: "1".repeat(40),
        method: "MERGE",
      });

      // Busy state: label is "Updating…" and disabled
      expect(screen.getByRole("button", { name: "Updating…" }).hasAttribute("disabled")).toBe(true);

      // Resolve the fetch
      act(() => {
        resolveFetch({ ok: true, json: () => Promise.resolve({ landed: true }) });
      });

      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "Updating…" })).toBeNull();
      });
      expect(useUi.getState().toast?.message).toBe("Updated widgets with main");
    });

    it("shows pending toast when update branch has not landed yet", async () => {
      fetchSpy = vi.fn<StubbedFetch>((url) =>
        url.endsWith("/merge/update-branch")
          ? Promise.resolve({ ok: true, json: () => Promise.resolve({ landed: false }) })
          : Promise.resolve({
              ok: true,
              json: () => Promise.resolve({ box: makeMergeBox(), boxError: null, operations: [] }),
            }),
      );
      vi.stubGlobal("fetch", fetchSpy);

      renderBox(
        makeMergeBox({
          updateBranchOffered: true,
          headRefName: "feature-branch",
          baseRefName: "main",
        }),
      );

      fireEvent.click(screen.getByRole("button", { name: "Update branch" }));

      await waitFor(() => {
        expect(useUi.getState().toast?.message).toBe(
          "GitHub is still updating feature-branch — the new commits will appear shortly",
        );
      });
    });

    it("keeps Merge shut while an update is in flight", async () => {
      fetchSpy = vi.fn<StubbedFetch>(() => new Promise(() => {}));
      vi.stubGlobal("fetch", fetchSpy);
      renderBox(makeMergeBox({ updateBranchOffered: true }));
      expect(startButton().hasAttribute("disabled")).toBe(false);

      fireEvent.click(screen.getByRole("button", { name: "Update branch" }));

      // The server holds one lock for both; a click here would only be refused.
      await waitFor(() => {
        expect(startButton().hasAttribute("disabled")).toBe(true);
      });
    });

    it("stays busy until the box has re-read after a successful update", async () => {
      const updateBox = makeMergeBox({ updateBranchOffered: true, headRefOid: "1".repeat(40) });
      let resolveRead!: (res: unknown) => void;
      fetchSpy = vi.fn<StubbedFetch>((url) => {
        if (url.endsWith("/merge/update-branch")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ landed: true }) });
        }
        if (url.endsWith("/merge")) {
          return new Promise((resolve) => {
            resolveRead = resolve;
          });
        }
        if (url.endsWith("/refresh")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(makeSession()) });
        }
        if (url.endsWith("/status")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(unchangedStatus) });
        }
        if (url.endsWith("/checks")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(makeChecksPayload()) });
        }
        if (url.includes("/api/lists/activity")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      });
      vi.stubGlobal("fetch", fetchSpy);
      // The app's own client, with the pane open so the box query is live:
      // the action re-reads the box through it.
      useUi.setState({ conversationOpen: true });
      renderBox(updateBox, { client: queryClient });

      fireEvent.click(screen.getByRole("button", { name: "Update branch" }));

      // The update answered and the box re-read is in flight: GitHub would now
      // refuse a second update, so the button must not be live yet.
      await waitFor(() => {
        expect(fetchSpy.mock.calls.some(([url]) => url.endsWith("/merge"))).toBe(true);
      });
      expect(screen.getByRole("button", { name: "Updating…" }).hasAttribute("disabled")).toBe(true);

      act(() => {
        resolveRead({
          ok: true,
          json: () =>
            Promise.resolve({
              box: { ...updateBox, updateBranchOffered: false },
              boxError: null,
              operations: [],
            }),
        });
      });
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "Updating…" })).toBeNull();
      });
      expect(screen.queryByRole("button", { name: "Update branch" })).toBeNull();
    });

    it("refreshes the session after Update branch lands so Enable auto-merge stays enabled instead of locking behind headMoved", async () => {
      const oldHead = "1".repeat(40);
      const newHead = "2".repeat(40);
      // Models the real server sequence: `POST .../merge/update-branch`'s
      // `acknowledgeHeadMove` sets `poller.status(ref).headMoved = true` until
      // `POST .../refresh` rebuilds the session on `newHead` and resets the
      // poller baseline (`headMoved = false`).
      let updateCompleted = false;
      let sessionRefreshed = false;
      const beforeBox = makeMergeBox({
        headRefOid: oldHead,
        gate: "behind",
        canMerge: false,
        updateBranchOffered: true,
        autoMergeAllowed: true,
        startActions: [{ action: "enable_auto_merge", pin: "pin-before" }],
      });
      const afterBox = makeMergeBox({
        headRefOid: newHead,
        gate: "blocked",
        canMerge: false,
        updateBranchOffered: false,
        autoMergeAllowed: true,
        startActions: [{ action: "enable_auto_merge", pin: "pin-after" }],
      });

      fetchSpy = vi.fn<StubbedFetch>((url) => {
        if (url.endsWith("/merge/update-branch")) {
          updateCompleted = true;
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ landed: true }) });
        }
        if (url.endsWith("/refresh")) {
          sessionRefreshed = true;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeSession({ head: newHead })),
          });
        }
        if (url.endsWith("/status")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve(
                sessionRefreshed
                  ? makeStatus({
                      changed: false,
                      headMoved: false,
                      updatedAt: "2026-11-12T15:48:08Z",
                    })
                  : updateCompleted
                    ? makeStatus({
                        changed: true,
                        headMoved: true,
                        updatedAt: "2026-11-12T15:48:08Z",
                      })
                    : makeStatus({
                        changed: false,
                        headMoved: false,
                        updatedAt: "2026-11-12T14:32:30Z",
                      }),
              ),
          });
        }
        if (url.endsWith("/merge")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                box: updateCompleted ? afterBox : beforeBox,
                boxError: null,
                operations: [],
              }),
          });
        }
        if (url.endsWith("/checks")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(makeChecksPayload()) });
        }
        if (url.includes("/api/lists/activity")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      });
      vi.stubGlobal("fetch", fetchSpy);

      useUi.setState({ conversationOpen: true });
      renderBox(beforeBox, {
        client: queryClient,
        status: makeStatus({ changed: false, headMoved: false, updatedAt: "2026-11-12T14:32:30Z" }),
      });

      // Let the initial mount read (`staleTime: 0`) settle before clicking Update branch.
      await waitFor(() => {
        expect(fetchSpy.mock.calls.some(([url]) => url.endsWith("/merge"))).toBe(true);
      });
      const mergeReadsBefore = fetchSpy.mock.calls.filter(([url]) => url.endsWith("/merge")).length;

      expect(screen.getByRole("button", { name: "Enable auto-merge" })).toHaveProperty(
        "disabled",
        false,
      );
      fireEvent.click(screen.getByRole("button", { name: "Update branch" }));

      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "Update branch" })).toBeNull();
      });
      expect(sessionRefreshed).toBe(true);
      expect(document.querySelector("[data-merge-stale]")).toBeNull();
      // `Update branch` triggers exactly ONE `/merge` re-read, not a second one
      // when `status.updatedAt` advances from `14:32:30Z` to `15:48:08Z`.
      const mergeReadsAfter = fetchSpy.mock.calls.filter(([url]) => url.endsWith("/merge")).length;
      expect(mergeReadsAfter - mergeReadsBefore).toBe(1);
      const autoMergeBtn = screen.getByRole("button", { name: "Enable auto-merge" });
      expect(autoMergeBtn).toHaveProperty("disabled", false);
      fireEvent.click(autoMergeBtn);
      expect(confirmButton()).not.toBeNull();
    });

    it("offers an inline Refresh button inside .merge-stale when upstream commits arrive so Enable auto-merge can be re-enabled from the box", async () => {
      const newHead = "3".repeat(40);
      const staleAutoMergeBox = makeMergeBox({
        headRefOid: newHead,
        gate: "blocked",
        canMerge: false,
        autoMergeAllowed: true,
        startActions: [{ action: "enable_auto_merge", pin: "pin-auto" }],
      });
      let refreshed = false;
      fetchSpy = vi.fn<StubbedFetch>((url) => {
        if (url.endsWith("/refresh")) {
          refreshed = true;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeSession({ head: newHead })),
          });
        }
        if (url.endsWith("/merge")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ box: staleAutoMergeBox, boxError: null, operations: [] }),
          });
        }
        if (url.endsWith("/status")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve(
                refreshed ? unchangedStatus : makeStatus({ changed: true, headMoved: true }),
              ),
          });
        }
        if (url.endsWith("/checks")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(makeChecksPayload()) });
        }
        if (url.includes("/api/lists/activity")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      });
      vi.stubGlobal("fetch", fetchSpy);

      useUi.setState({ conversationOpen: true });
      renderBox(staleAutoMergeBox, {
        client: queryClient,
        status: makeStatus({ changed: true, headMoved: true }),
      });

      expect(screen.getByRole("button", { name: "Enable auto-merge" })).toHaveProperty(
        "disabled",
        true,
      );
      const staleRefreshBtn = within(document.querySelector("[data-merge-stale]")!).getByRole(
        "button",
        {
          name: "Refresh",
        },
      );
      fireEvent.click(staleRefreshBtn);

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Enable auto-merge" })).toHaveProperty(
          "disabled",
          false,
        );
      });
      expect(document.querySelector("[data-merge-stale]")).toBeNull();
    });
  });

  describe("rebase stack in the box (design §5)", () => {
    it("row is hidden when stackRebase is null", () => {
      renderBox(makeMergeBox({ stackRebase: null }));
      expect(screen.queryByRole("button", { name: /Rebase stack/i })).toBeNull();
    });

    it("row is shown with headline and lines when stackRebase is non-null", () => {
      renderBox(
        makeMergeBox({
          stackRebase: {
            behind: [
              { number: 1, baseRefName: "main" },
              { number: 2, baseRefName: "b1" },
            ],
            pin: "pin-1",
          },
        }),
      );
      expect(screen.getByRole("button", { name: "Rebase stack" })).toBeTruthy();
      expect(screen.getByText("This stack is not linear")).toBeTruthy();
      expect(screen.getByText("#1 is behind main.")).toBeTruthy();
      expect(screen.getByText("#2 is behind b1.")).toBeTruthy();
    });

    it("clicking rebase stack posts the pin, and enters busy state", async () => {
      let resolveFetch!: (res: unknown) => void;
      fetchSpy = vi.fn<StubbedFetch>(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          }),
      );
      vi.stubGlobal("fetch", fetchSpy);

      const stackBox = makeMergeBox({
        stackRebase: {
          behind: [{ number: 1, baseRefName: "main" }],
          pin: "pin-123",
        },
      });
      renderBox(stackBox);

      const rebaseBtn = screen.getByRole("button", { name: "Rebase stack" });
      fireEvent.click(rebaseBtn);

      await waitFor(() => {
        const call = fetchSpy.mock.calls.find(([url]) => url.endsWith("/merge/rebase-stack"));
        expect(call).toBeTruthy();
      });

      const call = fetchSpy.mock.calls.find(([url]) => url.endsWith("/merge/rebase-stack"))!;
      const bodyStr = typeof call[1]?.body === "string" ? call[1].body : "";
      expect(JSON.parse(bodyStr)).toEqual({
        pin: "pin-123",
      });

      // Busy state: label is "Rebasing…" and disabled
      expect(screen.getByRole("button", { name: "Rebasing…" }).hasAttribute("disabled")).toBe(true);

      act(() => {
        resolveFetch({ ok: true, json: () => Promise.resolve({ rebased: [1] }) });
      });

      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "Rebasing…" })).toBeNull();
      });
    });

    it("refreshes the session when Rebase stack rebases the active PR", async () => {
      const newHead = "9".repeat(40);
      let sessionRefreshed = false;
      fetchSpy = vi.fn<StubbedFetch>((url) => {
        if (url.endsWith("/merge/rebase-stack")) {
          queryClient.setQueryData(
            statusKey(fixtureRef),
            makeStatus({ changed: true, headMoved: true }),
          );
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ rebased: [fixtureRef.number] }),
          });
        }
        if (url.endsWith("/refresh")) {
          sessionRefreshed = true;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeSession({ head: newHead })),
          });
        }
        if (url.endsWith("/status")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve(
                sessionRefreshed ? unchangedStatus : makeStatus({ changed: true, headMoved: true }),
              ),
          });
        }
        if (url.endsWith("/merge")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                box: makeMergeBox({ headRefOid: newHead, stackRebase: null }),
                boxError: null,
                operations: [],
              }),
          });
        }
        if (url.endsWith("/checks")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(makeChecksPayload()) });
        }
        if (url.includes("/api/lists/activity")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      });
      vi.stubGlobal("fetch", fetchSpy);

      useUi.setState({ conversationOpen: true });
      renderBox(
        makeMergeBox({
          stackRebase: { behind: [{ number: fixtureRef.number, baseRefName: "main" }], pin: "p1" },
        }),
        { client: queryClient },
      );

      fireEvent.click(screen.getByRole("button", { name: "Rebase stack" }));

      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "Rebase stack" })).toBeNull();
      });
      expect(sessionRefreshed).toBe(true);
      expect(startButton()).toHaveProperty("disabled", false);
    });

    it("refreshes the active PR when the atomic push may have succeeded but its reply was lost", async () => {
      const newHead = "8".repeat(40);
      let sessionRefreshed = false;
      fetchSpy = vi.fn<StubbedFetch>((url) => {
        if (url.endsWith("/merge/rebase-stack")) {
          return Promise.resolve({
            ok: false,
            status: 409,
            json: () =>
              Promise.resolve({
                code: "outcome_unknown",
                error: "Could not confirm the atomic push",
              }),
          });
        }
        if (url.endsWith("/refresh")) {
          sessionRefreshed = true;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(makeSession({ head: newHead })),
          });
        }
        if (url.endsWith("/merge")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                box: makeMergeBox({ headRefOid: newHead, stackRebase: null }),
                boxError: null,
                operations: [],
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      });
      vi.stubGlobal("fetch", fetchSpy);

      useUi.setState({ conversationOpen: true });
      renderBox(
        makeMergeBox({
          stackRebase: {
            behind: [
              { number: fixtureRef.number, baseRefName: "main" },
              { number: 9, baseRefName: "widgets" },
            ],
            pin: "p2",
          },
        }),
        { client: queryClient },
      );

      fireEvent.click(screen.getByRole("button", { name: "Rebase stack" }));

      await waitFor(() => {
        expect(sessionRefreshed).toBe(true);
      });
      expect(useUi.getState().toast?.message).toContain("Could not confirm the atomic push");
    });

    it("keeps merge start disabled while rebase runs", async () => {
      fetchSpy = vi.fn<StubbedFetch>(() => new Promise(() => {}));
      vi.stubGlobal("fetch", fetchSpy);
      renderBox(
        makeMergeBox({
          stackRebase: { behind: [{ number: 1, baseRefName: "main" }], pin: "pin-1" },
        }),
      );
      expect(startButton().hasAttribute("disabled")).toBe(false);

      fireEvent.click(screen.getByRole("button", { name: "Rebase stack" }));

      await waitFor(() => {
        expect(startButton().hasAttribute("disabled")).toBe(true);
      });
    });

    it("rebase is disabled while an update runs", async () => {
      fetchSpy = vi.fn<StubbedFetch>(() => new Promise(() => {}));
      vi.stubGlobal("fetch", fetchSpy);
      renderBox(
        makeMergeBox({
          updateBranchOffered: true,
          stackRebase: { behind: [{ number: 1, baseRefName: "main" }], pin: "pin-1" },
        }),
      );

      expect(screen.getByRole("button", { name: "Rebase stack" }).hasAttribute("disabled")).toBe(
        false,
      );
      fireEvent.click(screen.getByRole("button", { name: "Update branch" }));

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Rebase stack" }).hasAttribute("disabled")).toBe(
          true,
        );
      });
    });

    it("failure toast names the layer", async () => {
      fetchSpy = vi.fn<StubbedFetch>(() =>
        Promise.resolve({
          ok: false,
          status: 409,
          json: () =>
            Promise.resolve({
              code: "update_conflict",
              error: "merge conflict between base and head",
              failedAt: 2,
              rebased: [],
            }),
        }),
      );
      vi.stubGlobal("fetch", fetchSpy);

      renderBox(
        makeMergeBox({
          stackRebase: {
            behind: [
              { number: 1, baseRefName: "main" },
              { number: 2, baseRefName: "b1" },
            ],
            pin: "pin-1",
          },
        }),
      );

      fireEvent.click(screen.getByRole("button", { name: "Rebase stack" }));

      await waitFor(() => {
        const toast = useUi.getState().toast;
        expect(toast).toBeTruthy();
        expect(toast?.message).toContain("#2");
      });
    });
  });

  describe("focus tooltip and confirm blocking cues", () => {
    it("does not pop a duplicate explainer tooltip when focusing an enabled start button", () => {
      renderBox(makeMergeBox());
      fireEvent.focus(startButton());
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it("marks Confirm data-blocked only after arming when a real blocker exists", async () => {
      renderBox(makeMergeBox());
      fireEvent.click(startButton());
      // During the 300ms arming window: no data-blocked flicker
      expect(confirmButton()?.getAttribute("data-blocked")).toBeNull();
      await armConfirm();
      expect(confirmButton()?.getAttribute("data-blocked")).toBeNull();

      // Clearing the commit headline blocks confirmation after arming
      const titleInput = screen.getByLabelText(/commit title/i);
      fireEvent.change(titleInput, { target: { value: "   " } });
      expect(confirmButton()?.getAttribute("data-blocked")).toBe("true");
    });

    it("keeps merge-start split styling on a disabled start button when 2+ methods exist", () => {
      renderBox(makeMergeBox({ canMerge: false, startActions: [] }));
      expect(startButton().hasAttribute("disabled")).toBe(true);
      expect(startButton().getAttribute("data-has-caret")).toBe("true");
    });

    it("drops merge-start split styling on a disabled start button when only 1 method exists", () => {
      renderBox(
        makeMergeBox({
          canMerge: false,
          startActions: [],
          methods: ["SQUASH"],
          defaultMethod: "SQUASH",
        }),
      );
      expect(startButton().classList.contains("merge-start")).toBe(false);
    });
  });
});

describe("merge confirm row names the identity", () => {
  afterEach(() => {
    acting.login = null;
  });

  it("captions the confirm row 'as @jane' only after step 1", () => {
    acting.login = "jane";
    renderBox();
    expect(screen.queryByText("as @jane")).toBeNull();
    fireEvent.click(startButton());
    const row = confirmButton()!.parentElement!;
    expect(within(row).getByText("as @jane")).toBeTruthy();
  });

  it("has no caption while signed out", () => {
    renderBox();
    fireEvent.click(startButton());
    expect(screen.queryByText(/^as @/)).toBeNull();
  });
});

describe("draft and ready", () => {
  const draftCalls = (): Parameters<StubbedFetch>[] =>
    fetchSpy.mock.calls.filter(([url]) => url.endsWith("/review/draft"));
  const bodyOf = (call: Parameters<StubbedFetch> | undefined): unknown => {
    const body = call?.[1]?.body;
    if (typeof body !== "string") throw new Error("expected a JSON string body");
    return JSON.parse(body);
  };
  const draftBox = makeMergeBox({ isDraft: true, gate: "draft", canMerge: false });
  const offering = (stateActions: StateAction[]) => ({
    checks: { ...makeChecksPayload(), prState: "OPEN" as const, isDraft: true, stateActions },
  });

  it("offers Ready for review where the server offers it, and marks the PR ready", async () => {
    renderBox(draftBox, offering(["mark-ready", "close"]));
    fireEvent.click(screen.getByRole("button", { name: "Ready for review" }));
    await waitFor(() => expect(draftCalls()).toHaveLength(1));
    expect(bodyOf(draftCalls()[0])).toEqual({ draft: false });
  });

  it("offers nothing the server does not, and never Convert to draft (the state menu's)", () => {
    renderBox(draftBox, offering(["close"]));
    expect(screen.queryByRole("button", { name: "Ready for review" })).toBeNull();
    cleanup();
    renderBox(makeMergeBox(), {
      checks: { ...makeChecksPayload(), stateActions: ["convert-to-draft", "close"] },
    });
    expect(screen.queryByRole("button", { name: /draft/i })).toBeNull();
  });

  it("holds Ready for review while the box's read and the checks disagree on the state", () => {
    // Closed outside purr: this box read it, the checks poll has not caught up yet.
    renderBox(
      makeMergeBox({ isDraft: true, prState: "CLOSED" }),
      offering(["mark-ready", "close"]),
    );
    expect(screen.queryByRole("button", { name: "Ready for review" })).toBeNull();
    cleanup();
    // Marked ready outside purr: the box already reads it ready.
    renderBox(makeMergeBox({ isDraft: false }), offering(["mark-ready", "close"]));
    expect(screen.queryByRole("button", { name: "Ready for review" })).toBeNull();
  });

  it("marks the box stale once the draft change lands, so its strip stops saying draft", async () => {
    // The app's own client, which the action invalidates.
    renderBox(draftBox, { ...offering(["mark-ready"]), client: queryClient });
    expect(queryClient.getQueryState(mergeBoxKey(fixtureRef))?.isInvalidated).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Ready for review" }));
    await waitFor(() => expect(draftCalls()).toHaveLength(1));
    await waitFor(() =>
      expect(queryClient.getQueryState(mergeBoxKey(fixtureRef))?.isInvalidated).toBe(true),
    );
  });

  it("disables the merge while a stage change is in flight", async () => {
    const answer = Promise.withResolvers<unknown>();
    fetchSpy.mockImplementation((url) =>
      url.endsWith("/review/draft")
        ? answer.promise
        : Promise.resolve({ ok: true, json: () => Promise.resolve(mergedResponse) }),
    );
    renderBox(makeMergeBox());
    expect(startButton()).toHaveProperty("disabled", false);
    // A stage change started anywhere (the state menu): one in-flight key per PR.
    void setPrDraft(true);
    await waitFor(() => expect(startButton()).toHaveProperty("disabled", true));
    await act(async () => {
      answer.resolve({ ok: true, json: () => Promise.resolve(makeChecksPayload()) });
      await answer.promise;
    });
  });
});
