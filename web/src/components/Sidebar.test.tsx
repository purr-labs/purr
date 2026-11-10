import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, screen } from "@testing-library/react";

import { fixtureRef, makeFile, makeSession, renderWithData, resetUi } from "../test/fixtures.tsx";
import { sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { setSidebarOpen, useUi } from "../store.ts";
import { Sidebar } from "./Sidebar.tsx";
import { App } from "../App.tsx";
import { iconText } from "../test/iconText.ts";

describe("Sidebar structure with two independent scrollers", () => {
  beforeEach(() => resetUi());

  it("renders commits and files scrollers with a fixed tools row and foot", () => {
    const { container } = renderWithData(<Sidebar />);

    const aside = container.querySelector(".sb-sidebar")!;
    expect(aside).toBeTruthy();

    // Upper scroller holds Scopes + Commits, in order, and nothing else
    const rail = aside.querySelector(".commit-rail")!;
    expect(rail).toBeTruthy();
    const groups = rail.querySelectorAll(".sb-group");
    expect(groups.length).toBeGreaterThanOrEqual(2);
    expect(groups[0]!.textContent).toContain("Scopes");
    expect(groups[1]!.textContent).toContain("Commits");
    expect(rail.querySelector(".sb-filetools")).toBeNull();
    expect(rail.querySelector(".file-list")).toBeNull();

    // Lower scroller holds the Files group
    const files = aside.querySelector(".file-list")!;
    expect(files).toBeTruthy();
    expect(files.textContent).toContain("Files");

    // File tools row is a direct fixed child of the aside, between the lists
    const filetools = aside.querySelector(":scope > .sb-filetools")!;
    expect(filetools).toBeTruthy();

    // The foot is outside both scrollers, pinned to the bottom of the sidebar
    const foot = aside.querySelector(".sb-foot")!;
    expect(foot).toBeTruthy();
    expect(foot.querySelector("#file-filter")).toBeTruthy();
  });

  it("renders the split handle when handle props are provided", () => {
    const { container } = renderWithData(
      <Sidebar
        splitHandleProps={{
          role: "separator",
          "aria-orientation": "horizontal",
          "aria-valuenow": 40,
          "aria-valuemin": 15,
          "aria-valuemax": 70,
          tabIndex: 0,
          onPointerDown: () => undefined,
          onDoubleClick: () => undefined,
          onKeyDown: () => undefined,
        }}
      />,
    );
    const handle = container.querySelector(".sidebar-split-handle")!;
    expect(handle).toBeTruthy();
    expect(handle.getAttribute("role")).toBe("separator");
    expect(handle.getAttribute("aria-orientation")).toBe("horizontal");
    const aside = container.querySelector(".sb-sidebar")!;
    const kids = Array.from(aside.children).map((el) => el.className);
    const railIdx = kids.findIndex((cls) => cls.includes("commit-rail"));
    const handleIdx = kids.findIndex((cls) => cls.includes("sidebar-split-handle"));
    const toolsIdx = kids.findIndex((cls) => cls.includes("sb-filetools"));
    expect(railIdx).toBeGreaterThanOrEqual(0);
    expect(handleIdx).toBe(railIdx + 1);
    expect(toolsIdx).toBe(handleIdx + 1);
  });

  it("filter field in the foot updates the filter in store and filters files", () => {
    renderWithData(<Sidebar />);
    const filterInput = screen.getByPlaceholderText("Filter files (s/c/a)");
    expect(filterInput).toBeTruthy();
    expect(filterInput.id).toBe("file-filter");

    fireEvent.change(filterInput, { target: { value: "widget" } });
    expect(useUi.getState().filter).toBe("widget");
    expect(screen.getByText("widget.ts")).toBeTruthy();
    expect(screen.queryByText("README.md")).toBeNull();
  });
});

describe("Sidebar file tools row", () => {
  beforeEach(() => resetUi());

  describe("view (Flat | Tree)", () => {
    it("defaults to Flat active, and clicking Tree toggles treeView mode", () => {
      renderWithData(<Sidebar />);

      const flatBtn = screen.getByRole("button", { name: "Flat" });
      const treeBtn = screen.getByRole("button", { name: "Tree" });

      expect(flatBtn.getAttribute("aria-pressed")).toBe("true");
      expect(treeBtn.getAttribute("aria-pressed")).toBe("false");
      expect(useUi.getState().treeView).toBe(false);

      fireEvent.click(treeBtn);
      expect(useUi.getState().treeView).toBe(true);
      expect(flatBtn.getAttribute("aria-pressed")).toBe("false");
      expect(treeBtn.getAttribute("aria-pressed")).toBe("true");

      fireEvent.click(flatBtn);
      expect(useUi.getState().treeView).toBe(false);
      expect(flatBtn.getAttribute("aria-pressed")).toBe("true");
      expect(treeBtn.getAttribute("aria-pressed")).toBe("false");
    });
  });

  describe("sort + direction (Path | Diff size)", () => {
    it("defaults to Path ascending with an up arrow, Diff size has no arrow", () => {
      renderWithData(<Sidebar />);

      const pathBtn = screen.getByRole("button", { name: "Path, ascending" });
      const sizeBtn = screen.getByRole("button", { name: "Diff size" });

      expect(pathBtn.getAttribute("aria-pressed")).toBe("true");
      expect(iconText(pathBtn)).toContain("[arrow-up]");
      expect(sizeBtn.getAttribute("aria-pressed")).toBe("false");
      expect(iconText(sizeBtn)).not.toContain("[arrow-up]");
      expect(iconText(sizeBtn)).not.toContain("[arrow-down]");
    });

    it("clicking inactive Diff size switches to size in default descending direction with a down arrow", () => {
      renderWithData(<Sidebar />);

      const sizeBtn = screen.getByRole("button", { name: "Diff size" });
      fireEvent.click(sizeBtn);

      expect(useUi.getState().fileSort).toBe("size");
      expect(useUi.getState().fileSortDirection).toBe("desc");

      const activeSizeBtn = screen.getByRole("button", { name: "Diff size, descending" });
      expect(activeSizeBtn.getAttribute("aria-pressed")).toBe("true");
      expect(iconText(activeSizeBtn)).toContain("[arrow-down]");
    });

    it("clicking the active sort option flips its direction", () => {
      renderWithData(<Sidebar />);

      // Path starts active/ascending; clicking it flips to descending
      const pathBtn = screen.getByRole("button", { name: "Path, ascending" });
      fireEvent.click(pathBtn);

      expect(useUi.getState().fileSort).toBe("path");
      expect(useUi.getState().fileSortDirection).toBe("desc");

      const pathDescBtn = screen.getByRole("button", { name: "Path, descending" });
      expect(pathDescBtn.getAttribute("aria-pressed")).toBe("true");
      expect(iconText(pathDescBtn)).toContain("[arrow-down]");

      // Clicking it again flips back to ascending
      fireEvent.click(pathDescBtn);
      expect(useUi.getState().fileSortDirection).toBe("asc");
      expect(iconText(screen.getByRole("button", { name: "Path, ascending" }))).toContain(
        "[arrow-up]",
      );
    });
  });

  describe("hide reviewed toggle", () => {
    it("toggles hideReviewed on click and applies accent-tinted class", () => {
      const session = makeSession({
        headFiles: [
          makeFile("src/widget.ts", { reviewed: true }),
          makeFile("README.md", { reviewed: false }),
        ],
      });
      renderWithData(<Sidebar />, { session });

      const toggleBtn = screen.getByRole("button", { name: "Hide reviewed" });
      expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
      expect(toggleBtn.className).not.toContain("on");
      expect(screen.getByText("widget.ts")).toBeTruthy();
      expect(screen.getByText("README.md")).toBeTruthy();

      fireEvent.click(toggleBtn);
      expect(useUi.getState().hideReviewed).toBe(true);
      expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
      expect(toggleBtn.className).toContain("on");

      // Reviewed file is hidden, unreviewed file remains
      expect(screen.queryByText("widget.ts")).toBeNull();
      expect(screen.getByText("README.md")).toBeTruthy();

      fireEvent.click(toggleBtn);
      expect(useUi.getState().hideReviewed).toBe(false);
      expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
      expect(toggleBtn.className).not.toContain("on");
      expect(screen.getByText("widget.ts")).toBeTruthy();
    });
  });

  describe("view all", () => {
    it("renders View all button and opens folder view for entire scope on click", () => {
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
      renderWithData(<Sidebar />);

      const viewAllBtn = screen.getByRole("button", { name: "View all" });
      expect(viewAllBtn).toBeTruthy();

      fireEvent.click(viewAllBtn);
      expect(useUi.getState().dir).toBe("");
      expect(useUi.getState().path).toBe("src/widget.ts");
    });
  });
});

describe("Sidebar collapse", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true });
  });

  it("renders when sidebarOpen is true and unmounts when sidebarOpen is false", () => {
    setSidebarOpen(true);
    const { container, rerender } = renderWithData(<App />);

    expect(container.querySelector(".sb-sidebar")).toBeTruthy();

    setSidebarOpen(false);
    rerender(<App />);

    expect(container.querySelector(".sb-sidebar")).toBeNull();

    setSidebarOpen(true);
    rerender(<App />);

    expect(container.querySelector(".sb-sidebar")).toBeTruthy();
  });
});

