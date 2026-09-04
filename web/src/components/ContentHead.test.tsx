import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fireEvent, screen } from "@testing-library/react";

import {
  emptyChurn,
  fixtureRef,
  makeFile,
  makeSession,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import type { SessionWithRanges } from "../lib/scope.ts";
import { sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { ContentHead } from "./ContentHead.tsx";

describe("ContentHead whitespace toggle", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ scope: "head", path: "src/widget.ts" });
  });

  it("is off by default and flips on click, persisting the choice", () => {
    renderWithData(<ContentHead />);
    const button = screen.getByRole("button", { name: "Whitespace" });
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(button);
    expect(useUi.getState().hideWhitespace).toBe(true);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("purr.whitespace")).toBe("1");

    fireEvent.click(button);
    expect(useUi.getState().hideWhitespace).toBe(false);
    expect(localStorage.getItem("purr.whitespace")).toBe("0");
  });
});

describe("ContentHead wrap toggle", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ scope: "head", path: "src/widget.ts" });
  });

  it("is on by default and flips off on click, persisting the choice", () => {
    renderWithData(<ContentHead />);
    const button = screen.getByRole("button", { name: "Wrap" });
    expect(button.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(button);
    expect(useUi.getState().wrap).toBe(false);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem("purr.wrap")).toBe("0");

    fireEvent.click(button);
    expect(useUi.getState().wrap).toBe(true);
    expect(localStorage.getItem("purr.wrap")).toBe("1");
  });
});

describe("ContentHead folder-view toggle", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    // `openFolderView`/`closeFolderView` read the session off the actions
    // module's own query-client singleton.
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => queryClient.clear());

  it("enters folder view rooted at the active file's directory", () => {
    renderWithData(<ContentHead />);
    fireEvent.click(screen.getByText("Folder view"));
    expect(useUi.getState().dir).toBe("src");
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("labels the folder view and drops back to the single file", () => {
    resetUi({ scope: "head", dir: "src", path: "src/widget.ts" });
    renderWithData(<ContentHead />);
    expect(screen.getByText("src")).toBeTruthy();
    // The button's label is the constant feature name ("Folder view") in
    // both states — only aria-pressed reflects whether it's currently on.
    const button = screen.getByText("Folder view");
    expect(button.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button);
    expect(useUi.getState().dir).toBeNull();
    expect(useUi.getState().path).toBe("src/widget.ts");
  });

  it("names the root document 'All files'", () => {
    resetUi({ scope: "head", dir: "", path: "src/widget.ts" });
    renderWithData(<ContentHead />);
    expect(screen.getByText("All files")).toBeTruthy();
  });
});

describe("ContentHead file-comment affordance", () => {
  beforeEach(() => resetUi({ scope: "head", path: "src/widget.ts" }));

  it("opens the whole-file composer for the active file", () => {
    renderWithData(<ContentHead />);
    expect(useUi.getState().fileComposerPath).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add file comment" }));
    expect(useUi.getState().fileComposerPath).toBe("src/widget.ts");
  });

  it("is hidden in folder view — no single active file to anchor it to", () => {
    resetUi({ scope: "head", dir: "src", path: "src/widget.ts" });
    renderWithData(<ContentHead />);
    expect(screen.queryByRole("button", { name: "Add file comment" })).toBeNull();
  });
});

const rangeCommit = (oid: string) => ({
  oid,
  short: oid,
  author: "octocat",
  date: "2026-08-30",
  subject: `commit ${oid}`,
  body: "",
  files: [],
  reviewedCount: 0,
  churn: emptyChurn,
});

describe("ContentHead commit-range scope", () => {
  const RANGE = "aaaa11..cccc33";
  const rangeSession = (): SessionWithRanges => ({
    ...makeSession({
      commits: [rangeCommit("aaaa11"), rangeCommit("bbbb22"), rangeCommit("cccc33")],
    }),
    ranges: {
      [RANGE]: {
        from: "aaaa11",
        to: "cccc33",
        files: [makeFile("src/widget.ts")],
        churn: {
          handwritten: { additions: 5, deletions: 2 },
          generated: { additions: 3, deletions: 1, totalFiles: 1, files: [] },
          suffixes: [],
        },
      },
    },
  });

  beforeEach(() => resetUi({ scope: RANGE, path: "src/widget.ts" }));

  it("labels the scope as N commits: short..short with the range's combined churn", () => {
    renderWithData(<ContentHead />, { session: rangeSession() });
    expect(screen.getByText("3 commits: aaaa11..cccc33")).toBeTruthy();
    // The combined churn widget: hand-written + generated totals.
    expect(screen.getByText("+8")).toBeTruthy();
    expect(screen.getByText("−3")).toBeTruthy();
  });
});
