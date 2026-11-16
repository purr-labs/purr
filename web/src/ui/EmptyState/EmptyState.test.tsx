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
});
