import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type {
  CheckAnnotationPayload,
  CheckAnnotationsPayload,
  ChecksRollupPayload,
  CodeMove,
  DiffFile,
  DiffLine,
  DiffResponse,
  SessionPayload,
} from "@purr/api-types";

import {
  checkAnnotationsKey,
  diffKey,
  lineMapKey,
  marksKey,
  marksPrefix,
  movesKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import {
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeCheckStatus,
  makeSession,
  resetUi,
  scopeDiffRevs,
} from "../test/fixtures.tsx";
import { DiffPane } from "./DiffPane.tsx";

const testMarksKey = (scope: string) => marksKey(fixtureRef, "unbound", scope, "shown");

const HEAD = "head000000000000000000000000000000000000";

const defaultRollup: ChecksRollupPayload = {
  overall: "failure",
  checks: [
    makeCheckStatus({
      name: "CI / lint",
      status: "COMPLETED",
      conclusion: "FAILURE",
      url: "https://github.com/octo/purr/actions/runs/1",
      startedAt: "2026-09-23T00:00:00Z",
      completedAt: "2026-09-23T00:01:00Z",
    }),
  ],
};

const makeAnnotation = (
  overrides: Partial<CheckAnnotationPayload> = {},
): CheckAnnotationPayload => ({
  id: "check-1:0",
  checkKey: overrides.checkKey ?? "CI / lint",
  checkName: "CI / lint",
  workflowName: null,
  checkUrl: "https://github.com/octo/purr/actions/runs/1",
  path: "src/widget.ts",
  startLine: 10,
  endLine: 10,
  startColumn: null,
  endColumn: null,
  level: "FAILURE",
  title: "SyntaxError",
  message: "Unexpected token in widget parser",
  rawDetails: null,
  ...overrides,
});

const ctx = (oldNumber: number, newNumber: number, text = "const a = 1;"): DiffLine => ({
  type: "context",
  oldNumber,
  newNumber,
  text,
});

const makeDiffFile = (lines: DiffLine[]): DiffFile => ({
  oldPath: "src/widget.ts",
  oldBlob: null,
  newBlob: null,
  path: "src/widget.ts",
  status: "modified",
  binary: false,
  displayPath: "src/widget.ts",
  additions: 0,
  deletions: 0,
  hunks: [
    {
      header: "@@ -1,20 +1,20 @@",
      oldStart: 1,
      newStart: 1,
      lines,
    },
  ],
});

const renderDiff = ({
  diffResponse,
  session,
  annotationsPayload,
  moves = [],
}: {
  diffResponse: DiffResponse;
  session: SessionPayload;
  annotationsPayload: CheckAnnotationsPayload;
  moves?: CodeMove[];
}) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), emptyReview);
  client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  client.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
    base: session.base,
    head: session.head,
    moves,
    complete: true,
    limited: false,
    skippedFiles: 0,
    skippedPaths: [],
  });
  client.setQueryData(testMarksKey("head"), emptyMarks);
  client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);

  // Both context 3 with hideWhitespace false and true, at the revs the
  // server answers the head scope with.
  const atHead = { ...diffResponse, revs: scopeDiffRevs(session, "head")! };
  client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, false), atHead);
  client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), atHead);

  client.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), annotationsPayload);

  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );

  return Object.assign(render(<DiffPane />, { wrapper }), { client });
};

const annotatedSession = (): SessionPayload => {
  const session = makeSession({
    head: HEAD,
    pr: {
      number: 7,
      title: "Add widgets",
      body: "",
      url: "https://github.com/octo/purr/pull/7",
      baseRefName: "main",
      headRefName: "feature",
      isDraft: false,
      state: "OPEN",
      additions: 1,
      deletions: 0,
      checks: defaultRollup,
      review: {
        decision: "none",
        githubDecision: null,
        reviewRequired: false,
        approvedBy: [],
        changesRequestedBy: [],
        commentedBy: [],
        dismissed: [],
        awaiting: [],
        latest: null,
        reviewers: [],
      },
      lifecycle: { merged: null, closedAt: null },
      assignees: [],
    },
    headFiles: [
      {
        status: "modified",
        oldPath: "src/widget.ts",
        path: "src/widget.ts",
        blob: "b",
        reviewed: false,
        additions: 1,
        deletions: 0,
        generated: false,
      },
    ],
  });
  return session;
};

