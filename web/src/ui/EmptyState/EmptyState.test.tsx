import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EmptyState } from "./EmptyState.tsx";

describe("EmptyState primitive", () => {
  it("renders centered container with children and default attributes", () => {
    render(
      <EmptyState data-testid="empty">
        <span>No matching files</span>
      </EmptyState>,
    );
    const el = screen.getByTestId("empty");
    expect(el.tagName.toLowerCase()).toBe("div");
    expect(el.hasAttribute("data-empty-state")).toBe(true);
    expect(el.hasAttribute("data-compact")).toBe(false);
    expect(screen.getByText("No matching files")).toBeTruthy();
    expect(el.className.length).toBeGreaterThan(0);
  });

  it("supports compact mode", () => {
    const { rerender } = render(<EmptyState data-testid="empty">Empty</EmptyState>);
    const defaultClass = screen.getByTestId("empty").className;

    rerender(
      <EmptyState compact data-testid="empty">
        Empty
      </EmptyState>,
    );
    const compactEl = screen.getByTestId("empty");
    expect(compactEl.getAttribute("data-compact")).toBe("true");
    expect(compactEl.className).not.toBe(defaultClass);
  });

  // An empty state can carry a server message with a full oid or a long path (a blob link to a
  // path missing at its commit): it wraps inside a narrow pane instead of overflowing it.
  it("wraps a long unbroken token rather than overflowing", () => {
    render(<EmptyState data-testid="empty">{"a".repeat(80)}</EmptyState>);
    expect(screen.getByTestId("empty").className.split(" ")).toContain("ov-wrap_anywhere");
  });

  // overflow-wrap inherits: a message a caller wraps in its own <span> (e.g. "Couldn't load
  // artifacts — {error}" beside a Retry button) wraps too, so no rule may reset it on children.
  it("does not reset wrapping on its child elements", () => {
    render(
      <EmptyState data-testid="empty">
        <span>{"a".repeat(80)}</span>
      </EmptyState>,
    );
    const classes = screen.getByTestId("empty").className.split(" ");
    expect(classes).toContain("ov-wrap_anywhere");
    expect(classes.some((c) => c.includes("ov-wrap_normal"))).toBe(false);
  });
});
