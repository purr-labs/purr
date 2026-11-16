import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import type { DiffResponse, SessionPayload } from "@purr/api-types";

import { diffKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { setSvgMode, toggleSvgMode, useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

const SVG_PATH = "assets/logo.svg";

const SVG_DIFF: DiffResponse = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: SVG_PATH,
      oldBlob: null,
      newBlob: null,
      path: SVG_PATH,
      displayPath: SVG_PATH,
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -1,3 +1,3 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: '<svg viewBox="0 0 100 100">' },
            {
              type: "del",
              oldNumber: 2,
              newNumber: null,
              text: '  <circle cx="50" cy="50" r="40" fill="red" />',
            },
            {
              type: "add",
              oldNumber: null,
              newNumber: 2,
              text: '  <circle cx="50" cy="50" r="40" fill="blue" />',
            },
            { type: "context", oldNumber: 3, newNumber: 3, text: "</svg>" },
          ],
        },
      ],
    },
  ],
};

const makeSvgSession = (): SessionPayload =>
  makeSession({
    base: "base-sha",
    head: "head-sha",
    headFiles: [makeFile(SVG_PATH, { additions: 1, deletions: 1 })],
  });

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const renderPane = (session: SessionPayload = makeSvgSession()): ReturnType<typeof render> => {
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", SVG_PATH, 3, false), SVG_DIFF);

  return render(<DiffPane />, { wrapper });
};