describe("DiffPane CI check annotations rendering", () => {
  beforeEach(() => {
    resetUi({
      pr: fixtureRef,
      routeSettled: true,
      booted: true,
      scope: "head",
      path: "src/widget.ts",
      view: "unified",
      context: 3,
      hideWhitespace: false,
      showCiAnnotations: true,
    });
  });

  it("renders a level-colored band on the row and an annotation card in unified view", () => {
    const lines = Array.from({ length: 20 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = makeDiffFile(lines);
    const session = makeSession({
      head: HEAD,
      pr: {
        number: 7,
        title: "Add widgets",
        body: "",
        url: "https://github.com/octo/purr/pull/7",
        baseRefName: "main",
        headRefName: "feature",
        isDraft: false,
        state: "OPEN",
        additions: 1,
        deletions: 0,
        checks: defaultRollup,
        review: {
          decision: "none",
          githubDecision: null,
          reviewRequired: false,
          approvedBy: [],
          changesRequestedBy: [],
          commentedBy: [],
          dismissed: [],
          awaiting: [],
          latest: null,
          reviewers: [],
        },
        lifecycle: { merged: null, closedAt: null },
        assignees: [],
      },
      headFiles: [
        {
          status: "modified",
          oldPath: "src/widget.ts",
          path: "src/widget.ts",
          blob: "b",
          reviewed: false,
          additions: 1,
          deletions: 0,
          generated: false,
        },
      ],
    });

    const annotation = makeAnnotation({
      id: "a1",
      level: "FAILURE",
      title: "SyntaxError",
      message: "Unexpected token in widget parser",
    });

    const { container } = renderDiff({
      diffResponse: {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      },
      session,
      annotationsPayload: {
        scope: "head",
        view: HEAD,
        head: HEAD,
        items: [{ annotation, sourceRev: HEAD, provenance: null }],
        runs: [],
        truncated: [],
        loading: false,
      },
    });

    // Level-colored band on annotated row line 10
    const annotatedCell = container.querySelector("td.code.annotation-range-failure");
    expect(annotatedCell).toBeTruthy();

    // Compact card rendered under line 10
    expect(screen.getByText("Error")).toBeTruthy();
    expect(screen.getByText("SyntaxError")).toBeTruthy();
    expect(screen.getByText("Unexpected token in widget parser")).toBeTruthy();
    // Its row is a place-keeper block of its own (lib/placeKeeper.ts's `PlaceRow`).
    expect(screen.getByText("SyntaxError").closest("tr")?.hasAttribute("data-place-block")).toBe(
      true,
    );
  });

  it("renders a level-colored band on RIGHT side and card in split view", () => {
    resetUi({
      pr: fixtureRef,
      routeSettled: true,
      booted: true,
      scope: "head",
      path: "src/widget.ts",
      view: "split",
      context: 3,
      hideWhitespace: false,
      showCiAnnotations: true,
    });

    const lines = Array.from({ length: 20 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = makeDiffFile(lines);
    const session = makeSession({
      head: HEAD,
      pr: {
        number: 7,
        title: "Add widgets",
        body: "",
        url: "https://github.com/octo/purr/pull/7",
        baseRefName: "main",
        headRefName: "feature",
        isDraft: false,
        state: "OPEN",
        additions: 1,
        deletions: 0,
        checks: defaultRollup,
        review: {
          decision: "none",
          githubDecision: null,
          reviewRequired: false,
          approvedBy: [],
          changesRequestedBy: [],
          commentedBy: [],
          dismissed: [],
          awaiting: [],
          latest: null,
          reviewers: [],
        },
        lifecycle: { merged: null, closedAt: null },
        assignees: [],
      },
      headFiles: [
        {
          status: "modified",
          oldPath: "src/widget.ts",
          path: "src/widget.ts",
          blob: "b",
          reviewed: false,
          additions: 1,
          deletions: 0,
          generated: false,
        },
      ],
    });

    const annotation = makeAnnotation({
      id: "a1",
      level: "WARNING",
      title: "Deprecation",
      message: "WidgetApi is deprecated",
    });

    const { container } = renderDiff({
      diffResponse: {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      },
      session,
      annotationsPayload: {
        scope: "head",
        view: HEAD,
        head: HEAD,
        items: [{ annotation, sourceRev: HEAD, provenance: null }],
        runs: [],
        truncated: [],
        loading: false,
      },
    });

    // RIGHT side has annotation band
    const rightCell = container.querySelector("td.code.right.annotation-range-warning");
    expect(rightCell).toBeTruthy();

    // LEFT side does not have annotation band
    const leftCell = container.querySelector("td.code.left.annotation-range-warning");
    expect(leftCell).toBeNull();

    // Card rendered with "Warning" label
    expect(screen.getByText("Warning")).toBeTruthy();
    expect(screen.getByText("Deprecation")).toBeTruthy();
  });

  it("hides diff bands, cards, and unplaced block when showCiAnnotations setting is off", () => {
    resetUi({
      pr: fixtureRef,
      routeSettled: true,
      booted: true,
      scope: "head",
      path: "src/widget.ts",
      view: "unified",
      context: 3,
      hideWhitespace: false,
      showCiAnnotations: false, // OFF!
    });

    const lines = Array.from({ length: 20 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = makeDiffFile(lines);
    const session = makeSession({
      head: HEAD,
      pr: {
        number: 7,
        title: "Add widgets",
        body: "",
        url: "https://github.com/octo/purr/pull/7",
        baseRefName: "main",
        headRefName: "feature",
        isDraft: false,
        state: "OPEN",
        additions: 1,
        deletions: 0,
        checks: defaultRollup,
        review: {
          decision: "none",
          githubDecision: null,
          reviewRequired: false,
          approvedBy: [],
          changesRequestedBy: [],
          commentedBy: [],
          dismissed: [],
          awaiting: [],
          latest: null,
          reviewers: [],
        },
        lifecycle: { merged: null, closedAt: null },
        assignees: [],
      },
      headFiles: [
        {
          status: "modified",
          oldPath: "src/widget.ts",
          path: "src/widget.ts",
          blob: "b",
          reviewed: false,
          additions: 1,
          deletions: 0,
          generated: false,
        },
      ],
    });

    const annotation = makeAnnotation({
      id: "a1",
      level: "FAILURE",
      title: "SyntaxError",
      message: "Unexpected token in widget parser",
    });

    const { container } = renderDiff({
      diffResponse: {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      },
      session,
      annotationsPayload: {
        scope: "head",
        view: HEAD,
        head: HEAD,
        items: [{ annotation, sourceRev: HEAD, provenance: null }],
        runs: [],
        truncated: [],
        loading: false,
      },
    });

    // Setting is off: bands and cards are hidden!
    expect(container.querySelector(".annotation-range-failure")).toBeNull();
    expect(screen.queryByText("SyntaxError")).toBeNull();
    expect(screen.queryByText("Unexpected token in widget parser")).toBeNull();
    expect(container.querySelector("[data-unplaced-annotations]")).toBeNull();
  });

  it("renders unplaced annotations block for annotations on lines outside the rendered hunks", () => {
    // Diff only renders lines 1..10
    const lines = Array.from({ length: 10 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = makeDiffFile(lines);
    const session = makeSession({
      head: HEAD,
      pr: {
        number: 7,
        title: "Add widgets",
        body: "",
        url: "https://github.com/octo/purr/pull/7",
        baseRefName: "main",
        headRefName: "feature",
        isDraft: false,
        state: "OPEN",
        additions: 1,
        deletions: 0,
        checks: defaultRollup,
        review: {
          decision: "none",
          githubDecision: null,
          reviewRequired: false,
          approvedBy: [],
          changesRequestedBy: [],
          commentedBy: [],
          dismissed: [],
          awaiting: [],
          latest: null,
          reviewers: [],
        },
        lifecycle: { merged: null, closedAt: null },
        assignees: [],
      },
      headFiles: [
        {
          status: "modified",
          oldPath: "src/widget.ts",
          path: "src/widget.ts",
          blob: "b",
          reviewed: false,
          additions: 1,
          deletions: 0,
          generated: false,
        },
      ],
    });

    // Annotation is on line 50 (outside rendered hunks 1..10)
    const annotation = makeAnnotation({
      id: "a1",
      startLine: 50,
      endLine: 50,
      level: "FAILURE",
      title: "UnrenderedError",
      message: "Error on unrendered line 50",
    });

    const { container } = renderDiff({
      diffResponse: {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      },
      session,
      annotationsPayload: {
        scope: "head",
        view: HEAD,
        head: HEAD,
        items: [{ annotation, sourceRev: HEAD, provenance: null }],
        runs: [],
        truncated: [],
        loading: false,
      },
    });

    // Unplaced annotations block is present
    const unplacedBlock = container.querySelector("[data-unplaced-annotations]");
    expect(unplacedBlock).toBeTruthy();
    expect(screen.getByText(/1 CI check annotation on lines not in this view/)).toBeTruthy();

    // Displays line number, reason, and card inside unplaced block
    expect(screen.getByText(/Line 50:/)).toBeTruthy();
    expect(screen.getByText(/outside the rendered hunks in this view/)).toBeTruthy();
    expect(screen.getByText("UnrenderedError")).toBeTruthy();
    expect(screen.getByText("Error on unrendered line 50")).toBeTruthy();
  });

  it("never hangs a runner-level `.github` annotation on a file's rows", () => {
    const lines = Array.from({ length: 20 }, (_, i) => ctx(i + 1, i + 1));
    const { container } = renderDiff({
      diffResponse: {
        files: [makeDiffFile(lines)],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      },
      session: annotatedSession(),
      annotationsPayload: {
        scope: "head",
        view: HEAD,
        head: HEAD,
        items: [
          {
            annotation: makeAnnotation({
              id: "runner",
              path: ".github",
              message: "Process completed with exit code 1.",
            }),
            sourceRev: HEAD,
            provenance: null,
          },
        ],
        runs: [],
        truncated: [],
        loading: false,
      },
    });
    expect(container.querySelector('[class*="annotation-range-"]')).toBeNull();
    expect(screen.queryByText("Process completed with exit code 1.")).toBeNull();
    expect(container.querySelector("[data-unplaced-annotations]")).toBeNull();
  });

  it("DiffPane places server-provided items in a commit scope with the provenance label and does NOT issue a second annotations request", () => {
    const C1 = "c100000000000000000000000000000000000000";
    resetUi({
      pr: fixtureRef,
      routeSettled: true,
      booted: true,
      scope: C1,
      path: "src/widget.ts",
      view: "unified",
      context: 3,
      hideWhitespace: false,
      showCiAnnotations: true,
    });

    const lines = Array.from({ length: 20 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = makeDiffFile(lines);
    const session = annotatedSession();
    session.commits = [
      {
        oid: C1,
        short: "c100000",
        author: "Dev",
        date: "2026-09-23T00:00:00Z",
        subject: "commit 1",
        body: "",
        files: [
          {
            status: "modified",
            oldPath: "src/widget.ts",
            path: "src/widget.ts",
            blob: "b1",
            reviewed: false,
            additions: 1,
            deletions: 0,
            generated: false,
          },
        ],
        reviewedCount: 0,
        fileCount: 1,
        mode: "shown" as const,
        churn: {
          handwritten: { additions: 1, deletions: 0 },
          generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
          suffixes: [],
        },
        checks: null,
        left: "parent",
        baseline: "exact" as const,
        resolution: "fixture-exact",
      },
    ];

    const annotation = makeAnnotation({
      id: "a1",
      level: "FAILURE",
      title: "SyntaxError",
      message: "Unexpected token at head",
      startLine: 10,
      endLine: 10,
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(testMarksKey(C1), emptyMarks);
    client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);

    client.setQueryData(diffKey(fixtureRef, "unbound", C1, "src/widget.ts", 3, false), {
      files: [diffFile],
      revs: scopeDiffRevs(session, C1)!,
      whitespaceOnly: false,
    });
    client.setQueryData(diffKey(fixtureRef, "unbound", C1, "src/widget.ts", 3, true), {
      files: [diffFile],
      revs: scopeDiffRevs(session, C1)!,
      whitespaceOnly: false,
    });

    // Provide line map from HEAD to C1 as same
    client.setQueryData(
      lineMapKey(
        fixtureRef,
        session.snapshotId ?? "unbound",
        { rev: HEAD, path: "src/widget.ts" },
        { rev: C1, path: "src/widget.ts" },
      ),
      { status: "same", hunks: [] },
    );

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    client.setQueryData(checkAnnotationsKey(fixtureRef, session.snapshotId ?? "unbound", C1), {
      scope: C1,
      view: C1,
      head: HEAD,
      items: [
        {
          annotation,
          sourceRev: HEAD,
          provenance: "head",
        },
      ],
      runs: [],
      truncated: [],
      loading: false,
    });

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    render(<DiffPane />, { wrapper });

    // Annotation card renders on line 10 with provenance label "Reported on the PR head"
    expect(screen.getByText("SyntaxError")).toBeTruthy();
    const provenanceEl = screen.getByText(
      new RegExp(`Reported on the PR head.*${HEAD.slice(0, 7)}`),
    );
    expect(provenanceEl).toBeTruthy();

    // Verify it did not issue a second annotations request
    const annotationCalls = (fetchMock.mock.calls as unknown[][]).filter((call) =>
      String(call[0]).includes("/annotations"),
    );
    expect(annotationCalls.length).toBe(0);
  });

  it("shows 'Loading more checks…' in unplaced annotations block while loading is true and hides it when loading is false", async () => {
    const lines = Array.from({ length: 10 }, (_, i) => ctx(i + 1, i + 1));
    const diffFile = makeDiffFile(lines);
    const session = annotatedSession();
    const annotation = makeAnnotation({
      id: "a1",
      startLine: 50,
      endLine: 50,
      level: "FAILURE",
      title: "UnrenderedError",
      message: "Error on unrendered line 50",
    });

    const payload: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [{ annotation, sourceRev: HEAD, provenance: null }],
      runs: [],
      truncated: [],
      loading: true,
    };

    const { client } = renderDiff({
      diffResponse: {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      },
      session,
      annotationsPayload: payload,
    });

    expect(screen.getByText("Loading more checks…")).toBeTruthy();

    client.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), {
      ...payload,
      loading: false,
    });

    expect(await screen.findByText(/1 CI check annotation on lines not in this view/)).toBeTruthy();
    expect(screen.queryByText("Loading more checks…")).toBeNull();
  });
});

describe("a move arrow passing an annotation row", () => {
  it.each(["unified", "split"] as const)(
    "split draws the lanes crossing it in a layer above the card; unified passes under it (%s)",
    (view) => {
      resetUi({
        pr: fixtureRef,
        routeSettled: true,
        booted: true,
        scope: "head",
        path: "src/widget.ts",
        view,
        context: 3,
        hideWhitespace: false,
        showCiAnnotations: true,
      });
      // Old line 5 moves to new line 14; the annotation sits on new line 10, between the ends.
      const lines: DiffLine[] = [
        ...Array.from({ length: 4 }, (_, i) => ctx(i + 1, i + 1)),
        { type: "del", oldNumber: 5, newNumber: null, text: "moved();" },
        ...Array.from({ length: 9 }, (_, i) => ctx(i + 6, i + 5)),
        { type: "add", oldNumber: null, newNumber: 14, text: "moved();" },
        ...Array.from({ length: 4 }, (_, i) => ctx(i + 15, i + 15)),
      ];
      const move: CodeMove = {
        id: "m-arrow",
        kind: "exact",
        source: { path: "src/widget.ts", startLine: 5, endLine: 5 },
        target: { path: "src/widget.ts", startLine: 14, endLine: 14 },
      };
      renderDiff({
        diffResponse: {
          files: [makeDiffFile(lines)],
          revs: { left: "base-sha", right: "head-sha" },
          whitespaceOnly: false,
        },
        session: annotatedSession(),
        annotationsPayload: {
          scope: "head",
          view: HEAD,
          head: HEAD,
          items: [{ annotation: makeAnnotation({ id: "a1" }), sourceRev: HEAD, provenance: null }],
          runs: [],
          truncated: [],
          loading: false,
        },
        moves: [move],
      });
      const cell = screen.getByText("SyntaxError").closest("td")!;
      // The arrow is drawn: the rows between its ends carry it.
      expect(document.querySelectorAll('[data-move-piece="out"]')).toHaveLength(1);
      if (view === "unified") {
        // Unified: the arrow passes under the full-width row, so no stroke crosses its text.
        expect(
          cell.closest("tr")!.querySelector("[data-move-overlay], [data-move-piece]"),
        ).toBeNull();
        return;
      }
      const overlay = cell.querySelector(":scope > [data-move-overlay]");
      const runs = [...(overlay?.querySelectorAll("[data-move-piece]") ?? [])];
      expect(runs.map((run) => run.getAttribute("data-move-piece"))).toEqual(["through"]);
      expect(runs[0]?.getAttribute("data-lane")).toBe("0");
      expect(runs[0]?.getAttribute("data-move-key")).toBe("m-arrow");
      // The card stays a plain child of the cell, beside (not inside) the layer.
      expect(overlay?.contains(screen.getByText("SyntaxError"))).toBe(false);
    },
  );
});
