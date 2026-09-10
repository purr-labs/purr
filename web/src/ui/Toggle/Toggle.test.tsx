import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Toggle } from "./Toggle.tsx";

describe("Toggle primitive", () => {
  it("renders with aria-pressed attribute", () => {
    render(<Toggle pressed={false}>Feature</Toggle>);
    const btn = screen.getByRole("button", { name: "Feature" });
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(btn.classList.contains("btn-toggle")).toBe(true);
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

  it("applies tone='tint' class", () => {
    render(
      <Toggle pressed tone="tint">
        Tinted
      </Toggle>,
    );

    const btn = screen.getByRole("button", { name: "Tinted" });
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(btn.classList.contains("tone-tint")).toBe(true);
  });
});
