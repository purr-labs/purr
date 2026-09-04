import { beforeEach, describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";

import { renderWithData, resetUi } from "../test/fixtures.tsx";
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
});
