import { beforeEach, describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";

import { makeComment, makeReview, makeThread, renderWithData, resetUi } from "../test/fixtures.tsx";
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

  it("hides the pending-count pill when nothing is pending", () => {
    renderWithData(<Header />);
    const submit = screen.getByRole("button", { name: /Review/ });
    expect(submit.querySelector(".pill")).toBeNull();
  });

  it("shows the pending-count pill for unsubmitted review comments", () => {
    renderWithData(<Header />, {
      review: makeReview({
        pending: { id: "PRR_1", body: "" },
        threads: [
          makeThread({
            comments: [makeComment({ pending: true }), makeComment({ id: "PRRC_2" })],
          }),
        ],
      }),
    });
    const submit = screen.getByRole("button", { name: /Review/ });
    expect(submit.querySelector(".pill")?.textContent).toBe("1");
  });

  it("has no manual Sync button — implicit sync replaced it", () => {
    renderWithData(<Header />);
    expect(screen.queryByRole("button", { name: /sync/i })).toBeNull();
  });
});
