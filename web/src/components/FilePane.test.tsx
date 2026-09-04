import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";

import { selectFile } from "../actions.ts";
import { fixtureRef, makeFile, makeSession, renderWithData, resetUi } from "../test/fixtures.tsx";
import { sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { FilePane } from "./FilePane.tsx";

describe("FilePane", () => {
  beforeEach(() => resetUi());

  it("groups files under directory labels", () => {
    renderWithData(<FilePane />);
    const labels = [...document.querySelectorAll(".dir-label")].map((node) => node.textContent);
    expect(labels).toEqual(["src", "/"]);
    expect(screen.getByText("widget.ts")).toBeTruthy();
    expect(screen.getByText("README.md")).toBeTruthy();
  });

  it("filters files and hides reviewed ones from store state", () => {
    resetUi({ filter: "widget" });
    renderWithData(<FilePane />);
    expect(screen.getByText("widget.ts")).toBeTruthy();
    expect(screen.queryByText("README.md")).toBeNull();
  });

  it("shows the empty message when nothing matches", () => {
    resetUi({ filter: "nope" });
    renderWithData(<FilePane />);
    expect(screen.getByText("no files match")).toBeTruthy();
  });

  it("fuzzy-matches path shards in flat mode", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/common/Actions.tsx"),
        makeFile("src/common/Reducer.ts"),
        makeFile("README.md"),
      ],
    });
    resetUi({ filter: "s/c/a" });
    renderWithData(<FilePane />, { session });
    expect(screen.getByText("Actions.tsx")).toBeTruthy();
    expect(screen.queryByText("Reducer.ts")).toBeNull();
    expect(screen.queryByText("README.md")).toBeNull();
  });

  it("fuzzy-matches path shards in tree mode and keeps the matching ancestor dir visible", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/common/Actions.tsx"),
        makeFile("src/common/Reducer.ts"),
        makeFile("README.md"),
      ],
    });
    resetUi({ treeView: true, filter: "s/comm/ac" });
    renderWithData(<FilePane />, { session });
    expect(screen.getByText("src/common")).toBeTruthy();
    expect(screen.getByText("Actions.tsx")).toBeTruthy();
    expect(screen.queryByText("Reducer.ts")).toBeNull();
  });

  it("ctrl-clicking a file row opens it in a new split panel instead of selecting it in place", () => {
    resetUi({ path: "README.md" });
    renderWithData(<FilePane />);
    const before = useUi.getState().panels.panels.length;
    fireEvent.click(screen.getByText("widget.ts"), { ctrlKey: true });
    const state = useUi.getState();
    expect(state.panels.panels.length).toBe(before + 1);
    expect(state.path).toBe("src/widget.ts");
  });

  it("middle-clicking a file row opens it in a new split panel", () => {
    resetUi({ path: "README.md" });
    renderWithData(<FilePane />);
    const before = useUi.getState().panels.panels.length;
    fireEvent(
      screen.getByText("widget.ts"),
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );
    const state = useUi.getState();
    expect(state.panels.panels.length).toBe(before + 1);
    expect(state.path).toBe("src/widget.ts");
  });

  it("a ctrl+right-click (auxclick, button 2) does not open a split — that's the OS context-menu gesture, not a split-click", () => {
    resetUi({ path: "README.md" });
    renderWithData(<FilePane />);
    const before = useUi.getState().panels.panels.length;
    fireEvent(
      screen.getByText("widget.ts"),
      new MouseEvent("auxclick", { bubbles: true, button: 2, ctrlKey: true }),
    );
    expect(useUi.getState().panels.panels.length).toBe(before);
    expect(useUi.getState().path).toBe("README.md");
  });

  it("clicking the Tree button switches to tree mode and persists it", () => {
    renderWithData(<FilePane />);
    fireEvent.click(screen.getByTitle("Collapsible directory tree"));
    expect(useUi.getState().treeView).toBe(true);
    expect(localStorage.getItem("purr.filetree")).toBe("1");
    expect(screen.getByTitle("Collapsible directory tree").getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  describe("tree mode", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/a.ts", { reviewed: true }),
        makeFile("src/b.ts"),
        makeFile("README.md"),
      ],
    });

    beforeEach(() => resetUi({ treeView: true }));

    it("renders a directory node with an aggregate reviewed/total badge", () => {
      renderWithData(<FilePane />, { session });
      expect(screen.getByText("src")).toBeTruthy();
      expect(screen.getByText("1/2")).toBeTruthy();
      expect(screen.getByText("a.ts")).toBeTruthy();
      expect(screen.getByText("b.ts")).toBeTruthy();
    });

    // Collapse moved to the CHEVRON alone when the folder view landed: the
    // directory NAME now opens the folder-view document instead of toggling.
    it("the chevron collapses a directory, hiding its files but keeping its row and badge", () => {
      renderWithData(<FilePane />, { session });
      fireEvent.click(screen.getByLabelText("Collapse src"));
      expect(screen.queryByText("a.ts")).toBeNull();
      expect(screen.queryByText("b.ts")).toBeNull();
      expect(screen.getByText("src")).toBeTruthy();
      expect(screen.getByText("1/2")).toBeTruthy();
      expect(screen.getByLabelText("Expand src").getAttribute("aria-expanded")).toBe("false");
    });

    it("the chevron expands it again, showing the files", () => {
      renderWithData(<FilePane />, { session });
      fireEvent.click(screen.getByLabelText("Collapse src"));
      fireEvent.click(screen.getByLabelText("Expand src"));
      expect(screen.getByText("a.ts")).toBeTruthy();
      expect(screen.getByText("b.ts")).toBeTruthy();
    });

    it("clicking the directory NAME opens the folder view rooted there, not a collapse", () => {
      // `openFolderView` picks the section off the actions module's own
      // query-client singleton, so it needs seeding alongside the render's.
      queryClient.setQueryData(sessionKey(fixtureRef), session);
      renderWithData(<FilePane />, { session });
      fireEvent.click(screen.getByTitle("src"));
      expect(useUi.getState().dir).toBe("src");
      // First unreviewed file under the folder becomes the active section.
      expect(useUi.getState().path).toBe("src/b.ts");
      // The subtree did NOT collapse.
      expect(screen.getByText("a.ts")).toBeTruthy();
    });

    it("selecting a file auto-expands its collapsed ancestor directory", () => {
      resetUi({ treeView: true, collapsedDirs: new Set(["src"]) });
      queryClient.setQueryData(sessionKey(fixtureRef), session);
      renderWithData(<FilePane />, { session });
      expect(screen.queryByText("a.ts")).toBeNull();
      act(() => selectFile("src/a.ts"));
      expect(useUi.getState().path).toBe("src/a.ts");
      expect(useUi.getState().collapsedDirs.has("src")).toBe(false);
      expect(screen.getByText("a.ts")).toBeTruthy();
    });

    it("shows a folder's aggregated churn widget with a hand-written/generated breakdown", () => {
      const treeSession = makeSession({
        headFiles: [
          makeFile("src/a.ts", { additions: 3, deletions: 1 }),
          makeFile("src/pnpm-lock.yaml", { additions: 40, deletions: 0, generated: true }),
        ],
      });
      renderWithData(<FilePane />, { session: treeSession });
      const widget = document.querySelector<HTMLElement>(".dir-node .churn-widget");
      expect(widget).toBeTruthy();
      expect(widget?.textContent).toContain("+43");
      fireEvent.mouseEnter(widget!);
      const tooltip = screen.getByRole("tooltip");
      expect(tooltip.textContent).toContain("Hand-written");
      expect(tooltip.textContent).toContain("pnpm-lock.yaml");
    });
  });
});

