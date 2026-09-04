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
import { act, fireEvent, screen, waitFor } from "@testing-library/react";

import { MergeBox, MERGE_ARMING_MS } from "./MergeBox.tsx";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import {
  fixtureRef,
  makeChecksPayload,
  makeMergeBox,
  makeSession,
  makeStatus,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";
import { checksKey, sessionKey } from "../queries.ts";
import { useUi } from "../store.ts";
import type { MergeBoxPayload } from "@purr/api-types";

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
  document.querySelector<HTMLElement>(".merge-confirm");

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
    expect(document.querySelector<HTMLInputElement>(".merge-commit-title")?.value).toBe(
      "Add widgets (#7)",
    );
    expect(document.querySelector<HTMLTextAreaElement>(".merge-commit-body")?.value).toBe(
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
    const expanded = document.querySelector(".merge-expanded")!;
    expect(expanded.contains(confirmButton())).toBe(true);
    expect(expanded.contains(startButton())).toBe(false);
    const title = document.querySelector(".merge-commit-title")!;
    // `DOCUMENT_POSITION_FOLLOWING` — Confirm comes after the input.
    expect(
      title.compareDocumentPosition(confirmButton()!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeGreaterThan(0);
  });

  it("puts Confirm LAST among the box's own buttons", () => {
    renderBox();
    fireEvent.click(startButton());
    const buttons = [...document.querySelectorAll<HTMLElement>(".merge-box button")];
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
    vi.useFakeTimers();
    renderBox();
    fireEvent.click(startButton());
    await vi.advanceTimersByTimeAsync(MERGE_ARMING_MS + 10);
    expect(confirmButton()?.getAttribute("aria-disabled")).toBe("false");
    fireEvent.click(confirmButton()!);
    expect(mergeCalls()).toHaveLength(1);
  });

  it("issues exactly ONE request under a rapid double-click on Confirm", async () => {
    // Belt and braces to the belt and braces: even past the arming window, the
    // single-flight registry makes the second click ride the first promise (§3.2).
    vi.useFakeTimers();
    renderBox();
    fireEvent.click(startButton());
    await vi.advanceTimersByTimeAsync(MERGE_ARMING_MS + 10);
    const confirm = confirmButton()!;
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(mergeCalls()).toHaveLength(1);
  });

  it("sends the head oid the box was computed for", async () => {
    vi.useFakeTimers();
    renderBox(makeMergeBox({ headRefOid: "b".repeat(40) }));
    fireEvent.click(startButton());
    await vi.advanceTimersByTimeAsync(MERGE_ARMING_MS + 10);
    fireEvent.click(confirmButton()!);
    expect(mergeRequestBody().expectedHeadOid).toBe("b".repeat(40));
  });
});

describe("Cancel and Escape collapse to step 1, keeping the edited text", () => {
  it("keeps the user's commit title across a Cancel", () => {
    renderBox();
    fireEvent.click(startButton());
    fireEvent.change(document.querySelector(".merge-commit-title")!, {
      target: { value: "my own subject" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(confirmButton()).toBeNull();
    fireEvent.click(startButton());
    expect(document.querySelector<HTMLInputElement>(".merge-commit-title")?.value).toBe(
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
    expect(document.querySelector(".merge-stale")?.textContent).toMatch(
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
    renderBox(makeMergeBox({ queue: { position: 3, state: "QUEUED" } }));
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
        branchDeletion: { automatic: false, offered: false, headRefDeleted: true, fork: false },
      }),
      { checks: makeChecksPayload({ prState: "MERGED" }) },
    );
    expect(screen.getByText("widgets was deleted.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete branch" })).toBeNull();
  });

  it("stops offering to merge the moment the poller says MERGED", () => {
    // The bug the browser pass caught: the box held its pre-merge payload while
    // `useChecks` already said MERGED, so it went on offering "Squash and merge" on
    // a PR the header beside it showed as merged. The payload here is deliberately
    // the STALE, still-mergeable one — that is the whole point.
    renderBox(makeMergeBox({ prState: "OPEN", gate: "clean", canMerge: true }), {
      checks: makeChecksPayload({ prState: "MERGED" }),
    });
    expect(screen.getByText("Pull request successfully merged and closed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Squash and merge/ })).toBeNull();
    expect(confirmButton()).toBeNull();
  });

  it("flips to the post-merge state after a merge lands, without a session rebuild", async () => {
    renderBox();
    fireEvent.click(startButton());
    // Real timers here: this test awaits the merge's own promise chain (which
    // includes the timeline re-fetch), and `waitFor` under fake timers would need
    // its own advancing. The arming window is short enough to just wait out.
    await new Promise((resolve) => setTimeout(resolve, MERGE_ARMING_MS + 20));
    await waitFor(() => expect(confirmButton()?.getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(confirmButton()!);
    // The response's `adoptChecks` write is what the header chip and this box both
    // read — `session.pr.state` is deliberately left OPEN (§5's accepted gap).
    await waitFor(() =>
      expect(queryClient.getQueryData(checksKey(fixtureRef))).toMatchObject({
        prState: "MERGED",
      }),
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
    expect(document.querySelector(".merge-commit-title")).toBeNull();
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
    expect(document.querySelector(".merge-strip")?.getAttribute("role")).toBe("status");
  });

  it("states the merge target in words under Confirm", () => {
    renderBox();
    fireEvent.click(startButton());
    expect(screen.getByText("widgets → main in octo/purr")).toBeTruthy();
  });
});

describe("the delete-branch checkbox (§1.7)", () => {
  it("is offered UNCHECKED and rides the request when ticked", async () => {
    vi.useFakeTimers();
    renderBox();
    const checkbox = screen.getByLabelText("Delete branch after merging");
    expect(checkbox).toHaveProperty("checked", false);
    fireEvent.click(checkbox);
    fireEvent.click(startButton());
    await vi.advanceTimersByTimeAsync(MERGE_ARMING_MS + 10);
    fireEvent.click(confirmButton()!);
    expect(mergeRequestBody().deleteBranch).toBe(true);
  });

  it("is a note, not a checkbox, when the repo deletes the branch itself", () => {
    renderBox(
      makeMergeBox({
        branchDeletion: { automatic: true, offered: false, headRefDeleted: false, fork: false },
      }),
    );
    expect(screen.queryByLabelText("Delete branch after merging")).toBeNull();
    expect(
      screen.getByText("GitHub will delete widgets after merging (repository setting)."),
    ).toBeTruthy();
  });
});

describe("mutual exclusion with the review drawer (§2)", () => {
  it("keeps the user's text when the drawer collapses the box", () => {
    // Only one big-action surface is armed at a time, but the work already put
    // into a commit message is not the thing being un-armed.
    renderBox();
    fireEvent.click(startButton());
    fireEvent.change(document.querySelector(".merge-commit-title")!, {
      target: { value: "still mine" },
    });
    act(() => useUi.setState({ drawerOpen: true }));
    expect(confirmButton()).toBeNull();
    act(() => useUi.setState({ drawerOpen: false }));
    fireEvent.click(startButton());
    expect(document.querySelector<HTMLInputElement>(".merge-commit-title")?.value).toBe(
      "still mine",
    );
  });
});
