import type { ReactElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { prReadScope } from "../lib/prRef.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  type RenderResult,
} from "@testing-library/react";
import type { PrChecksPayload, ReviewerStatusPayload, ReviewStatePayload } from "@purr/api-types";

import {
  emptyChecksPayload,
  fixtureRef,
  makeReviewState,
  resetUi,
  testRef,
} from "../test/fixtures.tsx";
import * as actions from "../actions.ts";
import { exactTime } from "../lib/time.ts";
import { checksKey, mentionableKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { projectChecks } from "../queries/checksMutations.ts";
import { userProfileKey } from "../queries/keys.ts";
import { useUi } from "../store.ts";
import { ReviewStatusPill } from "./ReviewStatusPill.tsx";
import { iconText } from "../test/iconText.ts";

/**
 * `ReviewStatusPill` renders `PersonPicker`'s "Add reviewer…" row inside its
 * popover (absorbed from `ReviewerStrip.tsx`, which this component replaces
 * outright), which reads react-query (`useMentionable`) — so every render
 * here needs a `QueryClientProvider` ancestor, which this file's shared
 * `queryClient` singleton (also read/written directly by several tests
 * below) provides. Shadows the plain `render` import so every existing call
 * site below needs no change.
 */
const render = (ui: ReactElement): RenderResult =>
  rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });

/** A `DOMRect`-shaped stub — jsdom's real `getBoundingClientRect` always
 * returns an all-zero rect (no layout engine), which makes every element's
 * rect trivially agree with every other's; a geometry test needs a REAL,
 * distinguishable rect to mean anything (see the C2 pointermove test). */
const stubRect = (left: number, top: number, right: number, bottom: number): DOMRect => ({
  x: left,
  y: top,
  width: right - left,
  height: bottom - top,
  top,
  left,
  right,
  bottom,
  toJSON: () => ({}),
});

/**
 * A fetch stub that holds the re-request POST open until `release` is called.
 * These tests drive the REAL action at the fetch level rather than mocking
 * `requestReviewerAgain`: the mocked versions of the two tests below could not
 * see the guard at all (they exercised a component-local `useState` that no
 * longer exists), and would have passed with the guard deleted outright.
 */
const heldRequest = (): {
  spy: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>>;
  release: () => void;
  posts: () => number;
} => {
  // Assigned synchronously by the Promise executor below, hence the assertion.
  let unblock!: () => void;
  const held = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const payload: PrChecksPayload = emptyChecksPayload;
  const spy = vi.fn((url: string) =>
    url.includes("/review/reviewers/request")
      ? held.then(() => ({ ok: true, json: () => Promise.resolve(payload) }))
      : Promise.resolve({ ok: true, json: () => Promise.resolve(payload) }),
  );
  return {
    spy,
    release: () => unblock(),
    posts: () => spy.mock.calls.filter(([url]) => url.includes("/review/reviewers/request")).length,
  };
};

/** Focus opens the pill's popover instantly (hoverDelayMs: 0), same as the
 * checks chip — the per-reviewer rows and their actions live inside it. */
const openPopover = (container: HTMLElement): HTMLElement => {
  const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]");
  if (!pill) throw new Error("no review pill rendered");
  fireEvent.focus(pill);
  const popover = container.querySelector<HTMLElement>("[data-reviewer-popover]");
  if (!popover) throw new Error("popover did not open");
  return popover;
};

const requestButton = (container: HTMLElement): HTMLButtonElement => {
  const button = container.querySelector<HTMLButtonElement>('[data-reviewer-action="rerequest"]');
  if (!button) throw new Error("no re-request button rendered");
  return button;
};

const removeButton = (container: HTMLElement): HTMLButtonElement => {
  const button = container.querySelector<HTMLButtonElement>('[data-reviewer-action="remove"]');
  if (!button) throw new Error("no remove button rendered");
  return button;
};

/**
 * A `ButtonProgress` (components/Spinner.tsx) button's currently-shown
 * label: both the idle and busy slots are always in the DOM (so the button
 * never resizes swapping between them), toggled via `aria-hidden` — so
 * `button.textContent` concatenates BOTH labels, and only the slot NOT
 * `aria-hidden` is the one actually visible/announced.
 */
const activeLabel = (button: HTMLElement): string | null =>
  button.querySelector("[data-visually-hidden], .visually-hidden")?.textContent ??
  button.querySelector('[aria-hidden="false"]')?.textContent ??
  null;

/**
 * A REAL pointer-driven click — pointerdown, mousedown, the browser's own
 * focus-follows-mousedown, pointerup, mouseup, click — as opposed to
 * `fireEvent.click`, which fires only the `click` event itself and never
 * exercises `pointerdown`/`focus` at all. The "clicking Add reviewer just
 * closes the popup" regression lived entirely in that gap: `useTooltip`'s
 * `onPointerDown` (and the `onBlur` a real mousedown's focus shift triggers)
 * only ever fire for events `fireEvent.click` never dispatches — a test
 * built on it could not have caught the bug, or verify the fix.
 *
 * EACH native event gets its OWN `act()` call, not one `act()` wrapping the
 * whole sequence (adversarial review, C3): a single `act()` around all six
 * dispatches lets React batch every resulting state update into ONE commit
 * at the very end, so `pointerdown`'s own `setOpen(false)` (were the
 * `onPointerDown` guard to regress) would never be OBSERVABLE mid-sequence —
 * it'd be overwritten by `.focus()`'s `setOpen(true)` before React ever
 * committed the intermediate state, and deleting the guard entirely would
 * still pass every test. A real browser commits each event's effects before
 * dispatching the next; one `act()` per event reproduces that, so a
 * regressed guard actually fails these tests instead of passing them
 * vacuously.
 */
const dispatchInOwnAct = (element: HTMLElement, event: Event): void => {
  act(() => {
    element.dispatchEvent(event);
  });
};

const realClick = (element: HTMLElement): void => {
  const rect = element.getBoundingClientRect();
  const point = { clientX: rect.left + 1, clientY: rect.top + 1 };
  dispatchInOwnAct(
    element,
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerType: "mouse",
      ...point,
    }),
  );
  dispatchInOwnAct(
    element,
    new MouseEvent("mousedown", { bubbles: true, cancelable: true, ...point }),
  );
  act(() => {
    element.focus();
  });
  dispatchInOwnAct(
    element,
    new PointerEvent("pointerup", {
      bubbles: true,
      cancelable: true,
      pointerType: "mouse",
      ...point,
    }),
  );
  dispatchInOwnAct(
    element,
    new MouseEvent("mouseup", { bubbles: true, cancelable: true, ...point }),
  );
  dispatchInOwnAct(element, new MouseEvent("click", { bubbles: true, cancelable: true, ...point }));
};