describe("FilePane view-all affordance", () => {
  beforeEach(() => resetUi());

  it("opens the whole scope as a folder-view document", () => {
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    renderWithData(<FilePane />);
    fireEvent.click(screen.getByTitle("View every file in this scope as one document"));
    expect(useUi.getState().dir).toBe("");
    expect(useUi.getState().path).toBe("src/widget.ts");
  });
});

describe("FilePane churn widget", () => {
  beforeEach(() => resetUi());

  it("shows each file row's own additions/deletions", () => {
    const session = makeSession({
      headFiles: [makeFile("src/widget.ts", { additions: 7, deletions: 2 })],
    });
    renderWithData(<FilePane />, { session });
    const widget = document.querySelector<HTMLElement>(".file .churn-widget");
    expect(widget).toBeTruthy();
    expect(widget?.textContent).toContain("+7");
    expect(widget?.textContent).toContain("−2");
  });

  it("notes in the hover that a generated file is generated", () => {
    const session = makeSession({
      headFiles: [makeFile("pnpm-lock.yaml", { additions: 100, deletions: 3, generated: true })],
    });
    renderWithData(<FilePane />, { session });
    const widget = document.querySelector<HTMLElement>(".file .churn-widget");
    fireEvent.mouseEnter(widget!);
    expect(screen.getByRole("tooltip").textContent).toContain("Generated file");
  });
});
