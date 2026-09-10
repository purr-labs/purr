import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { isInsideSurface, hasOtherOpenSurface } from "../surface.ts";
import { Surface } from "./Surface.tsx";

describe("Surface primitive", () => {
  it("renders with data-surface attribute and surface classes", () => {
    render(
      <Surface kind="popover" tone="pop" data-testid="surface-el">
        <span>Content</span>
      </Surface>,
    );

    const el = screen.getByTestId("surface-el");
    expect(el.getAttribute("data-surface")).toBe("popover");
    expect(el.classList.contains("surface")).toBe(true);
    expect(el.classList.contains("pop")).toBe(true);
  });

  it("supports tone='card' and custom tag via `as`", () => {
    render(
      <Surface kind="tooltip" tone="card" as="section" data-testid="card-surface">
        Tooltip card
      </Surface>,
    );

    const el = screen.getByTestId("card-surface");
    expect(el.tagName.toLowerCase()).toBe("section");
    expect(el.getAttribute("data-surface")).toBe("tooltip");
    expect(el.classList.contains("card")).toBe(true);
  });

  it("works with surface query helpers", () => {
    const { unmount } = render(
      <Surface kind="popover" data-testid="outer">
        <span data-testid="inner">Inside</span>
      </Surface>,
    );

    const inner = screen.getByTestId("inner");
    expect(isInsideSurface(inner)).toBe(true);
    expect(isInsideSurface(document.body)).toBe(false);
    expect(hasOtherOpenSurface()).toBe(true);

    unmount();
    expect(hasOtherOpenSurface()).toBe(false);
  });
});
