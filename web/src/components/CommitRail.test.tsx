import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";

import type { ChecksRollupPayload, CommitChecksPayload, RangeViewPayload } from "@purr/api-types";

import {
  capabilitiesWithout,
  emptyChurn,
  fixtureRef,
  makeCheckStatus,
  makeCommit,
  makeFile,
  makeLastReview,
  makeRangeView,
  makeSession,
  renderWithData,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import type { SessionWithRanges } from "../lib/scope.ts";
import { exactTime, relativeTime } from "../lib/time.ts";
import { moveCommit } from "../actions.ts";
import { handleCheckAnnotationsUpdated } from "../lib/events.ts";
import { rangeViewQuery } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { BASELINE_REASON_TEXT, CommitRail } from "./CommitRail.tsx";
import { iconText } from "../test/iconText.ts";

const hover = (element: Element): void => {
  vi.useFakeTimers();
  fireEvent.mouseEnter(element);
  act(() => {
    vi.advanceTimersByTime(400);
  });
};

describe("CommitRail", () => {
  beforeEach(() => resetUi());
  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks a replayed merge commit with the PR-relative icon and tooltip", () => {
    const session = makeSession({
      commits: [makeCommit({ oid: "m1", subject: "Merge branch 'main'", baseline: "replayed" })],
    });
    const { container } = renderWithData(<CommitRail />, { session });
    const icon = container.querySelector('[data-pr-relative="replayed"]');
    expect(icon).not.toBeNull();
    hover(icon!);
    expect(document.body.textContent).toContain(
      "Only this PR's changes. Changes merged in from main are hidden.",
    );
  });

  it("shows no icon on an exact commit, and the approximate note on an approximate one", () => {
    const session = makeSession({
      commits: [
        makeCommit({ oid: "c1", baseline: "exact" }),
        makeCommit({ oid: "m2", baseline: "approximate", baselineReason: "conflict" }),
      ],
    });
    const { container } = renderWithData(<CommitRail />, { session });
    expect(container.querySelectorAll('[data-pr-relative="replayed"]').length).toBe(0);
    expect(container.textContent).toContain("may include changes from the base");
  });

  it("shows no expand button for a commit whose message is subject-only", () => {
    const session = makeSession({
      commits: [
        {
          oid: "c1",
          short: "c1",
          author: "octocat",
          date: "2026-08-30",
          subject: "add widget core",
          body: "",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    renderWithData(<CommitRail />, { session });
    expect(screen.queryByLabelText("Expand commit message")).toBeNull();
  });

  it("shows a GitHub-style expand button for a commit with a body", () => {
    const session = makeSession({
      commits: [
        {
          oid: "c1",
          short: "c1",
          author: "octocat",
          date: "2026-08-30",
          subject: "add widget core",
          body: "Some detail about why.",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    renderWithData(<CommitRail />, { session });
    expect(screen.getByLabelText("Expand commit message")).toBeTruthy();
    expect(screen.queryByText("Some detail about why.")).toBeNull();
  });

  it("expands and collapses the full message on click", () => {
    const session = makeSession({
      commits: [
        {
          oid: "c1",
          short: "c1",
          author: "octocat",
          date: "2026-08-30",
          subject: "add widget core",
          body: "Some detail about why.",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    renderWithData(<CommitRail />, { session });
    const expandBtn = screen.getByLabelText("Expand commit message");
    const row = expandBtn.closest("[data-commit-row]")!;
    expect(row.getAttribute("data-expanded")).toBeNull();

    fireEvent.click(expandBtn);
    expect(screen.getByText("Some detail about why.")).toBeTruthy();
    expect(row.getAttribute("data-expanded")).toBe("true");

    fireEvent.click(screen.getByLabelText("Collapse commit message"));
    expect(screen.queryByText("Some detail about why.")).toBeNull();
    expect(row.getAttribute("data-expanded")).toBeNull();
  });

  it("clicking the expand button does not change the selected scope", () => {
    const session = makeSession({
      commits: [
        {
          oid: "c1",
          short: "c1",
          author: "octocat",
          date: "2026-08-30",
          subject: "add widget core",
          body: "Some detail about why.",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    resetUi({ scope: "head" });
    renderWithData(<CommitRail />, { session });

    fireEvent.click(screen.getByLabelText("Expand commit message"));
    expect(useUi.getState().scope).toBe("head");
  });

  it("clicking inside the expanded body (e.g. selecting/copying text) does not change the selected scope", () => {
    const session = makeSession({
      commits: [
        {
          oid: "c1",
          short: "c1",
          author: "octocat",
          date: "2026-08-30",
          subject: "add widget core",
          body: "Some detail about why.",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    resetUi({ scope: "head" });
    renderWithData(<CommitRail />, { session });

    fireEvent.click(screen.getByLabelText("Expand commit message"));
    fireEvent.click(screen.getByText("Some detail about why."));
    expect(useUi.getState().scope).toBe("head");
    fireEvent.keyDown(screen.getByText("Some detail about why."), { key: "Enter" });
    expect(useUi.getState().scope).toBe("head");
  });

  it("clicking the commit row (not the expand button) still selects its scope", () => {
    const session = makeSession({
      commits: [
        {
          oid: "c1",
          short: "c1",
          author: "octocat",
          date: "2026-08-30",
          subject: "add widget core",
          body: "Some detail about why.",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    resetUi({ scope: "head" });
    renderWithData(<CommitRail />, { session });

    fireEvent.click(screen.getByText("add widget core"));
    expect(useUi.getState().scope).toBe("c1");
  });

  it("puts the full message in the subject's rich tooltip", () => {
    const session = makeSession({
      commits: [
        {
          oid: "c1",
          short: "c1",
          author: "octocat",
          date: "2026-08-30",
          subject: "add widget core",
          body: "Some detail about why.",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    renderWithData(<CommitRail />, { session });
    const subject = screen.getByText("add widget core");
    expect(subject.getAttribute("title")).toBeNull();
    // The subject span isn't a native focus target (it's decorative info,
    // not an interactive affordance — see Tooltip.tsx's opt-in `tabIndex`),
    // so its tooltip is hover-only: mouseenter, then the ~400ms intent
    // delay, rather than an instant `fireEvent.focus`.
    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(subject);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.getByRole("tooltip").textContent).toBe(
        "add widget core\n\nSome detail about why.",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the commit's own churn totals, with a hand-written/generated breakdown on hover", () => {
    const session = makeSession({
      commits: [
        {
          oid: "c1",
          short: "c1",
          author: "octocat",
          date: "2026-08-30",
          subject: "vendor a lockfile bump",
          body: "",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: {
            handwritten: { additions: 2, deletions: 0 },
            generated: {
              additions: 50,
              deletions: 1,
              totalFiles: 1,
              files: [{ path: "pnpm-lock.yaml", additions: 50, deletions: 1 }],
            },
            suffixes: [],
          },
        },
      ],
    });
    renderWithData(<CommitRail />, { session });
    const widget = document.querySelector<HTMLElement>("[data-commit-row] [data-churn-widget]");
    expect(widget).toBeTruthy();
    expect(widget?.textContent).toContain("+52");
    fireEvent.mouseEnter(widget!);
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("Hand-written");
    expect(tooltip.textContent).toContain("pnpm-lock.yaml");
  });
});

const rangeCommit = (oid: string) => ({
  oid,
  short: oid,
  author: "octocat",
  date: "2026-08-30",
  subject: `commit ${oid}`,
  body: "",
  files: [makeFile(`src/${oid}.ts`)],
  reviewedCount: 0,
  fileCount: 1,
  mode: "shown" as const,
  checks: null,
  left: "parent",
  baseline: "exact" as const,
  resolution: "fixture-exact",
  churn: emptyChurn,
});

/** The three commit rows (the rail's first row is All changes). */
const commitRows = (container: HTMLElement): HTMLElement[] =>
  [...container.querySelectorAll<HTMLElement>("[data-commit-row]")].slice(1);

describe("CommitRail commit-range selection", () => {
  const session = () =>
    makeSession({
      commits: [rangeCommit("aaaa11"), rangeCommit("bbbb22"), rangeCommit("cccc33")],
    });

  beforeEach(() => {
    resetUi({ scope: "aaaa11" });
    // Click handlers resolve the session off the actions module's own
    // query-client singleton, not the render provider's.
    seedSession(queryClient, fixtureRef, session());
  });

  afterEach(() => queryClient.clear());

  it("shift-click selects the contiguous range and highlights every row in it", () => {
    const { container } = renderWithData(<CommitRail />, { session: session() });
    const rows = commitRows(container);
    fireEvent.click(rows[2]!, { shiftKey: true });
    expect(useUi.getState().scope).toBe("aaaa11..cccc33");
    expect(rows.map((row) => row.getAttribute("data-selected") === "true")).toEqual([
      true,
      true,
      true,
    ]);
  });

  it("normalizes a shift-click on an EARLIER commit — order-independent", () => {
    resetUi({ scope: "cccc33" });
    const { container } = renderWithData(<CommitRail />, { session: session() });
    fireEvent.click(commitRows(container)[0]!, { shiftKey: true });
    expect(useUi.getState().scope).toBe("aaaa11..cccc33");
  });

  it("a plain click collapses back to a single-commit scope", () => {
    resetUi({ scope: "aaaa11..cccc33" });
    const { container } = renderWithData(<CommitRail />, { session: session() });
    const rows = commitRows(container);
    fireEvent.click(rows[1]!);
    expect(useUi.getState().scope).toBe("bbbb22");
    expect(rows.map((row) => row.getAttribute("data-selected") === "true")).toEqual([
      false,
      true,
      false,
    ]);
  });
});

/** The rail's commit rows: every row after "All changes", minus the since entry. */
const commitRowsOf = (container: HTMLElement): HTMLElement[] =>
  [...container.querySelectorAll<HTMLElement>("[data-commit-row]")]
    .filter((row) => !(row.textContent ?? "").includes("Since my review"))
    .slice(1);

/** The rail row for the since scope, or null when the rail doesn't offer one. */
const sinceRow = (container: HTMLElement): HTMLElement | null =>
  [...container.querySelectorAll<HTMLElement>("[data-commit-row]")].find((row) =>
    (row.textContent ?? "").includes("Since my review"),
  ) ?? null;

describe("CommitRail since-my-review entry", () => {
  /** A three-commit session whose viewer reviewed at the FIRST commit. */
  const sinceSession = (
    lastReview = makeLastReview({ reviewedOid: "aaaa11", reviewedShort: "aaaa11" }),
    view?: RangeViewPayload,
  ): SessionWithRanges => ({
    ...makeSession({
      commits: [rangeCommit("aaaa11"), rangeCommit("bbbb22"), rangeCommit("cccc33")],
      lastReview,
    }),
    ...(view ? { ranges: { "since:aaaa11": view } } : {}),
  });

  const sinceView: RangeViewPayload = makeRangeView({
    from: "aaaa11",
    to: "cccc33",
    left: "fake-left",
    baseline: "exact",
    resolution: "fixture-exact",
    files: [makeFile("src/bbbb22.ts", { reviewed: true }), makeFile("src/cccc33.ts")],
    churn: {
      handwritten: { additions: 9, deletions: 2 },
      generated: { additions: 1, deletions: 0, totalFiles: 1, files: [] },
      suffixes: [],
    },
  });

  beforeEach(() => {
    resetUi({ scope: "head" });
  });

  afterEach(() => queryClient.clear());

  it("is absent when the viewer has never submitted a review here", () => {
    const { container } = renderWithData(<CommitRail />, { session: makeSession() });
    expect(sinceRow(container)).toBeNull();
  });

  it("names the reviewed commit and shows the scope's churn and file count", () => {
    const { container } = renderWithData(<CommitRail />, {
      session: sinceSession(undefined, sinceView),
    });
    const row = sinceRow(container);
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain("Since my review · aaaa11");
    expect(row!.textContent).toContain("since aaaa11");
    // Churn is the combined hand-written + generated total, like every other
    // churn widget in the rail; the badge is reviewed/total for the scope.
    expect(row!.textContent).toContain("+10");
    expect(row!.textContent).toContain("−2");
    expect(row!.querySelector("[data-commit-badge]")?.textContent).toBe("1/2");
  });

  /** The since row's tooltip, opened by keyboard focus (the row is a focus target). */
  const sinceTooltip = (container: HTMLElement): string => {
    fireEvent.focus(sinceRow(container)!);
    return screen.getByRole("tooltip").textContent ?? "";
  };

  it("CommitRail: the since tooltip names @octocat when lastReview.by is octocat", () => {
    const { container } = renderWithData(<CommitRail />, {
      session: sinceSession(
        makeLastReview({ reviewedOid: "aaaa11", reviewedShort: "aaaa11", by: "octocat" }),
        sinceView,
      ),
    });
    expect(sinceTooltip(container)).toMatch(
      /^Your last review, as @octocat, \(commented\) was submitted /,
    );
  });

  it("the since tooltip names a `by` that is no longer one of your identities, as sent", () => {
    // A removed identity's review persists until the next lookup: no set is
    // consulted, so it still reads "as @gone".
    const { container } = renderWithData(<CommitRail />, {
      session: sinceSession(
        makeLastReview({ reviewedOid: "aaaa11", reviewedShort: "aaaa11", by: "gone" }),
        sinceView,
      ),
    });
    expect(sinceTooltip(container)).toMatch(/^Your last review, as @gone, \(/);
  });

  it("the since tooltip is unchanged when the review is the tab's own", () => {
    const { container } = renderWithData(<CommitRail />, {
      session: sinceSession(undefined, sinceView),
    });
    expect(sinceTooltip(container)).toMatch(/^Your last review \(commented\) was submitted /);
  });

  it("highlights every commit after the reviewed one while it is the scope", () => {
    resetUi({ scope: "since:aaaa11" });
    const { container } = renderWithData(<CommitRail />, {
      session: sinceSession(undefined, sinceView),
    });
    expect(sinceRow(container)!.getAttribute("data-selected")).toBe("true");
    // All changes, Since my review, then the commits.
    const rows = [...container.querySelectorAll<HTMLElement>("[data-commit-row]")].slice(2);
    expect(rows.map((row) => row.getAttribute("data-selected") === "true")).toEqual([
      false,
      true,
      true,
    ]);
  });

  it("highlights by the SELECTED since scope's own baseline, not the viewer's last review", () => {
    // "Compare with HEAD" on aaaa11 is a since scope too: here its view says
    // the replay ran, while the viewer's own review (another scope) is exact.
    const replayedView: RangeViewPayload = { ...sinceView, from: "tree00", baseline: "replayed" };
    resetUi({ scope: "since:aaaa11" });
    const replayed = renderWithData(<CommitRail />, {
      session: sinceSession(
        makeLastReview({ reviewedOid: "bbbb22", reviewedShort: "bbbb22", baseline: "exact" }),
        replayedView,
      ),
    });
    expect(
      commitRowsOf(replayed.container).map((row) => row.getAttribute("data-selected") === "true"),
    ).toEqual([false, false, false]);
    replayed.unmount();
    // And the reverse: the viewer's review replayed, the selected scope exact.
    const exact = renderWithData(<CommitRail />, {
      session: sinceSession(
        makeLastReview({ reviewedOid: "bbbb22", reviewedShort: "bbbb22", baseline: "replayed" }),
        sinceView,
      ),
    });
    expect(
      commitRowsOf(exact.container).map((row) => row.getAttribute("data-selected") === "true"),
    ).toEqual([false, true, true]);
  });

  it("selecting it sets the since scope", () => {
    const session = sinceSession(undefined, sinceView);
    seedSession(queryClient, fixtureRef, session);
    const { container } = renderWithData(<CommitRail />, { session });
    fireEvent.click(sinceRow(container)!);
    expect(useUi.getState().scope).toBe("since:aaaa11");
  });

  it("says so, and is not selectable, when the review sits at head", () => {
    const session = sinceSession(makeLastReview({ reviewedOid: "cccc33", status: "at-head" }));
    seedSession(queryClient, fixtureRef, session);
    const { container } = renderWithData(<CommitRail />, { session });
    const row = sinceRow(container)!;
    expect(row.textContent).toContain("no changes since your review");
    expect(row.getAttribute("data-inert")).toBe("true");
    fireEvent.click(row);
    expect(useUi.getState().scope).toBe("head");
  });

  it("offers a retry when the prefetched view failed, instead of a blank row", async () => {
    const session = sinceSession();
    seedSession(queryClient, fixtureRef, session);
    // The since view is PREFETCHED, so its failure can't toast (the user may
    // be looking at another scope) — but it must not be invisible either: the
    // view query's error state is what the row reads.
    resetUi({ scope: "head", pr: fixtureRef });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) })),
    );
    await queryClient
      .fetchQuery(rangeViewQuery(fixtureRef, "unbound", "since:aaaa11", "shown"))
      .catch(() => null);
    vi.unstubAllGlobals();
    const { container } = renderWithData(<CommitRail />, { session, client: queryClient });
    const row = sinceRow(container)!;
    expect(row.textContent).toContain("click to retry");
    // Clicking retries the fetch rather than selecting a scope with no files.
    const spy = vi.fn((url: string) =>
      Promise.resolve({ ok: false, url, json: () => Promise.resolve({}) }),
    );
    vi.stubGlobal("fetch", spy);
    fireEvent.click(row);
    expect(useUi.getState().scope).toBe("head");
    await vi.waitFor(() =>
      expect(spy.mock.calls.map((call) => call[0]).join()).toContain("/range?since=aaaa11"),
    );
    vi.unstubAllGlobals();
  });

  it.each([
    [{ status: "unchanged" as const }, "no net changes since your review", true],
    [{ baseline: "replayed" as const }, "since aaaa11 · replayed onto the current base", false],
    [
      { baseline: "approximate" as const, baselineReason: "conflict" as const },
      "since aaaa11 · may include changes from the base",
      false,
    ],
    [
      { baseline: "unavailable" as const, baselineReason: "fetch" as const },
      "all changes · couldn't load your reviewed commit",
      false,
    ],
    [{ baseChanged: true }, "since aaaa11 · the base branch changed since your review", false],
  ])("renders %o as %s", (overrides, text, inert) => {
    const session = sinceSession(
      makeLastReview({ reviewedOid: "aaaa11", reviewedShort: "aaaa11", ...overrides }),
    );
    seedSession(queryClient, fixtureRef, session);
    const { container } = renderWithData(<CommitRail />, { session });
    const row = sinceRow(container)!;
    expect(row.textContent).toContain(text);
    expect(row.getAttribute("data-inert") === "true").toBe(inert);
  });

  it("explains a shallow fallback without promising progress", () => {
    const session = {
      ...sinceSession(
        makeLastReview({
          reviewedOid: "aaaa11",
          reviewedShort: "aaaa11",
          baseline: "approximate",
          baselineReason: "shallow",
        }),
      ),
      clone: { managed: false, history: "shallow" as const },
    };
    seedSession(queryClient, fixtureRef, session);
    const { container } = renderWithData(<CommitRail />, { session });
    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(sinceRow(container)!);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.getByRole("tooltip").textContent).toContain(
        "this clone's history is incomplete",
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

const commitWith = (checks: ChecksRollupPayload | null) => ({
  oid: "c1",
  short: "c1",
  author: "octocat",
  date: "2026-08-30",
  subject: "fix the thing",
  body: "",
  files: [],
  reviewedCount: 0,
  fileCount: 0,
  mode: "shown" as const,
  checks,
  left: "parent",
  baseline: "exact" as const,
  resolution: "fixture-exact",
  churn: emptyChurn,
});

describe("CommitRail per-commit checks glyph", () => {
  beforeEach(() => resetUi());
  afterEach(() => queryClient.clear());

  it("shows nothing for a commit with no checks (null)", () => {
    const session = makeSession({ commits: [commitWith(null)] });
    const { container } = renderWithData(<CommitRail />, { session });
    expect(container.querySelector("[data-checks-chip]")).toBeNull();
  });

  it("shows a passing-checks icon and count for an all-green commit", () => {
    const session = makeSession({
      commits: [
        commitWith({
          overall: "success",
          checks: [
            makeCheckStatus({
              name: "lint",
              status: "COMPLETED",
              conclusion: "SUCCESS",
            }),
          ],
        }),
      ],
    });
    const { container } = renderWithData(<CommitRail />, { session });
    const chip = container.querySelector("[data-checks-chip]")!;
    expect(iconText(chip)).toBe("[circle-check]1");
    expect(chip.getAttribute("data-status")).toBe("success");
  });

  it("shows a failing-checks icon and count for a commit with a failing check", () => {
    const session = makeSession({
      commits: [
        commitWith({
          overall: "failure",
          checks: [
            makeCheckStatus({
              name: "lint",
              status: "COMPLETED",
              conclusion: "FAILURE",
              url: "https://github.com/o/r/actions/runs/1",
            }),
            makeCheckStatus({
              name: "build",
              status: "COMPLETED",
              conclusion: "SUCCESS",
            }),
          ],
        }),
      ],
    });
    const { container } = renderWithData(<CommitRail />, { session });
    const chip = container.querySelector("[data-checks-chip]")!;
    expect(iconText(chip)).toBe("[circle-x]1");
    expect(chip.getAttribute("data-status")).toBe("failure");
  });

  it("shows a running-checks icon for a commit with a check still running", () => {
    const session = makeSession({
      commits: [
        commitWith({
          overall: "running",
          checks: [
            makeCheckStatus({
              name: "build",
              status: "IN_PROGRESS",
              conclusion: null,
            }),
          ],
        }),
      ],
    });
    const { container } = renderWithData(<CommitRail />, { session });
    expect(iconText(container.querySelector("[data-checks-chip]")!)).toBe("[loader-circle]1");
  });

  it("hovering the glyph opens the SAME rich popover as the header chip, with links out to each check", () => {
    const session = makeSession({
      commits: [
        commitWith({
          overall: "failure",
          checks: [
            makeCheckStatus({
              name: "lint",
              status: "COMPLETED",
              conclusion: "FAILURE",
              url: "https://github.com/o/r/actions/runs/1",
              startedAt: "2026-09-01T00:00:00Z",
              completedAt: "2026-09-01T00:00:10Z",
            }),
          ],
        }),
      ],
    });
    const { container } = renderWithData(<CommitRail />, { session });
    const chip = container.querySelector("[data-checks-chip]")!;
    fireEvent.focus(chip);
    const popover = container.querySelector("[data-checks-popover]")!;
    expect(popover).toBeTruthy();
    const link = popover.querySelector<HTMLAnchorElement>("a[data-check-name]")!;
    expect(link.textContent).toBe("lint");
    expect(link.href).toBe("https://github.com/o/r/actions/runs/1");
  });

  it("shows an independent glyph per commit — one failing, one green, one with none", () => {
    const session = makeSession({
      commits: [
        {
          ...commitWith({
            overall: "failure",
            checks: [
              makeCheckStatus({
                name: "lint",
                status: "COMPLETED",
                conclusion: "FAILURE",
              }),
            ],
          }),
          oid: "c1",
          subject: "first",
        },
        {
          ...commitWith({
            overall: "success",
            checks: [
              makeCheckStatus({
                name: "lint",
                status: "COMPLETED",
                conclusion: "SUCCESS",
              }),
            ],
          }),
          oid: "c2",
          subject: "second",
        },
        { ...commitWith(null), oid: "c3", subject: "third" },
      ],
    });
    const { container } = renderWithData(<CommitRail />, { session });
    const chips = [...container.querySelectorAll("[data-checks-chip]")];
    expect(chips.map((chip) => iconText(chip))).toEqual(["[circle-x]1", "[circle-check]1"]);
  });

  it("asks for no checks per commit where the provider reports none, and asks where it does", async () => {
    const calls = { count: 0 };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/commit-checks")) calls.count++;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ checks: {}, loading: false }),
        });
      }),
    );
    const without = makeSession({ capabilities: capabilitiesWithout("commitChecks") });
    seedSession(queryClient, fixtureRef, without);
    const first = renderWithData(<CommitRail />, { session: without, client: queryClient });
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(calls.count).toBe(0);
    first.unmount();
    queryClient.clear();
    const offered = makeSession();
    seedSession(queryClient, fixtureRef, offered);
    renderWithData(<CommitRail />, { session: offered, client: queryClient });
    await waitFor(() => expect(calls.count).toBe(1));
  });

  it("a poller refresh of a commit's checks shows without a session read", async () => {
    const c1 = "c1oid";
    const session = makeSession({
      commits: [
        {
          oid: c1,
          short: "c1",
          author: "octocat",
          date: "2026-08-30",
          subject: "fix",
          body: "",
          files: [],
          fileCount: 0,
          reviewedCount: 0,
          left: "parent",
          baseline: "exact",
          resolution: "res",
          churn: emptyChurn,
          mode: "shown",
        },
      ],
    });
    seedSession(queryClient, fixtureRef, session);

    let sessionCalls = 0;
    let commitChecksCalls = 0;
    let currentChecks: CommitChecksPayload = { checks: {}, loading: false };

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/session")) {
          sessionCalls++;
          return Promise.resolve({ ok: true, json: () => Promise.resolve(session) });
        }
        if (url.includes("/commit-checks")) {
          commitChecksCalls++;
          return Promise.resolve({ ok: true, json: () => Promise.resolve(currentChecks) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const { container } = renderWithData(<CommitRail />, { session, client: queryClient });
    await waitFor(() => expect(commitChecksCalls).toBe(1));
    expect(container.querySelector("[data-checks-chip]")).toBeNull();

    // Poller refresh arrives: updates commit-checks without reading session
    currentChecks = {
      checks: {
        [c1]: {
          overall: "failure",
          checks: [makeCheckStatus({ name: "ci", status: "COMPLETED", conclusion: "FAILURE" })],
        },
      },
      loading: false,
    };
    handleCheckAnnotationsUpdated(
      JSON.stringify({
        locator: fixtureRef.locator,
        commit: c1,
      }),
    );

    // Wait for the checks chip to show the failure
    await waitFor(() => {
      const chip = container.querySelector("[data-checks-chip]");
      expect(chip).not.toBeNull();
      expect(iconText(chip!)).toBe("[circle-x]1");
    });

    // Zero session reads occurred during the checks refresh!
    expect(sessionCalls).toBe(0);
  });

  it("shows 'Loading more checks…' while commit checks are loading in the background and hides it once complete", async () => {
    const c1 = "c1oid";
    const session = makeSession({
      commits: [
        {
          oid: c1,
          short: "c1",
          author: "octocat",
          date: "2026-08-30",
          subject: "fix",
          body: "",
          files: [],
          fileCount: 0,
          reviewedCount: 0,
          left: "parent",
          baseline: "exact",
          resolution: "res",
          churn: emptyChurn,
          mode: "shown",
        },
      ],
    });
    seedSession(queryClient, fixtureRef, session);

    let currentChecks: CommitChecksPayload = { checks: {}, loading: true };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/commit-checks")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(currentChecks) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    const { container } = renderWithData(<CommitRail />, { session, client: queryClient });
    await waitFor(() => {
      expect(screen.getByText("Loading more checks…")).toBeTruthy();
    });
    expect(container.querySelector("[data-loading-line]")).not.toBeNull();

    currentChecks = {
      checks: {
        [c1]: {
          overall: "success",
          checks: [makeCheckStatus({ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" })],
        },
      },
      loading: false,
    };
    handleCheckAnnotationsUpdated(
      JSON.stringify({
        locator: fixtureRef.locator,
        commit: c1,
      }),
    );

    await waitFor(() => {
      expect(screen.queryByText("Loading more checks…")).toBeNull();
    });
    const chip = container.querySelector("[data-checks-chip]");
    expect(iconText(chip!)).toBe("[circle-check]1");
  });

  it("shows 'Loading more commits…' while commitsLoading is true, then shows 'GitHub lists N of M commits' only when the final list is shorter than commitsTotal", () => {
    const commits = Array.from({ length: 2 }, (_, i) =>
      makeCommit({ oid: `c${i + 1}oid`, subject: `commit ${i + 1}` }),
    );
    const loadingSession = makeSession({
      commits,
      commitsLoading: true,
      commitsTotal: 312,
    });
    seedSession(queryClient, fixtureRef, loadingSession);

    const { container, rerender } = renderWithData(<CommitRail />, {
      session: loadingSession,
      client: queryClient,
    });
    expect(screen.getByText("Loading more commits…")).toBeTruthy();
    expect(container.querySelector("[data-loading-line]")).not.toBeNull();
    expect(screen.queryByText("GitHub lists 2 of 312 commits")).toBeNull();

    // Final list shorter than commitsTotal (e.g. GitHub's 250 cap or a failed page): shows quiet note.
    const cappedSession = makeSession({
      commits,
      commitsLoading: false,
      commitsTotal: 312,
    });
    seedSession(queryClient, fixtureRef, cappedSession);
    rerender(<CommitRail />);
    expect(screen.queryByText("Loading more commits…")).toBeNull();
    expect(screen.getByText("GitHub lists 2 of 312 commits")).toBeTruthy();

    // Complete list (commits.length === commitsTotal): neither loading nor note is shown.
    const completeSession = makeSession({
      commits,
      commitsLoading: false,
      commitsTotal: 2,
    });
    seedSession(queryClient, fixtureRef, completeSession);
    rerender(<CommitRail />);
    expect(screen.queryByText("Loading more commits…")).toBeNull();
    expect(screen.queryByText(/GitHub lists/)).toBeNull();
  });
});

/** Presses `]` (1) or `[` (-1) and reports the scope it landed on. */
const walk = (delta: number): string => {
  act(() => moveCommit(delta));
  return useUi.getState().scope;
};

// The rail is a SCOPE selector, and the Conversation is not a scope any more
// (it is a pane — see ConversationPane.tsx). Its row, and its place in the
// `]`/`[` walk, are gone; the comment-count badge it carried moved to the
// header's Conversation toggle.
describe("CommitRail without the Conversation row", () => {
  /** A three-commit session whose viewer reviewed at the first commit. */
  const walkSession = (): SessionWithRanges =>
    makeSession({
      commits: [rangeCommit("aaaa11"), rangeCommit("bbbb22"), rangeCommit("cccc33")],
      lastReview: makeLastReview({ reviewedOid: "aaaa11", reviewedShort: "aaaa11" }),
    });

  beforeEach(() => {
    resetUi({ scope: "head" });
    seedSession(queryClient, fixtureRef, walkSession());
  });

  afterEach(() => queryClient.clear());

  it("offers no Conversation row, and starts the rail with All changes", () => {
    const { container } = renderWithData(<CommitRail />, { session: walkSession() });
    expect(screen.queryByText("Conversation")).toBeNull();
    expect(screen.queryByText("description and PR comments")).toBeNull();
    const rows = [...container.querySelectorAll<HTMLElement>("[data-commit-row]")];
    expect(rows[0]?.textContent).toContain("All changes");
  });

  it("walks head → since → each commit with ] and back with [", () => {
    renderWithData(<CommitRail />, { session: walkSession() });
    // `]` from head lands on the since scope, never on a conversation scope.
    expect(walk(1)).toBe("since:aaaa11");
    expect(walk(1)).toBe("aaaa11");
    expect(walk(1)).toBe("bbbb22");
    expect(walk(1)).toBe("cccc33");
    // Clamped at the last commit.
    expect(walk(1)).toBe("cccc33");
    expect(walk(-1)).toBe("bbbb22");
    expect(walk(-1)).toBe("aaaa11");
    expect(walk(-1)).toBe("since:aaaa11");
    // Clamped at head — where the old walk had one more step to "overview".
    expect(walk(-1)).toBe("head");
    expect(walk(-1)).toBe("head");
  });
});

/** Stubs `navigator.clipboard.writeText` so copy-commit tests can assert on it. */
const stubClipboard = (): { writeText: ReturnType<typeof vi.fn> } => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  return { writeText };
};

describe("CommitRail copy commit hash", () => {
  const fullOid = "c1_full_40_character_oid_1234567890abcdef12";
  const session = () =>
    makeSession({
      commits: [
        {
          oid: fullOid,
          short: "c1_shor",
          author: "octocat",
          date: "2026-08-30",
          subject: "add widget core",
          body: "Some detail about why.",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
        {
          oid: "c2_full_40_character_oid_abcdef123456789012",
          short: "c2_shor",
          author: "mona",
          date: "2026-08-31",
          subject: "add secondary feature",
          body: "",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });

  beforeEach(() => {
    resetUi({ scope: "head" });
    seedSession(queryClient, fixtureRef, session());
  });

  afterEach(() => {
    queryClient.clear();
    Reflect.deleteProperty(navigator, "clipboard");
    Reflect.deleteProperty(document, "execCommand");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders a copy button with Copy icon and tooltip for each commit row", () => {
    renderWithData(<CommitRail />, { session: session() });
    const copyButtons = screen.getAllByRole("button", { name: "Copy commit hash" });
    expect(copyButtons).toHaveLength(2);
    expect(copyButtons[0]!.hasAttribute("data-commit-copy")).toBe(true);
  });

  it("copies the full OID via navigator.clipboard and provides brief 'Copied' toast", async () => {
    const { writeText } = stubClipboard();
    renderWithData(<CommitRail />, { session: session() });
    const copyButtons = screen.getAllByRole("button", { name: "Copy commit hash" });

    fireEvent.click(copyButtons[0]!);
    expect(writeText).toHaveBeenCalledWith(fullOid);
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Copied"));
  });

  it("falls back to document.execCommand when navigator.clipboard is unavailable", async () => {
    // navigator.clipboard is absent by default in jsdom
    let copiedValue: string | undefined;
    const execStub = vi.fn(() => {
      const textarea = document.querySelector("textarea");
      copiedValue = textarea?.value;
      return true;
    });
    Object.defineProperty(document, "execCommand", { value: execStub, configurable: true });

    renderWithData(<CommitRail />, { session: session() });
    const copyButtons = screen.getAllByRole("button", { name: "Copy commit hash" });

    fireEvent.click(copyButtons[0]!);
    expect(execStub).toHaveBeenCalledWith("copy");
    expect(copiedValue).toBe(fullOid);
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Copied"));
  });

  it("falls back to document.execCommand when navigator.clipboard.writeText rejects", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Permission denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    let copiedValue: string | undefined;
    const execStub = vi.fn(() => {
      const textarea = document.querySelector("textarea");
      copiedValue = textarea?.value;
      return true;
    });
    Object.defineProperty(document, "execCommand", { value: execStub, configurable: true });

    renderWithData(<CommitRail />, { session: session() });
    const copyButtons = screen.getAllByRole("button", { name: "Copy commit hash" });

    fireEvent.click(copyButtons[0]!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(fullOid));
    await waitFor(() => expect(execStub).toHaveBeenCalledWith("copy"));
    expect(copiedValue).toBe(fullOid);
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Copied"));
  });

  it("surfaces failure toast when both navigator.clipboard and fallback fail", async () => {
    const execStub = vi.fn(() => false);
    Object.defineProperty(document, "execCommand", { value: execStub, configurable: true });

    renderWithData(<CommitRail />, { session: session() });
    const copyButtons = screen.getAllByRole("button", { name: "Copy commit hash" });

    fireEvent.click(copyButtons[0]!);
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Could not copy commit hash"));
  });

  it("clicking the copy button does not select the commit or alter the current scope", async () => {
    stubClipboard();
    resetUi({ scope: "head" });
    renderWithData(<CommitRail />, { session: session() });
    const copyButtons = screen.getAllByRole("button", { name: "Copy commit hash" });

    fireEvent.click(copyButtons[0]!);
    expect(useUi.getState().scope).toBe("head");
  });

  it("shift-clicking the copy button does not select a commit range", async () => {
    stubClipboard();
    resetUi({ scope: fullOid });
    renderWithData(<CommitRail />, { session: session() });
    const copyButtons = screen.getAllByRole("button", { name: "Copy commit hash" });

    fireEvent.mouseDown(copyButtons[1]!, { shiftKey: true });
    fireEvent.click(copyButtons[1]!, { shiftKey: true });
    // Scope must remain the single commit, NOT expand to a range
    expect(useUi.getState().scope).toBe(fullOid);
  });

  it("shift-click range selection on the row still works", () => {
    const threeSession = makeSession({
      commits: [rangeCommit("aaaa11"), rangeCommit("bbbb22"), rangeCommit("cccc33")],
    });
    resetUi({ scope: "aaaa11" });
    seedSession(queryClient, fixtureRef, threeSession);
    const { container } = renderWithData(<CommitRail />, { session: threeSession });
    const rows = commitRows(container);

    fireEvent.click(rows[2]!, { shiftKey: true });
    expect(useUi.getState().scope).toBe("aaaa11..cccc33");
  });

  it("copying commit hash does not interfere with the … expand button, and clicking … does not copy", async () => {
    const { writeText } = stubClipboard();
    renderWithData(<CommitRail />, { session: session() });

    const expandButton = screen.getByLabelText("Expand commit message");
    expect(screen.queryByText("Some detail about why.")).toBeNull();

    // Clicking copy does not expand the message
    const copyButton = screen.getAllByRole("button", { name: "Copy commit hash" })[0]!;
    fireEvent.click(copyButton);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Some detail about why.")).toBeNull();

    // Clicking expand toggles message without calling copy again
    fireEvent.click(expandButton);
    expect(screen.getByText("Some detail about why.")).toBeTruthy();
    expect(writeText).toHaveBeenCalledTimes(1);

    // Clicking copy while expanded works and leaves body expanded
    fireEvent.click(copyButton);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Some detail about why.")).toBeTruthy();
  });

  it("keyboard activation (Enter / Space) on copy button copies hash and does not select the row", async () => {
    const { writeText } = stubClipboard();
    resetUi({ scope: "head" });
    renderWithData(<CommitRail />, { session: session() });
    const copyButton = screen.getAllByRole("button", { name: "Copy commit hash" })[0]!;

    fireEvent.keyDown(copyButton, { key: "Enter" });
    expect(writeText).toHaveBeenCalledWith(fullOid);
    expect(useUi.getState().scope).toBe("head");
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Copied"));

    fireEvent.keyDown(copyButton, { key: " " });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(useUi.getState().scope).toBe("head");
  });

  it("shows tooltip 'Copy commit hash' on hover", () => {
    vi.useFakeTimers();
    try {
      renderWithData(<CommitRail />, { session: session() });
      const copyButton = screen.getAllByRole("button", { name: "Copy commit hash" })[0]!;
      fireEvent.mouseEnter(copyButton);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.getByRole("tooltip").textContent).toBe("Copy commit hash");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows relative creation time in the commit row sub-line", () => {
    const testSession = makeSession({
      commits: [
        {
          oid: "c1",
          short: "c1",
          author: "octocat",
          date: "2026-08-30T10:00:00Z",
          subject: "add widget core",
          body: "",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    const { container } = renderWithData(<CommitRail />, { session: testSession });
    const timeEl = container.querySelector("[data-commit-time]");
    expect(timeEl).toBeTruthy();
    expect(timeEl?.textContent).toBe(relativeTime("2026-08-30T10:00:00Z"));
  });

  it("shows tooltip with exact commit creation time on hover", () => {
    vi.useFakeTimers();
    try {
      const date = "2026-08-30T10:00:00Z";
      const testSession = makeSession({
        commits: [
          {
            oid: "c1",
            short: "c1",
            author: "octocat",
            date,
            subject: "add widget core",
            body: "",
            files: [],
            reviewedCount: 0,
            fileCount: 0,
            mode: "shown" as const,
            checks: null,
            left: "parent",
            baseline: "exact" as const,
            resolution: "fixture-exact",
            churn: emptyChurn,
          },
        ],
      });
      const { container } = renderWithData(<CommitRail />, { session: testSession });
      const timeEl = container.querySelector("[data-commit-time]")!;
      fireEvent.mouseEnter(timeEl);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.getByRole("tooltip").textContent).toBe(exactTime(date));
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits commit time when commit.date is empty or unparseable", () => {
    const testSession = makeSession({
      commits: [
        {
          oid: "c1",
          short: "c1",
          author: "octocat",
          date: "",
          subject: "add widget core",
          body: "",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    const { container } = renderWithData(<CommitRail />, { session: testSession });
    expect(container.querySelector("[data-commit-time]")).toBeNull();
    const sub = commitRows(container)[0]!.querySelector("[data-sb-sub]")!;
    expect(sub.textContent).toContain("octocat");
    expect(sub.textContent).not.toMatch(/·\s*$/);
  });

  it("clicking the commit time selects the commit scope", () => {
    const testSession = makeSession({
      commits: [
        {
          oid: "c1",
          short: "c1",
          author: "octocat",
          date: "2026-08-30T10:00:00Z",
          subject: "add widget core",
          body: "",
          files: [],
          reviewedCount: 0,
          fileCount: 0,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    resetUi({ scope: "head" });
    const { container } = renderWithData(<CommitRail />, { session: testSession });
    const timeEl = container.querySelector("[data-commit-time]")!;
    fireEvent.click(timeEl);
    expect(useUi.getState().scope).toBe("c1");
  });

  it("a commit whose only file is nothingToReview shows 0/0, not done, and its progress label reads from fileCount", () => {
    const wsSession = makeSession({
      commits: [
        makeCommit({
          oid: "c1",
          files: [makeFile("src/ws.ts", { nothingToReview: true })],
          fileCount: 0,
          reviewedCount: 0,
        }),
      ],
    });
    resetUi({ scope: "head" });
    const { container } = renderWithData(<CommitRail />, { session: wsSession });
    const rows = [...container.querySelectorAll<HTMLElement>("[data-commit-row]")];
    const c1Row = rows.find((row) => row.textContent?.includes("c1"));
    const badge = c1Row?.querySelector("[data-commit-badge]");
    expect(badge?.textContent).toBe("0/0");
    expect(badge?.getAttribute("data-done")).toBeNull();
  });
});

describe("BASELINE_REASON_TEXT", () => {
  it("blames git itself for a git error, and the version only for git-version", () => {
    expect(BASELINE_REASON_TEXT.git).toBe("git couldn't compute this view");
    expect(BASELINE_REASON_TEXT["git-version"]).toBe("your git is older than 2.38");
  });
});

describe("CommitRail commit-stepping discovery hint", () => {
  const threeCommitSession = () =>
    makeSession({
      commits: [rangeCommit("aaaa11"), rangeCommit("bbbb22"), rangeCommit("cccc33")],
      lastReview: makeLastReview({ reviewedOid: "aaaa11", reviewedShort: "aaaa11" }),
    });

  beforeEach(() => {
    resetUi({ scope: "head" });
  });

  afterEach(() => {
    queryClient.clear();
  });

  it("shows on 3+ commits at head and hides on fewer than 3 commits", () => {
    const { container, unmount } = renderWithData(<CommitRail />, {
      session: threeCommitSession(),
    });
    const hint = container.querySelector('[data-discovery-hint="commit-stepping"]');
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toContain("Review commit by commit:");
    unmount();

    const twoCommits = makeSession({
      commits: [rangeCommit("aaaa11"), rangeCommit("bbbb22")],
    });
    const small = renderWithData(<CommitRail />, { session: twoCommits });
    expect(small.container.querySelector('[data-discovery-hint="commit-stepping"]')).toBeNull();
  });

  it("hides when dismissed and persists dismissal", () => {
    const { container } = renderWithData(<CommitRail />, {
      session: threeCommitSession(),
    });
    expect(container.querySelector('[data-discovery-hint="commit-stepping"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss commit stepping tip" }));

    expect(container.querySelector('[data-discovery-hint="commit-stepping"]')).toBeNull();
    expect(useUi.getState().dismissedHints).toContain("commit-stepping");
  });

  it("auto-retires permanently once the user selects a commit scope", () => {
    const session = threeCommitSession();
    seedSession(queryClient, fixtureRef, session);
    const { container } = renderWithData(<CommitRail />, { session });
    expect(container.querySelector('[data-discovery-hint="commit-stepping"]')).not.toBeNull();

    fireEvent.click(commitRowsOf(container)[0]!);
    expect(useUi.getState().scope).toBe("aaaa11");
    expect(container.querySelector('[data-discovery-hint="commit-stepping"]')).toBeNull();
    expect(useUi.getState().dismissedHints).toContain("commit-stepping");

    // Returning to All changes keeps the hint retired
    act(() => {
      useUi.setState({ scope: "head" });
    });
    expect(container.querySelector('[data-discovery-hint="commit-stepping"]')).toBeNull();
  });

  it("does not retire when visiting a since-review scope", () => {
    const session = threeCommitSession();
    seedSession(queryClient, fixtureRef, session);
    const { container } = renderWithData(<CommitRail />, { session });
    expect(container.querySelector('[data-discovery-hint="commit-stepping"]')).not.toBeNull();

    fireEvent.click(sinceRow(container)!);
    expect(useUi.getState().scope).toBe("since:aaaa11");
    expect(useUi.getState().dismissedHints).not.toContain("commit-stepping");

    act(() => {
      useUi.setState({ scope: "head" });
    });
    expect(container.querySelector('[data-discovery-hint="commit-stepping"]')).not.toBeNull();
  });

  it("hides when showDiscoveryHints is false", () => {
    resetUi({ scope: "head", showDiscoveryHints: false });
    const { container } = renderWithData(<CommitRail />, {
      session: threeCommitSession(),
    });
    expect(container.querySelector('[data-discovery-hint="commit-stepping"]')).toBeNull();
  });
});
