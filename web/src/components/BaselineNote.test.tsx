import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import type { CloneHistoryState, ScopeBaselineReason } from "@purr/api-types";
import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";
import { cloneKey } from "../queries.ts";
import {
  emptyChurn,
  makeCommit,
  makeRangeView,
  makeSession,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import type { SessionWithRanges } from "../lib/scope.ts";
import { CommitRail } from "./CommitRail.tsx";
import { ScopeContextBanner } from "./DiffPane.tsx";
import { shallowNoteOf } from "./BaselineNote.tsx";

const RANGE_FROM = "a".repeat(40);
const RANGE_TO = "b".repeat(40);
const RANGE = `${RANGE_FROM}..${RANGE_TO}`;

const renderBanner = ({
  scope,
  reason,
  clone,
}: {
  scope: string;
  reason: ScopeBaselineReason;
  clone: { managed: boolean; state: CloneHistoryState };
}) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  const session: SessionWithRanges = {
    ...makeSession({
      clone: { managed: clone.managed, history: "shallow" },
    }),
    ranges: {
      [scope]: makeRangeView({
        from: RANGE_FROM,
        to: RANGE_TO,
        left: "left-sha",
        baseline: "approximate",
        resolution: "fixture-approximate",
        baselineReason: reason,
        files: [],
        churn: emptyChurn,
      }),
    },
  };
  client.setQueryData(cloneKey(GLOBAL_READ_SCOPE, "octo/purr"), {
    repo: "octo/purr",
    state: clone.state,
    progress: null,
    error: null,
    failure: null,
    bytes: 1024,
    remoteBytes: null,
    finishing: false,
    updatedAt: null,
  });
  resetUi({ scope, path: null, booted: true });
  return renderWithData(<ScopeContextBanner scope={scope} />, { session, client });
};

const renderRail = ({
  mergeReason,
  clone,
}: {
  mergeReason: ScopeBaselineReason;
  clone: { managed: boolean; state: CloneHistoryState };
}) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  const session = makeSession({
    clone: { managed: clone.managed, history: "shallow" },
    commits: [
      makeCommit({
        oid: "m1",
        subject: "Merge branch 'main'",
        baseline: "approximate",
        resolution: "fixture-approximate",
        baselineReason: mergeReason,
      }),
    ],
  });
  client.setQueryData(cloneKey(GLOBAL_READ_SCOPE, "octo/purr"), {
    repo: "octo/purr",
    state: clone.state,
    progress: null,
    error: null,
    failure: null,
    bytes: 1024,
    remoteBytes: null,
    finishing: false,
    updatedAt: null,
  });
  resetUi({ scope: "head", path: null, booted: true });
  return renderWithData(<CommitRail />, { session, client });
};

describe("shallowNoteOf", () => {
  it("says the view may still update, with a spinner, while history downloads", () => {
    expect(shallowNoteOf("shallow", "deepening", true, "main")).toEqual({
      note: "Downloading history. This view may update",
      tooltip:
        "purr needs the full history to hide changes merged in from main. This view updates in place when the download finishes.",
      spinning: true,
    });
  });

  it("points a purr-managed clone at the history chip", () => {
    expect(shallowNoteOf("shallow", "shallow", true, "main")).toEqual({
      note: "may include changes from the base",
      tooltip:
        "purr needs the full history to hide changes merged in from main. Download it from the history chip in the header.",
      spinning: false,
    });
  });

  it("explains the user's own shallow clone without offering a download", () => {
    expect(shallowNoteOf("shallow", "shallow", false, "main")).toEqual({
      note: "may include changes from the base",
      tooltip: "This clone doesn't have the full history, so changes merged in from main may show.",
      spinning: false,
    });
  });

  it("treats a finished download as still updating until the view moves", () => {
    expect(shallowNoteOf("shallow", "full", true, "main")?.spinning).toBe(true);
  });

  it("is null for every other reason", () => {
    for (const reason of [
      "conflict",
      "history",
      "git",
      "git-version",
      "fetch",
      "offline",
      undefined,
    ] as const) {
      expect(shallowNoteOf(reason, "deepening", true, "main")).toBeNull();
    }
  });
});

describe("BaselineNote rendering", () => {
  it("the range banner shows the spinner and the downloading note while deepening", () => {
    renderBanner({ scope: RANGE, reason: "shallow", clone: { managed: true, state: "deepening" } });
    expect(screen.getByText("Downloading history. This view may update")).toBeTruthy();
    expect(document.querySelector("[data-scope-context-banner] [data-spinner]")).not.toBeNull();
  });

  it("the merge commit's rail note uses the same copy", () => {
    renderRail({ mergeReason: "shallow", clone: { managed: false, state: "shallow" } });
    expect(screen.getByText("may include changes from the base")).toBeTruthy();
    expect(document.querySelector(".commit-approximate-note [data-spinner]")).toBeNull();
  });
});
