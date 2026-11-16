import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Toggle } from "./Toggle.tsx";

describe("Toggle primitive", () => {
  it("renders with aria-pressed, data-tone, and data-variant attributes", () => {
    render(<Toggle pressed={false}>Feature</Toggle>);
    const btn = screen.getByRole("button", { name: "Feature" });
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(btn.getAttribute("data-tone")).toBe("solid");
    expect(btn.getAttribute("data-variant")).toBe("default");
    expect(btn.className.length).toBeGreaterThan(0);
  });

  it("calls onPressedChange on click", () => {
    const handlePressedChange = vi.fn();
    render(
      <Toggle pressed={false} onPressedChange={handlePressedChange}>
        Feature
      </Toggle>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Feature" }));
    expect(handlePressedChange).toHaveBeenCalledWith(true);
  });

  it("applies tone='tint' and variant styles", () => {
    const { rerender } = render(
      <Toggle pressed tone="tint">
        Tinted
      </Toggle>,
    );

    let btn = screen.getByRole("button", { name: "Tinted" });
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(btn.getAttribute("data-tone")).toBe("tint");
    const tintClass = btn.className;

    rerender(
      <Toggle pressed={false} variant="ghost">
        Ghost
      </Toggle>,
    );
    btn = screen.getByRole("button", { name: "Ghost" });
    expect(btn.getAttribute("data-variant")).toBe("ghost");
    expect(btn.className).not.toBe(tintClass);
  });
});
