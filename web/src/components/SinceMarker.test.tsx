import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";

import { fixtureRef, makeSession, renderWithData, resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { SinceMarker } from "./SinceMarker.tsx";
import { iconText } from "../test/iconText.ts";

describe("SinceMarker", () => {
  beforeEach(() => resetUi({ scope: "head" }));

  it("counts the reviewed lines that changed since review", () => {
    renderWithData(<SinceMarker path="src/widget.ts" outstanding={1} />);
    const marker = screen.getByRole("button", {
      name: "1 reviewed line changed since your review",
    });
    expect(iconText(marker)).toBe("[rotate-ccw]1");
  });

  it("formats tooltip for rename-only file", () => {
    const base = makeSession();
    const session = makeSession({
      summary: {
        ...base.summary,
        changedSinceReview: [
          {
            path: "src/b.ts",
            headPath: "src/b.ts",
            status: "changed",
            lines: 0,
            groups: [],
            renamedFrom: "src/a.ts",
          },
        ],
      },
    });
    renderWithData(<SinceMarker path="src/b.ts" outstanding={1} />, { session });
    expect(screen.getByRole("button", { name: "Renamed since your review" })).toBeTruthy();
  });

  it("formats tooltip for mode-only file", () => {
    const base = makeSession();
    const session = makeSession({
      summary: {
        ...base.summary,
        changedSinceReview: [
          {
            path: "run.sh",
            headPath: "run.sh",
            status: "changed",
            lines: 0,
            groups: [],
            renamedFrom: null,
            modeFrom: "100644",
            headMode: "100755",
          },
        ],
      },
    });
    renderWithData(<SinceMarker path="run.sh" outstanding={1} />, { session });
    expect(screen.getByRole("button", { name: "Mode changed since your review" })).toBeTruthy();
  });

  it("formats tooltip for mixed file (lines and rename)", () => {
    const base = makeSession();
    const session = makeSession({
      summary: {
        ...base.summary,
        changedSinceReview: [
          {
            path: "src/b.ts",
            headPath: "src/b.ts",
            status: "changed",
            lines: 2,
            groups: [],
            renamedFrom: "src/a.ts",
          },
        ],
      },
    });
    renderWithData(<SinceMarker path="src/b.ts" outstanding={3} />, { session });
    expect(
      screen.getByRole("button", { name: "2 lines and a rename changed since your review" }),
    ).toBeTruthy();
  });

  it("formats tooltip for mixed file (lines and mode change)", () => {
    const base = makeSession();
    const session = makeSession({
      summary: {
        ...base.summary,
        changedSinceReview: [
          {
            path: "run.sh",
            headPath: "run.sh",
            status: "changed",
            lines: 2,
            groups: [],
            renamedFrom: null,
            modeFrom: "100644",
            headMode: "100755",
          },
        ],
      },
    });
    renderWithData(<SinceMarker path="run.sh" outstanding={3} />, { session });
    expect(
      screen.getByRole("button", { name: "2 lines and a mode change changed since your review" }),
    ).toBeTruthy();
  });

  it("shows nothing when nothing is outstanding", () => {
    renderWithData(<SinceMarker path="src/widget.ts" outstanding={0} />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("opens the notice at its file without reaching the row under it", () => {
    const rowClick = vi.fn();
    renderWithData(
      <div onClick={rowClick}>
        <SinceMarker path="src/widget.ts" outstanding={2} />
      </div>,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "2 reviewed lines changed since your review" }),
    );
    expect(useUi.getState().sinceNotice).toEqual({
      prKey: fixtureRef.locator,
      only: ["src/widget.ts"],
    });
    expect(rowClick).not.toHaveBeenCalled();
  });

  it("opens what its place says instead of the notice", () => {
    const onOpen = vi.fn();
    renderWithData(<SinceMarker path="src/widget.ts" outstanding={2} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button"));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(useUi.getState().sinceNotice).toBeNull();
  });

  it("keeps Enter from reaching the row under it", () => {
    const rowKey = vi.fn();
    renderWithData(
      <div onKeyDown={rowKey}>
        <SinceMarker path="src/widget.ts" outstanding={2} />
      </div>,
    );
    fireEvent.keyDown(
      screen.getByRole("button", { name: "2 reviewed lines changed since your review" }),
      { key: "Enter" },
    );
    expect(rowKey).not.toHaveBeenCalled();
  });
});