/** Sets a REACT-CONTROLLED input's value through the native setter (bypasses
 * React's internal value-tracker) and fires a real `input` event — the same
 * trick a real keystroke's browser behavior amounts to; plain
 * `input.value = x` followed by a dispatched `input` event does NOT trigger
 * React's `onChange` (React diffs against its own tracked previous value,
 * which the direct assignment never updates). See `realClick`'s doc on why
 * this needs `act()`. */
const typeInto = (input: HTMLInputElement, value: string): void => {
  act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

/** A real, bubbling `keydown` — reaches both React's delegated `onKeyDown`
 * and `dismissStack`'s document-level CAPTURE listener, exactly like an
 * actual keypress. See `realClick`'s doc on why this needs `act()`. */
const pressKey = (element: HTMLElement, key: string): void => {
  act(() => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
};

/** A real `.focus()` call (not `fireEvent.focus`, which never moves
 * `document.activeElement` or fires a genuine `blur`/`focusout` on whatever
 * WAS focused — see this file's module doc and the `realClick` doc above on
 * why that gap matters here specifically). Wrapped in `act()` for the same
 * reason as `realClick`. */
const realFocus = (element: HTMLElement): void => {
  act(() => {
    element.focus();
  });
};

const reviewer = (overrides: Partial<ReviewerStatusPayload> = {}): ReviewerStatusPayload => ({
  login: "alice",
  state: "REQUESTED",
  reviewedCommitOid: null,
  stale: false,
  submittedAt: null,
  ...overrides,
});

/** A review state carrying exactly these reviewers, with `decision` and the
 * per-state login lists derived the same way `deriveReviewState` would —
 * these are UI fixtures, not a re-implementation of the server's decision
 * table, so only the fields `ReviewStatusPill` actually reads are filled in
 * consistently per test. */
const reviewWith = (
  reviewers: ReviewerStatusPayload[],
  overrides: Partial<ReviewStatePayload> = {},
): ReviewStatePayload =>
  makeReviewState({
    reviewers,
    approvedBy: reviewers.filter((r) => r.state === "APPROVED").map((r) => r.login),
    changesRequestedBy: reviewers
      .filter((r) => r.state === "CHANGES_REQUESTED")
      .map((r) => r.login),
    commentedBy: reviewers.filter((r) => r.state === "COMMENTED").map((r) => r.login),
    dismissed: reviewers.filter((r) => r.state === "DISMISSED").map((r) => r.login),
    awaiting: reviewers.filter((r) => r.state === "REQUESTED").map((r) => r.login),
    decision: reviewers.some((r) => r.state === "CHANGES_REQUESTED")
      ? "changes_requested"
      : reviewers.some((r) => r.state === "APPROVED")
        ? "approved"
        : reviewers.some((r) => r.state === "COMMENTED")
          ? "commented"
          : reviewers.some((r) => r.state === "REQUESTED")
            ? "requested"
            : "none",
    ...overrides,
  });

/** Renders the pill and opens its popover onto alice's re-request button. */
const renderOpen = (reviewers: ReviewerStatusPayload[], viewerLogin?: string): RenderResult => {
  const result = render(
    <ReviewStatusPill review={reviewWith(reviewers)} viewerLogin={viewerLogin ?? null} />,
  );
  openPopover(result.container);
  return result;
};

describe("ReviewStatusPill", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef });
    queryClient.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    // `vi.spyOn(actions, …)` in the argument-passing test below would otherwise
    // stay installed for the rest of the file, and every fetch-level test here
    // would silently exercise the mock instead of the real action.
    vi.restoreAllMocks();
  });

  it("still renders the pill for an empty, all-none review state, worded as an invitation to add one", () => {
    // Reviewer management became a sanctioned mutation (v2.6 addendum) —
    // adding the FIRST reviewer has to be reachable from somewhere, so the
    // pill no longer disappears just because purr's verdict has nothing to
    // say AND nobody has been asked yet.
    const { container } = render(
      <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
    );
    expect(container.querySelector("[data-reviewer-pill]")!.textContent).toBe("Add reviewer");
  });

  // F7 (adversarial review): the "Add reviewer" invitation makes no sense
  // while `locked` withholds the "Add reviewer…" row itself (a MERGED/
  // CLOSED PR, or an unknown viewer) — it invited a click into a popover
  // with nothing to do. "No reviewers" states the same fact honestly.
  it("says 'No reviewers', not 'Add reviewer', for an empty review state while locked (F7)", () => {
    const { container } = render(
      <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" locked />,
    );
    expect(container.querySelector("[data-reviewer-pill]")!.textContent).toBe("No reviewers");
    const popover = openPopover(container);
    expect(popover.querySelectorAll("[data-reviewer-row]")).toHaveLength(0);
    expect(popover.textContent).not.toContain("Add reviewer");
  });

  describe("popover — every reviewer, their state, and the actions", () => {
    it("exposes the popover as a disclosure dialog, and the pill's name is its visible text", () => {
      // NOT role=tooltip/aria-describedby: that flattens the rows to a
      // description string, and a screen reader would never hear the
      // re-request BUTTONS inside. No aria-label either — the accessible
      // name must contain the visible text (WCAG label-in-name).
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([reviewer({ login: "octouser", state: "APPROVED" })])}
          viewerLogin="octouser"
        />,
      );
      const pill = container.querySelector("[data-reviewer-pill]")!;
      expect(pill.getAttribute("aria-label")).toBeNull();
      expect(pill.getAttribute("aria-describedby")).toBeNull();
      expect(pill.getAttribute("aria-haspopup")).toBe("dialog");
      expect(pill.getAttribute("aria-expanded")).toBe("false");
      fireEvent.focus(pill);
      expect(pill.getAttribute("aria-expanded")).toBe("true");
      const popover = container.querySelector("[data-reviewer-popover]")!;
      expect(popover.getAttribute("role")).toBe("dialog");
      expect(popover.getAttribute("aria-label")).toBe("Reviewers");
      expect(pill.getAttribute("aria-controls")).toBe(popover.id);
    });

    it("lists every reviewer with their state on focus", () => {
      // Passed already in `computeReviewers`' own display order (changes,
      // approved, requested) — the fixture doesn't re-sort; the real server
      // response (`deriveReviewState`) already arrives sorted.
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([
            reviewer({ login: "bob", state: "CHANGES_REQUESTED" }),
            reviewer({ login: "alice", state: "APPROVED" }),
            reviewer({ login: "carol", state: "REQUESTED" }),
          ])}
          viewerLogin="octouser"
        />,
      );
      const popover = openPopover(container);
      const rows = [...popover.querySelectorAll("[data-reviewer-row]")].map(
        (row) => row.textContent,
      );
      expect(rows).toHaveLength(3);
      expect(rows[0]).toContain("bob");
      expect(rows[0]).toContain("requested changes");
      expect(rows[1]).toContain("alice");
      expect(rows[1]).toContain("approved");
      expect(rows[2]).toContain("carol");
      expect(rows[2]).toContain("review requested");
    });

    it("marks a stale review in its row and dashes the pill border", () => {
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([reviewer({ login: "alice", state: "APPROVED", stale: true })])}
          viewerLogin="octouser"
        />,
      );
      expect(container.querySelector("[data-stale]")).toBeTruthy();
      expect(openPopover(container).textContent).toContain("stale");
    });

    it("shows no re-request button for a bare request or a pending review", () => {
      // A bare REQUESTED/PENDING reviewer alone never gives the pill a
      // decision of its own (§1.4 rule 5, "none") — paired with an approval
      // so the pill actually renders, and only that one row's button is
      // asserted absent.
      for (const state of ["REQUESTED", "PENDING"] as const) {
        const { container, unmount } = render(
          <ReviewStatusPill
            review={reviewWith(
              [reviewer({ login: "alice", state }), reviewer({ login: "bob", state: "APPROVED" })],
              { decision: "approved", approvedBy: ["bob"] },
            )}
            viewerLogin="octouser"
          />,
        );
        const popover = openPopover(container);
        const aliceRow = [...popover.querySelectorAll("[data-reviewer-row]")].find((row) =>
          row.textContent?.includes("alice"),
        )!;
        expect(aliceRow.querySelector('[data-reviewer-action="rerequest"]'), state).toBeNull();
        unmount();
      }
    });

    it("shows a re-request button for every completed review (approved, changes requested, commented, dismissed)", () => {
      for (const state of ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"] as const) {
        const { container, unmount } = render(
          <ReviewStatusPill review={reviewWith([reviewer({ state })])} viewerLogin="octouser" />,
        );
        openPopover(container);
        expect(container.querySelector('[data-reviewer-action="rerequest"]'), state).toBeTruthy();
        unmount();
      }
    });

    it("marks the viewer's own row and gives it no action — you can't re-request your own review", () => {
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([
            reviewer({ login: "octouser", state: "APPROVED" }),
            reviewer({ login: "alice", state: "APPROVED" }),
          ])}
          viewerLogin="octouser"
        />,
      );
      const popover = openPopover(container);
      const rows = [...popover.querySelectorAll("[data-reviewer-row]")];
      expect(rows[0]!.textContent).toContain("octouser (you)");
      expect(rows[0]!.querySelector('[data-reviewer-action="rerequest"]')).toBeNull();
      expect(rows[1]!.querySelector('[data-reviewer-action="rerequest"]')).toBeTruthy();
    });

    // F6 (adversarial review): the "(you)" mark and the re-request gate
    // were both a case-sensitive `===`/`!==` — a viewer logged in with
    // different case than their own row's login (e.g. GitHub returning
    // "OctoUser" in `latestReviews` for a viewer session as "octouser")
    // neither saw "(you)" nor had their own re-request button correctly
    // withheld.
    it("marks the viewer's own row (and withholds its action) even when the case differs", () => {
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([reviewer({ login: "OctoUser", state: "APPROVED" })])}
          viewerLogin="octouser"
        />,
      );
      const popover = openPopover(container);
      const row = popover.querySelector("[data-reviewer-row]")!;
      expect(row.textContent).toContain("(you)");
      expect(row.querySelector('[data-reviewer-action="rerequest"]')).toBeNull();
    });

    it("shows a GitHub App reviewer's own avatar, looked up by its [bot] login", () => {
      queryClient.setQueryData(
        userProfileKey(prReadScope(fixtureRef), "copilot-pull-request-reviewer[bot]"),
        {
          login: "Copilot",
          avatarUrl: "https://avatars.githubusercontent.com/in/946600?v=4",
        },
      );
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([
            reviewer({ login: "copilot-pull-request-reviewer", isBot: true, state: "COMMENTED" }),
          ])}
          viewerLogin="octouser"
        />,
      );
      const row = openPopover(container).querySelector("[data-reviewer-row]")!;
      expect(row.querySelector("img")?.getAttribute("src")).toBe(
        "https://avatars.githubusercontent.com/in/946600?v=4&s=32",
      );
      // Re-requesting resolves a USER by login, which could ask a human
      // sharing the App's login: the action is withheld for a bot.
      expect(row.querySelector('[data-reviewer-action="rerequest"]')).toBeNull();
    });

    it("offers NO re-request actions while the viewer is unknown — any row could be the viewer's own", () => {
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([
            reviewer({ login: "octouser", state: "APPROVED" }),
            reviewer({ login: "alice", state: "CHANGES_REQUESTED" }),
          ])}
          viewerLogin={null}
        />,
      );
      const popover = openPopover(container);
      expect(popover.querySelectorAll("[data-reviewer-row]")).toHaveLength(2);
      expect(popover.querySelector('[data-reviewer-action="rerequest"]')).toBeNull();
    });

    it("shows the latest-review summary line above the reviewer rows", () => {
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([reviewer({ login: "carol", state: "CHANGES_REQUESTED" })], {
            latest: {
              login: "carol",
              state: "CHANGES_REQUESTED",
              submittedAt: new Date().toISOString(),
              stale: false,
            },
          })}
          viewerLogin="octouser"
        />,
      );
      const popover = openPopover(container);
      expect(popover.textContent).toContain("Latest: carol requested changes");
    });

    it("shows a 'GitHub: review required' line only when reviewRequired is set", () => {
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([reviewer({ login: "alice", state: "REQUESTED" })], {
            decision: "requested",
            awaiting: ["alice"],
            reviewRequired: true,
          })}
          viewerLogin="octouser"
        />,
      );
      expect(openPopover(container).textContent).toContain("GitHub: review required");
    });

    // F9 (adversarial review): GitHub's `reviewDecision` can still read
    // REVIEW_REQUIRED on a MERGED/CLOSED PR or a draft one — `Header.tsx`
    // computes `reviewRequiredApplies` from the PR's own lifecycle/draft
    // state and passes it down; this line must not render when it's false,
    // regardless of what `review.reviewRequired` itself says.
    it("withholds 'GitHub: review required' when reviewRequiredApplies is false (merged/closed/draft)", () => {
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([reviewer({ login: "alice", state: "REQUESTED" })], {
            decision: "requested",
            awaiting: ["alice"],
            reviewRequired: true,
          })}
          viewerLogin="octouser"
          reviewRequiredApplies={false}
        />,
      );
      expect(openPopover(container).textContent).not.toContain("GitHub: review required");
    });

    it("shows the §1.5 fallback line when GitHub disagrees and purr has no names", () => {
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([], { githubDecision: "APPROVED" })}
          viewerLogin="octouser"
        />,
      );
      expect(iconText(container.querySelector("[data-reviewer-pill]")!)).toBe("[check]approved");
      expect(openPopover(container).textContent).toContain("per GitHub; reviewer not listed");
    });
  });

  describe("re-request action — real action through a fetch stub", () => {
    it("clicking re-request calls the action with that reviewer's login", async () => {
      const spy = vi.spyOn(actions, "requestReviewerAgain").mockResolvedValue(undefined);
      const { container } = renderOpen(
        [reviewer({ login: "alice", state: "APPROVED" })],
        "octouser",
      );
      fireEvent.click(requestButton(container));
      await waitFor(() => expect(spy).toHaveBeenCalledWith("alice"));
    });

    it("disables the button and shows a pending label while the request is in flight", async () => {
      const { spy, release } = heldRequest();
      vi.stubGlobal("fetch", spy);
      const { container } = renderOpen(
        [reviewer({ login: "alice", state: "APPROVED" })],
        "octouser",
      );
      const button = requestButton(container);
      fireEvent.click(button);
      await waitFor(() => expect(button.disabled).toBe(true));
      expect(activeLabel(button)).toBe("requesting…");
      release();
      await waitFor(() => expect(button.disabled).toBe(false));
      expect(activeLabel(button)).toBe("re-request");
      expect(iconText(button)).toContain("[rotate-cw]re-request");
    });

    it("a second click while pending does not fire a second request (single-flight)", async () => {
      const { spy, release, posts } = heldRequest();
      vi.stubGlobal("fetch", spy);
      const { container } = renderOpen(
        [reviewer({ login: "alice", state: "APPROVED" })],
        "octouser",
      );
      const button = requestButton(container);
      // Two clicks in ONE task: React has not re-rendered the disabled attribute
      // yet, so only the action-layer guard can drop the second — which is the
      // guarantee this test is named for.
      fireEvent.click(button);
      fireEvent.click(button);
      await waitFor(() => expect(posts()).toBe(1));
      release();
      await waitFor(() => expect(button.disabled).toBe(false));
      expect(posts()).toBe(1);
    });

    it("a popover REOPENED mid-request still reads as pending, and its click is a no-op", async () => {
      // The registry (not component state) carries the pending flag: the
      // popover unmounts on every close, and a pill remounted on a tab
      // switch must still show the in-flight request as pending — same
      // lesson as the old per-chip button (see requestReviewerAgain's doc).
      const { spy, release, posts } = heldRequest();
      vi.stubGlobal("fetch", spy);
      const first = renderOpen([reviewer({ login: "alice", state: "APPROVED" })], "octouser");
      fireEvent.click(requestButton(first.container));
      await waitFor(() => expect(requestButton(first.container).disabled).toBe(true));
      first.unmount();
      const second = renderOpen([reviewer({ login: "alice", state: "APPROVED" })], "octouser");
      const remounted = requestButton(second.container);
      expect(remounted.disabled).toBe(true);
      expect(activeLabel(remounted)).toBe("requesting…");
      release();
      await waitFor(() => expect(requestButton(second.container).disabled).toBe(false));
      expect(posts()).toBe(1);
    });

    it("keys the guard per PR, so the same login stays actionable on another PR", async () => {
      const { spy, release, posts } = heldRequest();
      vi.stubGlobal("fetch", spy);
      const { container } = renderOpen(
        [reviewer({ login: "alice", state: "APPROVED" })],
        "octouser",
      );
      fireEvent.click(requestButton(container));
      await waitFor(() => expect(requestButton(container).disabled).toBe(true));
      // Same reviewer, different PR: a login can be requested on several at once.
      useUi.setState({ pr: testRef(8) });
      await waitFor(() => expect(requestButton(container).disabled).toBe(false));
      fireEvent.click(requestButton(container));
      await waitFor(() => expect(posts()).toBe(2));
      release();
    });

    it("projects the refreshed checks payload and toasts on success", async () => {
      const payload: PrChecksPayload = {
        ...emptyChecksPayload,
        review: reviewWith([reviewer({ login: "alice", state: "REQUESTED" })], {
          decision: "requested",
          awaiting: ["alice"],
        }),
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(payload) })),
      );
      const { container } = renderOpen(
        [reviewer({ login: "alice", state: "APPROVED" })],
        "octouser",
      );
      fireEvent.click(requestButton(container));
      await waitFor(() =>
        expect(
          projectChecks(queryClient, fixtureRef, queryClient.getQueryData(checksKey(fixtureRef))),
        ).toEqual(payload),
      );
      expect(useUi.getState().toast?.message).toBe("Review re-requested from alice");
    });

    it("toasts the failure and re-enables the button when the request fails", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve({ ok: false, json: () => Promise.resolve({ error: "gh said no" }) }),
        ),
      );
      const { container } = renderOpen(
        [reviewer({ login: "alice", state: "APPROVED" })],
        "octouser",
      );
      fireEvent.click(requestButton(container));
      await waitFor(() =>
        expect(useUi.getState().toast?.message).toBe("Re-request review failed: gh said no"),
      );
      expect(requestButton(container).disabled).toBe(false);
    });
  });

  describe("remove — a still-pending REQUEST only, never a submitted (or in-progress) review", () => {
    it("shows the remove button for a REQUESTED row, never for a completed review", () => {
      const { container: requested } = render(
        <ReviewStatusPill
          review={reviewWith([reviewer({ state: "REQUESTED" })])}
          viewerLogin="octouser"
        />,
      );
      openPopover(requested);
      expect(requested.querySelector('[data-reviewer-action="remove"]')).toBeTruthy();

      for (const state of ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"] as const) {
        const { container, unmount } = render(
          <ReviewStatusPill review={reviewWith([reviewer({ state })])} viewerLogin="octouser" />,
        );
        openPopover(container);
        // Honest UI: GitHub has no "un-submit a review" API, so a completed
        // review's row offers re-request, never removal.
        expect(container.querySelector('[data-reviewer-action="remove"]'), state).toBeNull();
        expect(container.querySelector('[data-reviewer-action="rerequest"]'), state).toBeTruthy();
        unmount();
      }
    });

    // F14 (adversarial review): `PENDING` is a real GitHub state (a review
    // started but not yet submitted) — not, as this file previously
    // assumed, close enough to `REQUESTED` to offer the same "×". There is
    // no review REQUEST behind a `PENDING` row for `DELETE
    // .../requested_reviewers` to withdraw, so it gets neither action:
    // read-only, same treatment `hasCompletedReview` already gives a bare
    // `REQUESTED` row for re-request (not yet answered either way).
    it("offers NEITHER remove nor re-request for a PENDING row (F14)", () => {
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([reviewer({ state: "PENDING" })])}
          viewerLogin="octouser"
        />,
      );
      openPopover(container);
      expect(container.querySelector('[data-reviewer-action="remove"]')).toBeNull();
      expect(container.querySelector('[data-reviewer-action="rerequest"]')).toBeNull();
    });

    it("clicking remove calls removeReviewer with that login", async () => {
      const spy = vi.spyOn(actions, "removeReviewer").mockResolvedValue(undefined);
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([reviewer({ login: "alice", state: "REQUESTED" })])}
        />,
      );
      openPopover(container);
      fireEvent.click(removeButton(container));
      await waitFor(() => expect(spy).toHaveBeenCalledWith("alice"));
    });

    it("disables the remove button while in flight, and a second click is single-flighted", async () => {
      let unblock!: () => void;
      const held = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const payload: PrChecksPayload = emptyChecksPayload;
      const spy = vi.fn((url: string) =>
        url.includes("/review/reviewers") && url.endsWith("/review/reviewers")
          ? held.then(() => ({ ok: true, json: () => Promise.resolve(payload) }))
          : Promise.resolve({ ok: true, json: () => Promise.resolve(payload) }),
      );
      vi.stubGlobal("fetch", spy);
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([reviewer({ login: "alice", state: "REQUESTED" })])}
        />,
      );
      openPopover(container);
      const button = removeButton(container);
      fireEvent.click(button);
      fireEvent.click(button);
      // Re-queried, not the original `button` reference: disabling this
      // button now toggles `<Tooltip>`'s own disabled-vs-enabled branch
      // (it wraps a disabled trigger in a `tooltip-disabled-wrap` span,
      // since a disabled element can't fire hover/focus itself — see
      // `Tooltip.tsx`'s doc), which unmounts and remounts the `<button>`
      // rather than just toggling its `disabled` attribute in place.
      await waitFor(() => expect(removeButton(container).disabled).toBe(true));
      expect(spy.mock.calls.filter(([url]) => url.endsWith("/review/reviewers"))).toHaveLength(1);
      unblock();
      await waitFor(() => expect(removeButton(container).disabled).toBe(false));
    });

    it("shows a spinner (not the static X icon) while removing, with the aria-label unchanged", async () => {
      let unblock!: (value: { ok: boolean; json: () => Promise<unknown> }) => void;
      const held = new Promise<{ ok: boolean; json: () => Promise<unknown> }>((resolve) => {
        unblock = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          url.endsWith("/review/reviewers")
            ? held
            : Promise.resolve({ ok: true, json: () => Promise.resolve(emptyChecksPayload) }),
        ),
      );
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([reviewer({ login: "alice", state: "REQUESTED" })])}
        />,
      );
      openPopover(container);
      expect(removeButton(container).querySelector("[data-spinner]")).toBeNull();
      expect(iconText(removeButton(container))).toBe("[x]");
      fireEvent.click(removeButton(container));
      await waitFor(() =>
        expect(removeButton(container).querySelector("[data-spinner]")).toBeTruthy(),
      );
      expect(iconText(removeButton(container))).not.toContain("[x]");
      expect(removeButton(container).getAttribute("aria-label")).toBe(
        "Remove the review request for alice",
      );

      // A genuine network failure rolls the optimistic removal back — the
      // row survives, so the button returns to its static "×".
      unblock({ ok: false, json: () => Promise.resolve({ error: "boom" }) });
      await waitFor(() =>
        expect(removeButton(container).querySelector("[data-spinner]")).toBeNull(),
      );
      expect(iconText(removeButton(container))).toBe("[x]");
      expect(removeButton(container).getAttribute("aria-label")).toBe(
        "Remove the review request for alice",
      );
    });
  });

  describe("add reviewer — typeahead over the repo's mentionable users", () => {
    it("shows an 'Add reviewer…' input in the popover even with zero reviewers", () => {
      const { container } = render(
        <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
      );
      const popover = openPopover(container);
      expect(popover.querySelector<HTMLInputElement>("[data-person-picker-input]")).toBeTruthy();
    });

    it("picking a candidate calls addReviewer with the picked login, via the SAME /mentionable data every composer uses (no extra gh call)", async () => {
      queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [{ login: "dana", name: "Dana" }],
      });
      const spy = vi.spyOn(actions, "addReviewer").mockResolvedValue(undefined);
      const { container } = render(
        <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
      );
      const popover = openPopover(container);
      const input = popover.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "dan" } });
      // Portaled to `document.body` (see PersonPicker.tsx's module doc) —
      // NOT a descendant of `popover` any more, which is exactly the fix:
      // escaping the popover's own `overflow: auto` row list so the
      // candidates aren't clipped/scrolled inside it.
      const option = await waitFor(() => {
        const found = document.body.querySelector<HTMLButtonElement>("[data-person-picker-option]");
        if (!found) throw new Error("no candidate rendered yet");
        return found;
      });
      expect(option.textContent).toContain("dana");
      fireEvent.mouseDown(option);
      await waitFor(() => expect(spy).toHaveBeenCalledWith("dana"));
    });

    describe("real event sequence — click doesn't close, overflow escapes the popover", () => {
      it("a REAL click on the Add reviewer… input does not close the popover (regression: pointerdown/focusout bubbling from inside)", () => {
        const { container } = render(
          <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
        realFocus(pill);
        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();

        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);

        // The click must not have unmounted the popover (and, with it, the
        // input it just focused) — `useTooltip`'s `onPointerDown`/`onBlur`
        // used to fire from this bubbled pointerdown/focusout, closing the
        // whole dialog before the input was ever reachable.
        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();
        expect(document.activeElement).toBe(input);
      });

      it("typing, arrowing to a candidate, and Enter sends the add-reviewer request for whichever candidate the arrow landed on — the popover stays open and reachable throughout", async () => {
        queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
          users: [
            { login: "amanda", name: "Amanda" },
            { login: "amy", name: "Amy" },
          ],
        });
        const spy = vi.spyOn(actions, "addReviewer").mockResolvedValue(undefined);
        const { container } = render(
          <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
        realFocus(pill);

        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);
        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();

        typeInto(input, "am");
        const options = await waitFor(() => {
          const found = [
            ...document.body.querySelectorAll<HTMLElement>("[data-person-picker-option]"),
          ];
          if (found.length < 2) throw new Error("candidates not rendered yet");
          return found;
        });
        // Still open through typing — the fix's whole point.
        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();
        const secondOption = options[1];
        if (!secondOption) throw new Error("only one candidate rendered");
        const secondLoginEl = secondOption.querySelector("[data-person-picker-login]");
        if (!secondLoginEl) throw new Error("no login span in the second candidate");
        const secondLogin = (secondLoginEl.textContent ?? "").slice(1);

        // Arrow to the second candidate, then Enter picks whichever one that
        // landed on — real KeyboardEvents, not a direct call into the pick
        // handler.
        pressKey(input, "ArrowDown");
        expect(
          document.body
            .querySelector("[data-person-picker-option][data-active]")
            ?.querySelector("[data-person-picker-login]")?.textContent,
        ).toBe(`@${secondLogin}`);
        pressKey(input, "Enter");

        await waitFor(() => expect(spy).toHaveBeenCalledWith(secondLogin));
        // The pick left both the candidate list (so another reviewer can be
        // picked) and the popover it lives inside open.
        expect(document.body.querySelector("[data-person-picker-list]")).toBeTruthy();
        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();
      });

      it("a REJECTED add-reviewer request (the real action, not mocked) still leaves the popover open — the toast reports failure, the dialog doesn't vanish along with it", async () => {
        queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
          users: [{ login: "dana", name: "Dana" }],
        });
        vi.stubGlobal(
          "fetch",
          vi.fn(() =>
            Promise.resolve({ ok: false, json: () => Promise.resolve({ error: "gh said no" }) }),
          ),
        );
        const { container } = render(
          <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
        realFocus(pill);
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);
        typeInto(input, "d");
        await waitFor(() => {
          if (!document.body.querySelector("[data-person-picker-option]")) {
            throw new Error("no candidate yet");
          }
        });
        pressKey(input, "Enter");

        await waitFor(() =>
          expect(useUi.getState().toast?.message).toBe("Add reviewer failed: gh said no"),
        );
        // The failure (and its optimistic-add rollback) must not have taken
        // the whole popover down with it — only the picker's own dropdown
        // closes when a candidate is chosen; the dialog stays reachable so
        // the user can immediately try again.
        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();
        expect(container.querySelector("[data-person-picker-input]")).toBeTruthy();
      });

      it("a focus shift OUTSIDE the popover closes it; the SAME shift onto the pill's own trigger text does too (clicking the trigger dismisses, per useTooltip's own contract)", () => {
        const { container } = render(
          <ReviewStatusPill
            review={reviewWith([reviewer({ login: "alice", state: "APPROVED" })])}
            viewerLogin="octouser"
          />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
        realFocus(pill);
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realFocus(input);
        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();

        // A real, unrelated focusable element OUTSIDE the whole trigger+
        // tooltip subtree steals focus — this must close the popover.
        const outside = document.createElement("button");
        document.body.appendChild(outside);
        realFocus(outside);
        expect(container.querySelector("[data-reviewer-popover]")).toBeNull();
        outside.remove();
      });

      it("the candidate list is NOT inside the popover's own overflow:auto row list — portaled to document.body, escaping the clip", async () => {
        queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
          users: [{ login: "dana", name: "Dana" }],
        });
        const { container } = render(
          <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
        realFocus(pill);
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);
        typeInto(input, "d");

        const list = await waitFor(() => {
          const found = document.body.querySelector<HTMLElement>("[data-person-picker-list]");
          if (!found) throw new Error("no candidate list yet");
          return found;
        });
        const popoverRowList = container.querySelector<HTMLElement>("[data-reviewer-list]")!;
        expect(popoverRowList.contains(list)).toBe(false);
        expect(list.parentElement).toBe(document.body);
      });

      it("Escape closes the candidate list first, then the popover second — through the real dismiss stack, not a direct state call", () => {
        queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
          users: [{ login: "dana", name: "Dana" }],
        });
        const { container } = render(
          <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
        realFocus(pill);
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);
        typeInto(input, "d");

        // First Escape: dispatched on `document` (capture), same as a real
        // keypress — reaches `dismissStack`'s listener, which peels the
        // topmost registered layer (the candidate list, registered after
        // the popover itself).
        act(() => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        });
        expect(document.body.querySelector("[data-person-picker-list]")).toBeNull();
        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();

        act(() => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        });
        expect(container.querySelector("[data-reviewer-popover]")).toBeNull();
      });

      it("Escape does NOT steal focus from an unrelated textarea when the popover was only HOVER-opened, never focused (R1, adversarial review)", () => {
        // R1: `closeAndRefocusTrigger` used to call `.focus()` on the pill
        // UNCONDITIONALLY on Escape. A hover-opened pill (mouse resting over
        // it, never clicked or tabbed to) becomes the topmost dismissible
        // the instant it opens — pressing Escape for a completely unrelated
        // reason (cancelling out of typing in a textarea elsewhere on the
        // page) then yanked focus off that textarea and onto the chip.
        const { container } = render(
          <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;

        const textarea = document.createElement("textarea");
        document.body.appendChild(textarea);
        act(() => {
          textarea.focus();
        });
        expect(document.activeElement).toBe(textarea);

        // `fireEvent.mouseEnter` (not a raw dispatch): native `mouseenter`
        // doesn't bubble, and React delegates hover events via `mouseover`
        // at the root, synthesizing `onMouseEnter` itself — a bare
        // `dispatchEvent(new MouseEvent("mouseenter"))` never reaches it.
        fireEvent.mouseEnter(pill);
        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();
        expect(document.activeElement).toBe(textarea);

        act(() => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        });

        expect(container.querySelector("[data-reviewer-popover]")).toBeNull();
        expect(document.activeElement).toBe(textarea);
        textarea.remove();
      });

      it("Escape from inside the picker still refocuses the pill (focus WAS inside the widget)", () => {
        queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
          users: [{ login: "dana", name: "Dana" }],
        });
        const { container } = render(
          <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
        realFocus(pill);
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);
        typeInto(input, "d");

        // First Escape closes the candidate list; second closes the
        // popover — and, since focus really was inside this widget (the
        // input), refocuses the pill rather than dropping to <body>.
        act(() => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        });
        act(() => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        });

        expect(container.querySelector("[data-reviewer-popover]")).toBeNull();
        expect(document.activeElement).toBe(pill);
      });

      it("a REAL pointerdown+click (mouse pick) on a PORTALED candidate keeps the popover open and calls addReviewer exactly once (C1)", async () => {
        // C1: the candidate `<ul>` is portaled to `document.body`, so it is
        // NOT a DOM descendant of the popover's own tooltip node — a click
        // on it still bubbles through the REACT tree to this trigger's
        // `onPointerDown` (that's how the click reaches this handler at
        // all), and without registering the portal with the ancestor
        // tooltip, `staysWithinTriggerOrTooltip` read that target as
        // "outside the tooltip", closing (and unmounting) the whole popover
        // before `pick()` — and the `mousedown`/`click` that runs it — ever
        // got a chance to fire.
        queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
          users: [{ login: "dana", name: "Dana" }],
        });
        const spy = vi.spyOn(actions, "addReviewer").mockResolvedValue(undefined);
        const { container } = render(
          <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
        realFocus(pill);
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);
        typeInto(input, "d");

        const option = await waitFor(() => {
          const found = document.body.querySelector<HTMLElement>("[data-person-picker-option]");
          if (!found) throw new Error("no candidate rendered yet");
          return found;
        });

        realClick(option);

        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();
        await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
        expect(spy).toHaveBeenCalledWith("dana");
      });

      it("moving the pointer over the PORTALED candidate list keeps the popover open (C2)", async () => {
        // C2: the `pointermove` geometry backstop only checked the
        // trigger's and tooltip's own rects — once focus moves off the
        // trigger (onto the input, to type), the "trigger is focused, skip
        // this check" exemption is gone, and the backstop fell through to
        // "not inside either rect" for a pointer sitting over the portaled
        // list, closing the popover out from under a plain hover.
        //
        // jsdom's `getBoundingClientRect` always returns an all-zero rect
        // (no real layout engine) — every node's rect would trivially agree
        // with every other's, which would "pass" this test whether or not
        // the portal's own rect is actually consulted. Both the popover's
        // rect and the candidate's are stubbed to disjoint boxes so the
        // assertion actually exercises the PORTAL branch specifically: the
        // point is OUTSIDE the trigger+tooltip's box and inside only the
        // portal's.
        queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
          users: [{ login: "dana", name: "Dana" }],
        });
        const { container } = render(
          <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
        realFocus(pill);
        const popover = container.querySelector<HTMLElement>("[data-reviewer-popover]")!;
        vi.spyOn(popover, "getBoundingClientRect").mockReturnValue(stubRect(0, 0, 100, 40));
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);
        typeInto(input, "d");

        // The registered PORTAL node is the `<ul>` itself (`PersonPicker`'s
        // `registerPortal(node)` call, on its own `listRef`) — not the
        // individual candidate `<button>` inside it; that's the rect the
        // backstop's own `pointInsideRect` loop actually reads.
        const list = await waitFor(() => {
          const found = document.body.querySelector<HTMLElement>("[data-person-picker-list]");
          if (!found) throw new Error("no candidate list rendered yet");
          return found;
        });
        vi.spyOn(list, "getBoundingClientRect").mockReturnValue(stubRect(500, 500, 600, 520));

        act(() => {
          document.dispatchEvent(
            new PointerEvent("pointermove", { bubbles: true, clientX: 505, clientY: 505 }),
          );
        });

        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();
      });

      it("a REAL pointerdown on the PILL itself, while its popover is open, closes it (C3)", () => {
        const { container } = render(
          <ReviewStatusPill
            review={reviewWith([reviewer({ login: "alice", state: "APPROVED" })])}
            viewerLogin="octouser"
          />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
        realFocus(pill);
        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();

        // The trigger itself, NOT anything inside the popover — clicking
        // the chip is the one case `onPointerDown` must still dismiss (see
        // its own doc: "a pointerdown on the TRIGGER's own chrome must
        // still dismiss").
        realClick(pill);

        expect(container.querySelector("[data-reviewer-popover]")).toBeNull();
      });

      it("clicking the remove (×) on a pending row calls removeReviewer exactly once and leaves the popover open (C4)", async () => {
        // C4: the "×" used to be wrapped in the portaled `<Tooltip>`
        // primitive, whose OWN `focus` (the browser's default action for a
        // real mousedown on a button) opened a NESTED tooltip —
        // `useTooltipNesting` then closed this ANCESTOR popover the instant
        // that nested tooltip opened ("topmost trigger wins"), unmounting
        // the "×" before the `click` that was supposed to land on it.
        const spy = vi.spyOn(actions, "removeReviewer").mockResolvedValue(undefined);
        const { container } = render(
          <ReviewStatusPill
            review={reviewWith([reviewer({ login: "alice", state: "REQUESTED" })])}
            viewerLogin="octouser"
          />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
        realFocus(pill);
        const removeBtn = container.querySelector<HTMLButtonElement>(
          '[data-reviewer-action="remove"]',
        )!;

        realClick(removeBtn);

        await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
        expect(spy).toHaveBeenCalledWith("alice");
        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();
      });

      it("hovering the row's relative-time text keeps the popover open, and shows the exact time as a plain title (R2, adversarial review)", () => {
        // R2: the timestamp used to be wrapped in the portaled `<Tooltip>`
        // primitive too — same bug as the removed `×` (C4), but reachable by
        // plain HOVER rather than a click: resting the pointer here past the
        // primitive's own ~400ms intent delay opened a NESTED tooltip, which
        // closed THIS ancestor popover via `useTooltipNesting` ("topmost
        // trigger wins") — and the nested tip never even got to render,
        // since its own trigger unmounted in the same pass that opened it.
        const submittedAt = "2026-01-01T00:00:00Z";
        const { container } = render(
          <ReviewStatusPill
            review={reviewWith([reviewer({ login: "alice", state: "APPROVED", submittedAt })])}
            viewerLogin="octouser"
          />,
        );
        const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
        realFocus(pill);
        const timeText = container.querySelector<HTMLElement>(
          "[data-reviewer-state-label] span[title]",
        )!;
        expect(timeText.title).toBe(exactTime(submittedAt));

        fireEvent.mouseEnter(timeText);

        expect(container.querySelector("[data-reviewer-popover]")).toBeTruthy();
        expect(screen.queryByRole("tooltip")).toBeNull();
      });
    });

    it("the popover shows a 'Reviewers' heading (#10 — what does this pill even mean)", () => {
      const { container } = render(
        <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
      );
      const popover = openPopover(container);
      expect(popover.querySelector("[data-reviewer-heading]")?.textContent).toBe("Reviewers");
    });

    it("gives the pill itself a hover title, but only while its popover is closed", () => {
      const { container } = render(
        <ReviewStatusPill review={reviewWith([])} viewerLogin="octouser" />,
      );
      const pill = container.querySelector<HTMLElement>("[data-reviewer-pill]")!;
      expect(pill.title).toBe("Reviewers");
      realFocus(pill);
      expect(pill.title).toBe("");
    });

    it("never offers the viewer's own login or an already-requested reviewer as a candidate", () => {
      queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [
          { login: "octouser", name: "You" },
          { login: "alice", name: "Alice" },
          { login: "dana", name: "Dana" },
        ],
      });
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([reviewer({ login: "alice" })])}
          viewerLogin="octouser"
        />,
      );
      const popover = openPopover(container);
      const input = popover.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
      fireEvent.focus(input);
      // Portaled to `document.body` — see the "SAME /mentionable data" test
      // above for why this isn't scoped to `popover` any more.
      const logins = [...document.body.querySelectorAll("[data-person-picker-login]")].map(
        (el) => el.textContent,
      );
      expect(logins).toEqual(["@dana"]);
    });

    it("never offers the PR author as a candidate — GitHub rejects author-as-reviewer server-side", () => {
      // Before this exclusion, a non-author viewer who picked the author
      // from this list got nothing but a generic "Add reviewer failed: ..."
      // toast with no clue why: GitHub 422s the request, and purr's own
      // validation never checked for it client-side.
      queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [
          { login: "author-user", name: "The Author" },
          { login: "dana", name: "Dana" },
        ],
      });
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([])}
          viewerLogin="octouser"
          authorLogin="author-user"
        />,
      );
      const popover = openPopover(container);
      const input = popover.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
      fireEvent.focus(input);
      // Portaled to `document.body` — see the "SAME /mentionable data" test
      // above for why this isn't scoped to `popover` any more.
      const logins = [...document.body.querySelectorAll("[data-person-picker-login]")].map(
        (el) => el.textContent,
      );
      expect(logins).toEqual(["@dana"]);
    });

    it("excludes the author case-insensitively", () => {
      queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [
          { login: "Author-User", name: "The Author" },
          { login: "dana", name: "Dana" },
        ],
      });
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([])}
          viewerLogin="octouser"
          authorLogin="author-user"
        />,
      );
      const popover = openPopover(container);
      const input = popover.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
      fireEvent.focus(input);
      // Portaled to `document.body` — see the "SAME /mentionable data" test
      // above for why this isn't scoped to `popover` any more.
      const logins = [...document.body.querySelectorAll("[data-person-picker-login]")].map(
        (el) => el.textContent,
      );
      expect(logins).toEqual(["@dana"]);
    });
  });

  describe("locked — MERGED/CLOSED PR or an unknown viewer withholds every action", () => {
    it("shows no re-request, remove, or Add-reviewer affordance when locked, but keeps the rows read-only", () => {
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([
            reviewer({ login: "alice", state: "APPROVED" }),
            reviewer({ login: "bob", state: "REQUESTED" }),
          ])}
          viewerLogin="octouser"
          locked
        />,
      );
      const popover = openPopover(container);
      // The rows themselves are still there, informative...
      const rows = [...popover.querySelectorAll("[data-reviewer-row]")];
      expect(rows).toHaveLength(2);
      expect(rows[0]!.textContent).toContain("alice");
      expect(rows[1]!.textContent).toContain("bob");
      // ...but every action is gone, not merely disabled-looking.
      expect(popover.querySelector('[data-reviewer-action="rerequest"]')).toBeNull();
      expect(popover.querySelector('[data-reviewer-action="remove"]')).toBeNull();
      expect(popover.querySelector("[data-person-picker-input]")).toBeNull();
    });

    it("still shows the normal actions when NOT locked, for contrast", () => {
      const { container } = render(
        <ReviewStatusPill
          review={reviewWith([
            reviewer({ login: "alice", state: "APPROVED" }),
            reviewer({ login: "bob", state: "REQUESTED" }),
          ])}
          viewerLogin="octouser"
        />,
      );
      const popover = openPopover(container);
      expect(popover.querySelector('[data-reviewer-action="rerequest"]')).toBeTruthy();
      expect(popover.querySelector('[data-reviewer-action="remove"]')).toBeTruthy();
      expect(popover.querySelector("[data-person-picker-input]")).toBeTruthy();
    });
  });
});
