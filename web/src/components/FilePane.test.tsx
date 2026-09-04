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

    it("collapsing a directory hides its files but keeps its own row and badge", () => {
      renderWithData(<FilePane />, { session });
      fireEvent.click(screen.getByTitle("src"));
      expect(screen.queryByText("a.ts")).toBeNull();
      expect(screen.queryByText("b.ts")).toBeNull();
      expect(screen.getByText("src")).toBeTruthy();
      expect(screen.getByText("1/2")).toBeTruthy();
      expect(screen.getByTitle("src").getAttribute("aria-expanded")).toBe("false");
    });

    it("expanding it again shows the files", () => {
      renderWithData(<FilePane />, { session });
      fireEvent.click(screen.getByTitle("src"));
      fireEvent.click(screen.getByTitle("src"));
      expect(screen.getByText("a.ts")).toBeTruthy();
      expect(screen.getByText("b.ts")).toBeTruthy();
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
  });
});