describe("Sidebar selection", () => {
  beforeEach(() => resetUi());

  it("marks the active scope and active file with sb-sel and active classes", () => {
    resetUi({ scope: "head", path: "src/widget.ts" });
    const { container } = renderWithData(<Sidebar />);

    const allChangesRow = container.querySelector(".commit.sb-sel")!;
    expect(allChangesRow).toBeTruthy();
    expect(allChangesRow.textContent).toContain("All changes");

    const fileRow = container.querySelector(".file.sb-sel")!;
    expect(fileRow).toBeTruthy();
    expect(fileRow.textContent).toContain("widget.ts");
    expect(fileRow.querySelector(".churn-widget")).toBeTruthy();
  });

  it("renders file-dir-prefix when groupByDirectory is off", () => {
    resetUi({ scope: "head", path: "src/widget.ts", groupByDirectory: false });
    const { container } = renderWithData(<Sidebar />);

    const fileRow = container.querySelector(".file.sb-sel")!;
    expect(fileRow.querySelector(".file-dir-prefix")?.textContent).toBe("src/");
  });
});

describe("Sidebar purr.railHeight deletion on load", () => {
  it("deletes purr.railHeight storage key when the sidebar loads", () => {
    localStorage.setItem("purr.railHeight", "55");
    expect(localStorage.getItem("purr.railHeight")).toBe("55");

    renderWithData(<Sidebar />);
    expect(localStorage.getItem("purr.railHeight")).toBeNull();
  });
});
