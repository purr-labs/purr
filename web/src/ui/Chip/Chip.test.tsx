import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Chip, Pill } from "./Chip.tsx";

describe("Chip & Pill primitives", () => {
  it("renders Chip with text and classes", () => {
    render(<Chip data-testid="chip">feature</Chip>);
    const chip = screen.getByTestId("chip");
    expect(chip.classList.contains("chip")).toBe(true);
    expect(chip.textContent).toBe("feature");
  });

  it("applies mono and tint modifiers", () => {
    const { rerender } = render(
      <Chip mono data-testid="chip">
        sha123
      </Chip>,
    );
    let chip = screen.getByTestId("chip");
    expect(chip.classList.contains("mono")).toBe(true);

    rerender(
      <Chip tone="tint" data-testid="chip">
        tinted
      </Chip>,
    );
    chip = screen.getByTestId("chip");
    expect(chip.classList.contains("tint")).toBe(true);
  });

  it("handles remove button click when onRemove is supplied", () => {
    const handleRemove = vi.fn();
    render(<Chip onRemove={handleRemove}>tag</Chip>);

    const removeBtn = screen.getByRole("button", { name: "Remove" });
    fireEvent.click(removeBtn);
    expect(handleRemove).toHaveBeenCalledTimes(1);
  });

  it("renders Pill with count", () => {
    render(<Pill count={5} data-testid="pill" />);
    const pill = screen.getByTestId("pill");
    expect(pill.classList.contains("pill")).toBe(true);
    expect(pill.textContent).toBe("5");
  });
});
