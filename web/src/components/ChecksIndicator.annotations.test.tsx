import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import type {
  CheckAnnotationPayload,
  CheckAnnotationsPayload,
  ChecksRollupPayload,
} from "@purr/api-types";

import * as actions from "../actions.ts";
import { checkAnnotationsKey } from "../queries.ts";
import {
  clientOnOrigin,
  fixtureRef,
  makeCheckStatus,
  makeSession,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { ChecksIndicator } from "./ChecksIndicator.tsx";

const HEAD = "head000000000000000000000000000000000000";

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
  title: "TypeError",
  message: "Property 'foo' does not exist on type 'Bar'",
  rawDetails: null,
  ...overrides,
});

const defaultRollup: ChecksRollupPayload = {
  overall: "failure",
  checks: [
    makeCheckStatus({
      name: "CI / lint",
      checkKey: "CI / lint",
      status: "COMPLETED",
      conclusion: "FAILURE",
      url: "https://github.com/octo/purr/actions/runs/1",
      startedAt: "2026-09-23T00:00:00Z",
      completedAt: "2026-09-23T00:01:00Z",
    }),
  ],
};

const makeTestSession = () =>
  makeSession({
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

describe("ChecksIndicator annotations", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, routeSettled: true, booted: true });
  });

  it("shows annotation counts by level on the check row and expands the annotation list", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });

    const session = makeTestSession();

    const annotationsPayload: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [
        {
          annotation: makeAnnotation({ id: "a1", level: "FAILURE", title: "Error 1" }),
          sourceRev: HEAD,
          provenance: null,
        },
        {
          annotation: makeAnnotation({
            id: "a2",
            level: "WARNING",
            title: "Warn 1",
            startLine: 12,
            endLine: 12,
          }),
          sourceRev: HEAD,
          provenance: null,
        },
      ],
      runs: [],
      truncated: [],
      loading: false,
    };

    client.setQueryData(
      checkAnnotationsKey(fixtureRef, session.snapshotId ?? "unbound", "head"),
      annotationsPayload,
    );

    const { container } = renderWithData(
      <ChecksIndicator
        rollup={defaultRollup}
        session={session}
        annotationsData={annotationsPayload}
      />,
      {
        client,
        session,
      },
    );

    const chip = container.querySelector<HTMLElement>("[data-checks-chip]");
    expect(chip).toBeTruthy();
    fireEvent.mouseEnter(chip!);

    // Check row shows level counts: 1 error, 1 warning
    expect(screen.getByText(/1 error/)).toBeTruthy();
    expect(screen.getByText(/1 warning/)).toBeTruthy();

    // Toggle expand button to show annotations
    const expandBtn = screen.getByRole("button", { name: /Expand annotations for CI \/ lint/i });
    fireEvent.click(expandBtn);

    // Both annotations listed
    expect(screen.getByText("Error 1")).toBeTruthy();
    expect(screen.getByText("Warn 1")).toBeTruthy();
    expect(screen.getByText("src/widget.ts:10")).toBeTruthy();
    expect(screen.getByText("src/widget.ts:12")).toBeTruthy();
  });

  it("navigates to file and line when clicking a file annotation in session headFiles", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });

    const session = makeTestSession();

    const annotation = makeAnnotation({
      id: "a1",
      path: "src/widget.ts",
      startLine: 10,
      endLine: 10,
    });
    const annotationsPayload: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [{ annotation, sourceRev: HEAD, provenance: null }],
      runs: [],
      truncated: [],
      loading: false,
    };

    client.setQueryData(
      checkAnnotationsKey(fixtureRef, session.snapshotId ?? "unbound", "head"),
      annotationsPayload,
    );

    const jumpSpy = vi.spyOn(actions, "jumpToAnnotation").mockImplementation(() => {});

    const { container } = renderWithData(
      <ChecksIndicator
        rollup={defaultRollup}
        session={session}
        annotationsData={annotationsPayload}
      />,
      {
        client,
        session,
      },
    );

    const chip = container.querySelector<HTMLElement>("[data-checks-chip]");
    fireEvent.mouseEnter(chip!);

    const expandBtn = screen.getByRole("button", { name: /Expand annotations for CI \/ lint/i });
    fireEvent.click(expandBtn);

    const jumpBtn = screen.getByRole("button", { name: /src\/widget\.ts:10/i });
    fireEvent.click(jumpBtn);

    expect(jumpSpy).toHaveBeenCalledWith(annotation);
    jumpSpy.mockRestore();
  });

  it("renders .github and non-PR file annotations as plain text under 'Check messages'", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });

    const session = makeTestSession();

    const fileAnnotation = makeAnnotation({
      id: "a1",
      path: "src/widget.ts",
      startLine: 10,
      endLine: 10,
      title: "File lint error",
    });
    const runnerAnnotation = makeAnnotation({
      id: "runner1",
      path: ".github",
      startLine: 1,
      endLine: 1,
      title: null,
      message: "Process completed with exit code 1.",
    });

    const annotationsPayload: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [
        { annotation: runnerAnnotation, sourceRev: HEAD, provenance: null },
        { annotation: fileAnnotation, sourceRev: HEAD, provenance: null },
      ],
      runs: [],
      truncated: [
        { checkKey: "CI / lint", checkName: "CI / lint", workflowName: null, shown: 2, total: 15 },
      ],
      loading: false,
    };

    client.setQueryData(
      checkAnnotationsKey(fixtureRef, session.snapshotId ?? "unbound", "head"),
      annotationsPayload,
    );

    const { container } = renderWithData(
      <ChecksIndicator
        rollup={defaultRollup}
        session={session}
        annotationsData={annotationsPayload}
      />,
      {
        client,
        session,
      },
    );

    const chip = container.querySelector<HTMLElement>("[data-checks-chip]");
    fireEvent.mouseEnter(chip!);

    const expandBtn = screen.getByRole("button", { name: /Expand annotations for CI \/ lint/i });
    fireEvent.click(expandBtn);

    // File annotation is listed first and has a jump button
    expect(screen.getByRole("button", { name: /src\/widget\.ts:10/i })).toBeTruthy();

    // Check messages heading exists
    expect(screen.getByText("Check messages")).toBeTruthy();

    // Runner annotation is plain text, NOT a button
    expect(screen.queryByRole("button", { name: /\.github:1/i })).toBeNull();
    expect(screen.getByText(".github:1")).toBeTruthy();
    expect(screen.getByText("Process completed with exit code 1.")).toBeTruthy();

    // Truncated string is shown honestly
    expect(screen.getByText("showing 2 of 15")).toBeTruthy();
  });

  it("renders no title element when title is null", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });

    const session = makeTestSession();

    const annotationWithoutTitle = makeAnnotation({
      id: "a1",
      path: "src/widget.ts",
      title: null,
      message: "Lint failure without title",
    });

    const annotationsPayload: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [{ annotation: annotationWithoutTitle, sourceRev: HEAD, provenance: null }],
      runs: [],
      truncated: [],
      loading: false,
    };

    client.setQueryData(
      checkAnnotationsKey(fixtureRef, session.snapshotId ?? "unbound", "head"),
      annotationsPayload,
    );

    const { container } = renderWithData(
      <ChecksIndicator
        rollup={defaultRollup}
        session={session}
        annotationsData={annotationsPayload}
      />,
      {
        client,
        session,
      },
    );

    const chip = container.querySelector<HTMLElement>("[data-checks-chip]");
    fireEvent.mouseEnter(chip!);

    const expandBtn = screen.getByRole("button", { name: /Expand annotations for CI \/ lint/i });
    fireEvent.click(expandBtn);

    expect(screen.getByText("Lint failure without title")).toBeTruthy();
    expect(container.querySelector("[data-annotation-title]")).toBeNull();
  });

  it("renders run output.title next to the check name when present", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });

    const session = makeTestSession();

    const annotationsPayload: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [],
      runs: [
        {
          checkKey: "CI / lint",
          checkName: "CI / lint",
          workflowName: null,
          checkUrl: null,
          conclusion: "FAILURE",
          title: "3 lint errors",
          summary: null,
          text: null,
          annotationCount: 0,
        },
      ],
      truncated: [],
      loading: false,
    };

    client.setQueryData(
      checkAnnotationsKey(fixtureRef, session.snapshotId ?? "unbound", "head"),
      annotationsPayload,
    );

    const { container } = renderWithData(
      <ChecksIndicator
        rollup={defaultRollup}
        session={session}
        annotationsData={annotationsPayload}
      />,
      {
        client,
        session,
      },
    );

    const chip = container.querySelector<HTMLElement>("[data-checks-chip]");
    fireEvent.mouseEnter(chip!);

    expect(screen.getByText("3 lint errors")).toBeTruthy();
  });

  it("renders collapsible Details disclosure with markdown rendering when summary is present", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });

    const session = makeTestSession();

    const annotationsPayload: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [],
      runs: [
        {
          checkKey: "CI / lint",
          checkName: "CI / lint",
          workflowName: null,
          checkUrl: null,
          conclusion: "FAILURE",
          title: "Run output",
          summary: "### Test Summary\n\n**3 tests failed**",
          text: null,
          annotationCount: 0,
        },
      ],
      truncated: [],
      loading: false,
    };

    client.setQueryData(
      checkAnnotationsKey(fixtureRef, session.snapshotId ?? "unbound", "head"),
      annotationsPayload,
    );

    const { container } = renderWithData(
      <ChecksIndicator
        rollup={defaultRollup}
        session={session}
        annotationsData={annotationsPayload}
      />,
      {
        client,
        session,
      },
    );

    const chip = container.querySelector<HTMLElement>("[data-checks-chip]");
    fireEvent.mouseEnter(chip!);

    // Details summary exists and is collapsed
    const detailsSummary = screen.getByText("Details");
    expect(detailsSummary).toBeTruthy();

    const detailsEl = container.querySelector("details");
    expect(detailsEl).toBeTruthy();
    expect(detailsEl?.hasAttribute("open")).toBe(false);

    // Markdown rendered content inside Details
    expect(screen.getByText("Test Summary")).toBeTruthy();
    expect(screen.getByText("3 tests failed")).toBeTruthy();
    // Verified rendered as strong tag
    expect(detailsEl?.querySelector("strong")?.textContent).toBe("3 tests failed");
  });

  it("builds a CI summary's mentions on the Enterprise origin, and renders them as text with none", () => {
    for (const [origin, href] of [
      ["https://ghe.example:8443", "https://ghe.example:8443/octocat"],
      [undefined, null],
    ] as const) {
      const client = clientOnOrigin(origin);
      const session = makeTestSession();
      const annotationsPayload: CheckAnnotationsPayload = {
        scope: "head",
        view: HEAD,
        head: HEAD,
        items: [],
        runs: [
          {
            checkKey: "CI / lint",
            checkName: "CI / lint",
            workflowName: null,
            checkUrl: null,
            conclusion: "FAILURE",
            title: "Run output",
            summary: "Ping @octocat",
            text: null,
            annotationCount: 0,
          },
        ],
        truncated: [],
        loading: false,
      };
      client.setQueryData(
        checkAnnotationsKey(fixtureRef, session.snapshotId ?? "unbound", "head"),
        annotationsPayload,
      );
      const { container, unmount } = renderWithData(
        <ChecksIndicator
          rollup={defaultRollup}
          session={session}
          annotationsData={annotationsPayload}
        />,
        { client, session },
      );
      fireEvent.mouseEnter(container.querySelector<HTMLElement>("[data-checks-chip]")!);
      const details = container.querySelector("details");
      expect(details?.textContent).toContain("Ping @octocat");
      expect(details?.querySelector("a")?.getAttribute("href") ?? null).toBe(href);
      unmount();
    }
  });

  it("resolves a CI summary's mention of a confirmed App to the URL GitHub supplied", () => {
    const client = clientOnOrigin("https://ghe.example:8443");
    const base = makeTestSession();
    const session = {
      ...base,
      pr: {
        ...base.pr,
        author: "ci-bot",
        authorIsBot: true,
        authorUrl: "https://ghe.example:8443/apps/acme-ci",
      },
    };
    const annotationsPayload: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [],
      runs: [
        {
          checkKey: "CI / lint",
          checkName: "CI / lint",
          workflowName: null,
          checkUrl: null,
          conclusion: "FAILURE",
          title: "Run output",
          summary: "Ping @ci-bot",
          text: null,
          annotationCount: 0,
        },
      ],
      truncated: [],
      loading: false,
    };
    client.setQueryData(
      checkAnnotationsKey(fixtureRef, session.snapshotId ?? "unbound", "head"),
      annotationsPayload,
    );
    const { container } = renderWithData(
      <ChecksIndicator
        rollup={defaultRollup}
        session={session}
        annotationsData={annotationsPayload}
      />,
      { client, session },
    );
    fireEvent.mouseEnter(container.querySelector<HTMLElement>("[data-checks-chip]")!);
    expect(container.querySelector("details a")?.getAttribute("href")).toBe(
      "https://ghe.example:8443/apps/acme-ci",
    );
  });

  it("renders no Details disclosure when summary and text are null", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });

    const session = makeTestSession();

    const annotationsPayload: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [],
      runs: [
        {
          checkKey: "CI / lint",
          checkName: "CI / lint",
          workflowName: null,
          checkUrl: null,
          conclusion: "SUCCESS",
          title: "Clean run",
          summary: null,
          text: null,
          annotationCount: 0,
        },
      ],
      truncated: [],
      loading: false,
    };

    client.setQueryData(
      checkAnnotationsKey(fixtureRef, session.snapshotId ?? "unbound", "head"),
      annotationsPayload,
    );

    const { container } = renderWithData(
      <ChecksIndicator
        rollup={defaultRollup}
        session={session}
        annotationsData={annotationsPayload}
      />,
      {
        client,
        session,
      },
    );

    const chip = container.querySelector<HTMLElement>("[data-checks-chip]");
    fireEvent.mouseEnter(chip!);

    expect(screen.getByText("Clean run")).toBeTruthy();
    expect(screen.queryByText("Details")).toBeNull();
    expect(container.querySelector("details")).toBeNull();
  });

  it("a chip given no annotations (a commit's rollup in the rail) lists none, even with the head's cached", () => {
    // The head's annotations are sitting in the query cache, as they are in the
    // app. A chip for a DIFFERENT rollup must not pick them up: they would be
    // listed under same-named checks that never produced them.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const session = makeTestSession();
    const headAnnotations: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [
        {
          annotation: makeAnnotation({ id: "head-only", level: "FAILURE" }),
          sourceRev: HEAD,
          provenance: null,
        },
      ],
      runs: [],
      truncated: [],
      loading: false,
    };
    client.setQueryData(
      checkAnnotationsKey(fixtureRef, session.snapshotId ?? "unbound", "head"),
      headAnnotations,
    );

    const { container } = renderWithData(<ChecksIndicator rollup={defaultRollup} />, {
      client,
      session,
    });
    fireEvent.mouseEnter(container.querySelector<HTMLElement>("[data-checks-chip]")!);

    expect(screen.queryByText(/1 error/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Expand annotations/i })).toBeNull();
  });

  it("popover matches rows by checkKey (two checks both named 'test' with different keys get separate counts)", () => {
    const session = makeTestSession();
    const rollup: ChecksRollupPayload = {
      overall: "failure",
      checks: [
        makeCheckStatus({
          name: "test",
          checkKey: "ci\0test",
          workflowName: "ci",
          conclusion: "SUCCESS",
        }),
        makeCheckStatus({
          name: "test",
          checkKey: "nightly\0test",
          workflowName: "nightly",
          conclusion: "FAILURE",
        }),
      ],
    };
    const annotationsData: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [
        {
          annotation: makeAnnotation({
            id: "n1",
            checkKey: "nightly\0test",
            checkName: "test",
            workflowName: "nightly",
            level: "FAILURE",
          }),
          sourceRev: HEAD,
          provenance: null,
        },
      ],
      runs: [],
      truncated: [],
      loading: false,
    };
    const { container } = renderWithData(
      <ChecksIndicator rollup={rollup} session={session} annotationsData={annotationsData} />,
      { session },
    );
    fireEvent.mouseEnter(container.querySelector<HTMLElement>("[data-checks-chip]")!);

    // Labelled apart, as GitHub does, because the bare names collide.
    expect(screen.getByText("ci / test")).toBeTruthy();
    expect(screen.getByText("nightly / test")).toBeTruthy();
    // The failure is counted once, on nightly's row matched by checkKey — ci's clean pass has none.
    expect(screen.getAllByText(/1 error/)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Expand annotations for ci / test" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Expand annotations for nightly / test" }),
    ).toBeTruthy();
  });

  it("after a push, the chip never puts the old head's annotations on the new head's rows", () => {
    const session = makeTestSession();
    const annotationsData: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [
        { annotation: makeAnnotation({ id: "old-head" }), sourceRev: HEAD, provenance: null },
      ],
      runs: [],
      truncated: [],
      loading: false,
    };
    const render = (rollupCommit: string) =>
      renderWithData(
        <ChecksIndicator
          rollup={defaultRollup}
          session={session}
          annotationsData={annotationsData}
          rollupCommit={rollupCommit}
        />,
        { session },
      );

    // The poller already reports the pushed head B; the annotations are HEAD's.
    const pushed = render("b000000000000000000000000000000000000000");
    fireEvent.mouseEnter(pushed.container.querySelector<HTMLElement>("[data-checks-chip]")!);
    expect(screen.queryByText(/1 error/)).toBeNull();
    pushed.unmount();

    // Rows and annotations describing the same commit do pair up.
    const same = render(HEAD);
    fireEvent.mouseEnter(same.container.querySelector<HTMLElement>("[data-checks-chip]")!);
    expect(screen.getByText(/1 error/)).toBeTruthy();
  });

  it("shows 'Loading more checks…' while loading is true and hides it when loading is false", () => {
    const session = makeTestSession();
    const loadingAnnotations: CheckAnnotationsPayload = {
      scope: "head",
      view: HEAD,
      head: HEAD,
      items: [],
      runs: [],
      truncated: [],
      loading: true,
    };

    const { container, rerender } = renderWithData(
      <ChecksIndicator
        rollup={defaultRollup}
        session={session}
        annotationsData={loadingAnnotations}
      />,
      { session },
    );

    fireEvent.mouseEnter(container.querySelector<HTMLElement>("[data-checks-chip]")!);
    expect(screen.getByRole("status").textContent).toBe("Loading more checks…");

    rerender(
      <ChecksIndicator
        rollup={defaultRollup}
        session={session}
        annotationsData={{ ...loadingAnnotations, loading: false }}
      />,
    );
    expect(screen.queryByText("Loading more checks…")).toBeNull();
  });
});
