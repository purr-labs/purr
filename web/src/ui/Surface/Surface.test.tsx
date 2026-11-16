import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { isInsideSurface, hasOtherOpenSurface } from "../surface.ts";
import { Surface } from "./Surface.tsx";

describe("Surface primitive", () => {
  it("renders with data-surface and data-tone attributes and composes optional className", () => {
    render(
      <Surface kind="popover" tone="pop" className="custom-surface" data-testid="surface-el">
        <span>Content</span>
      </Surface>,
    );

    const el = screen.getByTestId("surface-el");
    expect(el.getAttribute("data-surface")).toBe("popover");
    expect(el.getAttribute("data-tone")).toBe("pop");
    expect(el.className).toContain("custom-surface");
    expect(el.className.split(/\s+/).length).toBeGreaterThan(1);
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
    expect(el.getAttribute("data-tone")).toBe("card");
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
