import { beforeEach, describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";

import { renderWithData, resetUi } from "../test/fixtures.tsx";
import { Header } from "./Header.tsx";

describe("Header", () => {
  beforeEach(() => resetUi());

  it("renders the PR meta, churn, and reviewed progress", () => {
    renderWithData(<Header />);
    expect(screen.getByText("#7")).toBeTruthy();
    expect(screen.getByText("Add widgets")).toBeTruthy();
    expect(screen.getByText("widgets → main")).toBeTruthy();
    expect(screen.getByText("+12")).toBeTruthy();
    expect(screen.getByText("−4")).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();
    expect(screen.getByRole("link", { name: "open on GitHub" })).toBeTruthy();
  });

  it("hides the draft-count pill when there are no drafts", () => {
    renderWithData(<Header />);
    const submit = screen.getByRole("button", { name: /Submit review/ });
    expect(submit.querySelector(".pill")).toBeNull();
  });

  it("has no manual Sync button — implicit sync replaced it", () => {
    renderWithData(<Header />);
    expect(screen.queryByRole("button", { name: /sync/i })).toBeNull();
  });
});
