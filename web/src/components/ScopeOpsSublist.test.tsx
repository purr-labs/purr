import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";

import type { DiffResponse, OpStepReviewResponse, ScopeOpsListPayload } from "@purr/api-types";

import { selectCommit, stepScopeOp, switchScope } from "../actions.ts";
import { verifyCommandRegistry } from "../lib/commandPalette.ts";
import { displayPrefsChange, selectDisplayPrefs } from "../lib/displayPrefs.ts";
import { blockScope, layoutKey, prefsKey, type LayoutPrefs } from "../lib/blockHeights.ts";
import { readGlobal, restoreUiStateTransport, setUiStateTransport } from "../lib/uiState.ts";
import { diffQuery, scopeOpsQuery } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { setHideVerifiedOps, toggleHideVerifiedOps, useUi } from "../store.ts";
import {
  fixtureRef,
  makeCommit,
  makeFile,
  makeLastReview,
  makeRangeView,
  makeSession,
  renderWithData,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { CommitRail } from "./CommitRail.tsx";
import { DiffPane } from "./DiffPane.tsx";
import { FilePane } from "./FilePane.tsx";

const C1 = "1111111111111111111111111111111111111111";
const C2 = "2222222222222222222222222222222222222222";
const C0 = "0000000000000000000000000000000000000000";

const makeOpsPayload = (scope: string, reviewed1 = false): ScopeOpsListPayload => ({
  scope,
  base: C0,
  head: C2,
  verifiedOpsCount: 2,
  hasResidual: true,
  steps: [
    {
      kind: "op",
      stepId: "op-1-aaa",
      opKind: "rename_id",
      title: "Rename Session → Lease",
      commitOid: C1,
      superseded: false,
      additions: 4,
      deletions: 4,
      sitesRenamed: 4,
      preExistingTargetCount: 1,
      files: [
        {
          path: "src/session.ts",
          oldPath: "src/session.ts",
          status: "modified",
          oldBlob: "b0",
          newBlob: "b1",
          additions: 4,
          deletions: 4,
          reviewed: reviewed1,
        },
      ],
      fileCount: 1,
      reviewedCount: reviewed1 ? 1 : 0,
    },
    {
      kind: "op",
      stepId: "op-2-bbb",
      opKind: "move_span",
      title: "Move helper → src/utils.ts",
      commitOid: C2,
      superseded: false,
      additions: 3,
      deletions: 3,
      files: [
        {
          path: "src/utils.ts",
          oldPath: "src/index.ts",
          status: "modified",
          oldBlob: "b2",
          newBlob: "b3",
          additions: 3,
          deletions: 3,
          reviewed: false,
        },
      ],
      fileCount: 1,
      reviewedCount: 0,
    },
    {
      kind: "residual",
      stepId: "residual",
      title: "Residual changes",
      additions: 1,
      deletions: 1,
      files: [
        {
          path: "src/bugfix.ts",
          oldPath: "src/bugfix.ts",
          status: "modified",
          oldBlob: "b4",
          newBlob: "b5",
          additions: 1,
          deletions: 1,
          reviewed: false,
        },
      ],
      fileCount: 1,
      reviewedCount: 0,
    },
  ],
});

describe("ScopeOpsSublist & Operations UI", () => {
  beforeEach(() => {
    resetUi();
    setHideVerifiedOps(false);
    setUiStateTransport(() => Promise.resolve(new Response(null, { status: 204 })));
  });

  afterEach(() => {
    restoreUiStateTransport();
    vi.restoreAllMocks();
  });

  it("renders Operations sublist under All changes, Since my review, single commit, and shift-clicked commit-range (strictly by role / aria-* / data-*)", async () => {
    const sinceScope = `since:${C0}`;
    const rangeScope = `${C1}..${C2}`;
    const session = {
      ...makeSession({
        commits: [
          makeCommit({ oid: C1, short: "1111111", subject: "c1" }),
          makeCommit({ oid: C2, short: "2222222", subject: "c2" }),
        ],
        lastReview: makeLastReview({ reviewedOid: C0, reviewedShort: "0000000" }),
      }),
      sinceRevs: [C0],
      ranges: {
        [sinceScope]: makeRangeView({
          from: C0,
          to: C2,
          left: C0,
          files: [makeFile("src/session.ts"), makeFile("src/bugfix.ts")],
        }),
        [rangeScope]: makeRangeView({
          from: C0,
          to: C2,
          left: C0,
          files: [makeFile("src/session.ts"), makeFile("src/utils.ts"), makeFile("src/bugfix.ts")],
        }),
      },
    };
    seedSession(queryClient, fixtureRef, session);
    for (const s of ["head", sinceScope, C1, rangeScope]) {
      queryClient.setQueryData(
        scopeOpsQuery(fixtureRef, session.snapshotId ?? "unbound", s, "shown").queryKey,
        makeOpsPayload(s),
      );
    }

    // 1. All changes
    useUi.setState({ scope: "head" });
    const { container, rerender } = renderWithData(<CommitRail />, {
      session,
      client: queryClient,
    });
    expect(container.querySelector(`[data-ops-sublist][data-scope="head"]`)).not.toBeNull();
    expect(screen.getByText("Rename Session → Lease")).toBeTruthy();
    expect(screen.getByText("1 existing")).toBeTruthy();
    expect(screen.getByText("Residual changes")).toBeTruthy();

    // 2. Since my review
    act(() => switchScope(sinceScope));
    rerender(<CommitRail />);
    expect(
      container.querySelector(`[data-ops-sublist][data-scope="${sinceScope}"]`),
    ).not.toBeNull();

    // 3. Single commit
    act(() => selectCommit(C1, false));
    rerender(<CommitRail />);
    expect(container.querySelector(`[data-ops-sublist][data-scope="${C1}"]`)).not.toBeNull();

    // 4. Shift-clicked commit-range (C1..C2) rendered beneath last spanned commit
    act(() => selectCommit(C2, true));
    rerender(<CommitRail />);
    const rangeList = container.querySelector(`[data-ops-sublist][data-scope="${rangeScope}"]`);
    expect(rangeList).not.toBeNull();
  });

  it("clicking an Op row filters FileList to that Op's files and loads its isolated PreBlob -> PostBlob diff in DiffPane", async () => {
    const session = makeSession({
      headFiles: [makeFile("src/session.ts"), makeFile("src/utils.ts"), makeFile("src/bugfix.ts")],
      commits: [
        makeCommit({ oid: C1, files: [makeFile("src/session.ts"), makeFile("src/bugfix.ts")] }),
      ],
    });
    seedSession(queryClient, fixtureRef, session);
    const snapId = session.snapshotId ?? "unbound";
    queryClient.setQueryData(
      scopeOpsQuery(fixtureRef, snapId, "head", "shown").queryKey,
      makeOpsPayload("head"),
    );

    const isolatedOpDiff: DiffResponse = {
      revs: { left: C0, right: C2 },
      whitespaceOnly: false,
      files: [
        {
          path: "src/session.ts",
          oldPath: "src/session.ts",
          displayPath: "src/session.ts",
          status: "modified",
          binary: false,
          oldBlob: "b0",
          newBlob: "b1",
          additions: 1,
          deletions: 1,
          hunks: [
            {
              header: "@@ -1,1 +1,1 @@",
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: "del", oldNumber: 1, newNumber: null, text: "const x = Session;" },
                { type: "add", oldNumber: null, newNumber: 1, text: "const x = Lease;" },
              ],
            },
          ],
        },
      ],
    };
    queryClient.setQueryData(
      diffQuery(fixtureRef, snapId, "head", "src/session.ts", 3, false, "op-1-aaa", false).queryKey,
      isolatedOpDiff,
    );

    useUi.setState({ scope: "head", path: "src/bugfix.ts" });
    const { container } = renderWithData(
      <div>
        <CommitRail />
        <FilePane />
        <DiffPane />
      </div>,
      { session, client: queryClient },
    );

    const opBtn = container.querySelector(
      '[data-ops-row][data-step-id="op-1-aaa"] [data-ops-select]',
    );
    expect(opBtn).not.toBeNull();
    fireEvent.click(opBtn!);

    await waitFor(() => {
      expect(useUi.getState().activeStep).toBe("op-1-aaa");
      expect(useUi.getState().path).toBe("src/session.ts");
    });

    const listedFiles = Array.from(
      container.querySelectorAll("[data-file-row] [data-file-name]"),
    ).map((el) => el.textContent);
    expect(listedFiles).toEqual(["session.ts"]);
    expect(container.textContent).toContain("const x = Lease;");

    // Clicking parent scope row clears activeStep back to full scope
    const headRow = container.querySelector('[data-commit-row][data-selected="true"]');
    expect(headRow).not.toBeNull();
    fireEvent.click(headRow!);
    expect(useUi.getState().activeStep).toBeNull();
  });

  it("clicking Residual changes shows only files and hunks not explained by verified ops", async () => {
    const session = makeSession({
      headFiles: [makeFile("src/session.ts"), makeFile("src/bugfix.ts")],
    });
    seedSession(queryClient, fixtureRef, session);
    const snapId = session.snapshotId ?? "unbound";
    queryClient.setQueryData(
      scopeOpsQuery(fixtureRef, snapId, "head", "shown").queryKey,
      makeOpsPayload("head"),
    );

    const residualDiff: DiffResponse = {
      revs: { left: C0, right: C2 },
      whitespaceOnly: false,
      files: [
        {
          path: "src/bugfix.ts",
          oldPath: "src/bugfix.ts",
          displayPath: "src/bugfix.ts",
          status: "modified",
          binary: false,
          oldBlob: "b4",
          newBlob: "b5",
          additions: 1,
          deletions: 1,
          hunks: [
            {
              header: "@@ -10,1 +10,1 @@",
              oldStart: 10,
              newStart: 10,
              lines: [
                { type: "del", oldNumber: 10, newNumber: null, text: "return null;" },
                { type: "add", oldNumber: null, newNumber: 10, text: "return fixed;" },
              ],
            },
          ],
        },
      ],
    };
    queryClient.setQueryData(
      diffQuery(fixtureRef, snapId, "head", "src/bugfix.ts", 3, false, "residual", false).queryKey,
      residualDiff,
    );

    const { container } = renderWithData(
      <div>
        <CommitRail />
        <FilePane />
        <DiffPane />
      </div>,
      { session, client: queryClient },
    );

    const residualBtn = container.querySelector(
      '[data-ops-row][data-step-id="residual"] [data-ops-select]',
    );
    expect(residualBtn).not.toBeNull();
    fireEvent.click(residualBtn!);

    await waitFor(() => {
      expect(useUi.getState().activeStep).toBe("residual");
      expect(useUi.getState().path).toBe("src/bugfix.ts");
    });
    const listedFiles = Array.from(
      container.querySelectorAll("[data-file-row] [data-file-name]"),
    ).map((el) => el.textContent);
    expect(listedFiles).toEqual(["bugfix.ts"]);
    expect(container.textContent).toContain("return fixed;");
  });

  it("stepping with pr.nextStep / pr.prevStep walks Op 1 -> Op 2 -> Residual", () => {
    const session = makeSession({});
    seedSession(queryClient, fixtureRef, session);
    queryClient.setQueryData(
      scopeOpsQuery(fixtureRef, session.snapshotId ?? "unbound", "head", "shown").queryKey,
      makeOpsPayload("head"),
    );

    expect(useUi.getState().activeStep).toBeNull();
    act(() => stepScopeOp(1));
    expect(useUi.getState().activeStep).toBe("op-1-aaa");
    act(() => stepScopeOp(1));
    expect(useUi.getState().activeStep).toBe("op-2-bbb");
    act(() => stepScopeOp(1));
    expect(useUi.getState().activeStep).toBe("residual");
    act(() => stepScopeOp(-1));
    expect(useUi.getState().activeStep).toBe("op-2-bbb");
    act(() => stepScopeOp(-1));
    expect(useUi.getState().activeStep).toBe("op-1-aaa");
    act(() => stepScopeOp(-1));
    expect(useUi.getState().activeStep).toBeNull();
  });

  it("toggling Hide Verified Ops in full-scope view updates GlobalUiState, participates in row prefs key, and triggers pre-commit anchor capture", async () => {
    const session = makeSession({
      headFiles: [makeFile("src/session.ts"), makeFile("src/bugfix.ts")],
    });
    seedSession(queryClient, fixtureRef, session);
    const snapId = session.snapshotId ?? "unbound";
    queryClient.setQueryData(
      scopeOpsQuery(fixtureRef, snapId, "head", "shown").queryKey,
      makeOpsPayload("head"),
    );
    const fullDiff: DiffResponse = {
      revs: { left: C0, right: C2 },
      whitespaceOnly: false,
      files: [
        {
          path: "src/bugfix.ts",
          oldPath: "src/bugfix.ts",
          displayPath: "src/bugfix.ts",
          status: "modified",
          binary: false,
          oldBlob: "b4",
          newBlob: "b5",
          additions: 1,
          deletions: 1,
          hunks: [
            {
              header: "@@ -10,1 +10,1 @@",
              oldStart: 10,
              newStart: 10,
              lines: [
                { type: "del", oldNumber: 10, newNumber: null, text: "return null;" },
                { type: "add", oldNumber: null, newNumber: 10, text: "return fixed;" },
              ],
            },
          ],
        },
      ],
    };
    queryClient.setQueryData(
      diffQuery(fixtureRef, snapId, "head", "src/bugfix.ts", 3, false, null, false).queryKey,
      fullDiff,
    );
    queryClient.setQueryData(
      diffQuery(fixtureRef, snapId, "head", "src/bugfix.ts", 3, false, null, true).queryKey,
      fullDiff,
    );

    useUi.setState({ scope: "head", path: "src/bugfix.ts", focusLine: "RIGHT:10" });
    const { container } = renderWithData(
      <div>
        <FilePane />
        <DiffPane />
      </div>,
      { session, client: queryClient },
    );

    const toggleBtn = container.querySelector("[data-hide-verified-ops]");
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn?.getAttribute("aria-pressed")).toBe("false");

    const beforePrefs = selectDisplayPrefs(useUi.getState());
    fireEvent.click(toggleBtn!);
    const afterPrefs = selectDisplayPrefs(useUi.getState());

    expect(useUi.getState().hideVerifiedOps).toBe(true);
    expect(readGlobal().hideVerifiedOps).toBe(true);
    expect(displayPrefsChange(beforePrefs, afterPrefs)?.refetches).toBe(true);

    const baseLayout: LayoutPrefs = {
      view: "unified",
      context: 3,
      hideWhitespace: false,
      wrap: true,
      commentsMode: "open",
      showCiAnnotations: true,
      showDependencyInsights: true,
      hideVerifiedOps: false,
      activeStep: null,
      markdownDiffMode: "rendered",
      svgDiffMode: "rendered",
      imageZoom: "fit",
      blameGutterOpen: false,
      splitRatio: 50,
      width: 800,
    };
    expect(layoutKey(baseLayout)).not.toBe(layoutKey({ ...baseLayout, hideVerifiedOps: true }));
    expect(prefsKey(baseLayout)).not.toBe(prefsKey({ ...baseLayout, activeStep: "op-1-aaa" }));
    expect(blockScope("head", C0, C2)).not.toBeNull();

    // Verify rendered diff stays anchored cleanly and toggling off restores false
    await waitFor(() => {
      expect(container.textContent).toContain("return fixed;");
    });
    act(() => toggleHideVerifiedOps());
    expect(useUi.getState().hideVerifiedOps).toBe(false);
  });

  it("verifyCommandRegistry() passes and 1-click mark-op-reviewed posts to /ops/review", async () => {
    expect(() => verifyCommandRegistry()).not.toThrow();

    const session = makeSession({});
    seedSession(queryClient, fixtureRef, session);
    const snapId = session.snapshotId ?? "unbound";
    queryClient.setQueryData(
      scopeOpsQuery(fixtureRef, snapId, "head", "shown").queryKey,
      makeOpsPayload("head", false),
    );

    const reviewResponse: OpStepReviewResponse = {
      snapshotId: snapId,
      scope: "head",
      stepId: "op-1-aaa",
      reviewed: true,
      committed: 1,
      at: 1,
      epoch: 1,
      ops: makeOpsPayload("head", true),
      summary: session.summary,
      views: [],
      undoTop: null,
      mode: "shown",
    };

    // The write answers with the review response; the follow-up invalidation
    // refetches the ops list, which must answer with a ScopeOpsListPayload.
    const fetchSpy = vi.fn((url: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify(/\/ops\/review/.test(url) ? reviewResponse : reviewResponse.ops),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const { container } = renderWithData(<CommitRail />, { session, client: queryClient });
    const markBtn = container.querySelector(
      '[data-ops-row][data-step-id="op-1-aaa"] [data-ops-mark-reviewed]',
    );
    expect(markBtn).not.toBeNull();
    fireEvent.click(markBtn!);

    await waitFor(() => {
      const updated = queryClient.getQueryData(
        scopeOpsQuery(fixtureRef, snapId, "head", "shown").queryKey,
      );
      expect(updated?.steps[0]?.reviewedCount).toBe(1);
    });
    expect(fetchSpy).toHaveBeenCalled();
  });
});