describe("DiffPane SVG rendering and raw/rendered toggle", () => {
  beforeEach(() => {
    queryClient.clear();
    resetUi({
      booted: true,
      pr: fixtureRef,
      path: SVG_PATH,
      scope: "head",
      view: "unified",
      context: 3,
    });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  it("renders SVG file in ImageDiffView by default with Rendered active", () => {
    renderPane();

    // Rendered mode shows the image comparison toolbar and before/after images
    expect(screen.getByRole("group", { name: "SVG diff view" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Rendered" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(screen.getByRole("radio", { name: "Raw" }).getAttribute("aria-checked")).toBe("false");

    // The image comparison mode segmented control is visible
    expect(screen.getByRole("group", { name: "Image comparison mode" })).toBeTruthy();

    // The Before and After <img> elements are present
    expect(screen.getByAltText(`Before: ${SVG_PATH}`)).toBeTruthy();
    expect(screen.getByAltText(`After: ${SVG_PATH}`)).toBeTruthy();

    // Raw diff table is not rendered
    expect(document.querySelector(".diff-table-wrap")).toBeNull();
  });

  it("toggling to Raw switches to the diff table with XML code", () => {
    renderPane();

    // Click Raw
    fireEvent.click(screen.getByRole("radio", { name: "Raw" }));

    // Now in raw mode: the diff table should be rendered
    expect(document.querySelector(".diff-table-wrap")).not.toBeNull();
    expect(document.querySelector("[data-rendered-raw-toolbar]")).not.toBeNull();

    // The Raw button is checked
    const rawButtons = screen.getAllByRole("radio", { name: "Raw" });
    expect(rawButtons.some((b) => b.getAttribute("aria-checked") === "true")).toBe(true);

    // Code lines from the SVG hunks are visible in the table
    const tableText = document.querySelector(".diff-table")?.textContent;
    expect(tableText).toContain('<circle cx="50" cy="50" r="40" fill="red" />');
    expect(tableText).toContain('<circle cx="50" cy="50" r="40" fill="blue" />');

    // Image comparison mode is no longer present
    expect(screen.queryByRole("group", { name: "Image comparison mode" })).toBeNull();
  });

  it("toggling back to Rendered restores the ImageDiffView", () => {
    renderPane();

    // Toggle to Raw
    fireEvent.click(screen.getByRole("radio", { name: "Raw" }));
    expect(document.querySelector(".diff-table-wrap")).not.toBeNull();

    // Toggle back to Rendered
    fireEvent.click(screen.getByRole("radio", { name: "Rendered" }));

    // Back to ImageDiffView
    expect(document.querySelector(".diff-table-wrap")).toBeNull();
    expect(screen.getByRole("group", { name: "Image comparison mode" })).toBeTruthy();
    expect(screen.getByAltText(`Before: ${SVG_PATH}`)).toBeTruthy();
  });

  it("honors pre-seeded global raw mode in store and carries Raw mode to the next SVG file", () => {
    const OTHER_SVG = "assets/icon.svg";
    const otherSvgDiff: DiffResponse = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          ...SVG_DIFF.files[0]!,
          oldPath: OTHER_SVG,
          path: OTHER_SVG,
          displayPath: OTHER_SVG,
        },
      ],
    };
    const multiSvgSession = makeSession({
      base: "base-sha",
      head: "head-sha",
      headFiles: [
        makeFile(SVG_PATH, { additions: 1, deletions: 1 }),
        makeFile(OTHER_SVG, { additions: 1, deletions: 1 }),
      ],
    });
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", OTHER_SVG, 3, false),
      otherSvgDiff,
    );

    resetUi({
      booted: true,
      pr: fixtureRef,
      path: SVG_PATH,
      scope: "head",
      view: "unified",
      context: 3,
      svgDiffMode: "raw",
    });

    const { rerender } = renderPane(multiSvgSession);

    // Directly in raw mode
    expect(document.querySelector(".diff-table-wrap")).not.toBeNull();
    expect(document.querySelector("[data-rendered-raw-toolbar]")).not.toBeNull();

    // Switching to another SVG file preserves Raw mode
    useUi.setState({
      path: OTHER_SVG,
      panels: { active: "main", panels: [{ id: "main", path: OTHER_SVG, dir: null }] },
    });
    rerender(<DiffPane />);
    expect(document.querySelector(".diff-table-wrap")).not.toBeNull();
    expect(document.querySelector("[data-rendered-raw-toolbar]")).not.toBeNull();
  });

  it("store actions setSvgMode and toggleSvgMode update global svgDiffMode without affecting markdownDiffMode", () => {
    expect(useUi.getState().svgDiffMode).toBe("rendered");
    expect(useUi.getState().markdownDiffMode).toBe("rendered");

    setSvgMode("raw");
    expect(useUi.getState().svgDiffMode).toBe("raw");
    expect(useUi.getState().markdownDiffMode).toBe("rendered");

    toggleSvgMode();
    expect(useUi.getState().svgDiffMode).toBe("rendered");

    toggleSvgMode();
    expect(useUi.getState().svgDiffMode).toBe("raw");

    setSvgMode("rendered");
    expect(useUi.getState().svgDiffMode).toBe("rendered");
  });

  it("handles renamed SVG without changes: rendered mode shows ImageDiffView, raw mode shows renamed message", () => {
    const RENAMED_PATH = "assets/renamed.svg";
    const renamedDiff: DiffResponse = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: "assets/old.svg",
          oldBlob: null,
          newBlob: null,
          path: RENAMED_PATH,
          displayPath: RENAMED_PATH,
          status: "renamed",
          binary: false,
          additions: 0,
          deletions: 0,
          hunks: [],
        },
      ],
    };

    const renamedSession = makeSession({
      base: "base-sha",
      head: "head-sha",
      headFiles: [
        makeFile(RENAMED_PATH, {
          status: "renamed",
          oldPath: "assets/old.svg",
          additions: 0,
          deletions: 0,
        }),
      ],
    });

    queryClient.setQueryData(sessionKey(fixtureRef), renamedSession);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", RENAMED_PATH, 3, false),
      renamedDiff,
    );

    resetUi({
      booted: true,
      pr: fixtureRef,
      path: RENAMED_PATH,
      scope: "head",
      view: "unified",
      context: 3,
    });

    const { rerender } = render(<DiffPane />, { wrapper });

    // By default, rendered mode shows ImageDiffView
    expect(screen.getByRole("group", { name: "Image comparison mode" })).toBeTruthy();
    expect(screen.getByAltText("Before: assets/old.svg")).toBeTruthy();
    expect(screen.getByAltText(`After: ${RENAMED_PATH}`)).toBeTruthy();

    // Switch to raw mode
    setSvgMode("raw");
    rerender(<DiffPane />);

    // Raw mode shows "File renamed without changes" and the rendered-raw-toolbar
    expect(screen.getByText("File renamed without changes")).toBeTruthy();
    expect(document.querySelector("[data-rendered-raw-toolbar]")).not.toBeNull();
  });
});
