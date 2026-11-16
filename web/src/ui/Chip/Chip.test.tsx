import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Chip, Pill } from "./Chip.tsx";

describe("Chip & Pill primitives", () => {
  it("renders Chip with text and default data-tone", () => {
    render(<Chip data-testid="chip">feature</Chip>);
    const chip = screen.getByTestId("chip");
    expect(chip.getAttribute("data-tone")).toBe("default");
    expect(chip.textContent).toBe("feature");
    expect(chip.className.length).toBeGreaterThan(0);
  });

  it("applies mono and tint modifiers", () => {
    const { rerender } = render(
      <Chip mono data-testid="chip">
        sha123
      </Chip>,
    );
    let chip = screen.getByTestId("chip");
    const monoClass = chip.className;
    expect(chip.getAttribute("data-tone")).toBe("default");

    rerender(
      <Chip tone="tint" data-testid="chip">
        tinted
      </Chip>,
    );
    chip = screen.getByTestId("chip");
    expect(chip.getAttribute("data-tone")).toBe("tint");
    expect(chip.className).not.toBe(monoClass);
  });

  it("supports warning and danger tones and sm/inherit size variants", () => {
    const { rerender } = render(
      <Chip tone="warning" data-testid="chip">
        pending sync
      </Chip>,
    );
    let chip = screen.getByTestId("chip");
    expect(chip.getAttribute("data-tone")).toBe("warning");
    expect(chip.getAttribute("data-size")).toBe("sm");
    expect(chip.classList.contains("c_yellow")).toBe(true);

    rerender(
      <Chip tone="danger" size="inherit" data-testid="chip">
        sync failed
      </Chip>,
    );
    chip = screen.getByTestId("chip");
    expect(chip.getAttribute("data-tone")).toBe("danger");
    expect(chip.getAttribute("data-size")).toBe("inherit");
    expect(chip.classList.contains("c_red")).toBe(true);
    expect(chip.classList.contains("font_[inherit]")).toBe(true);
  });

  it("handles remove button click without bubbling to Chip", () => {
    const handleRemove = vi.fn();
    const handleChipClick = vi.fn();
    render(
      <Chip onRemove={handleRemove} onClick={handleChipClick}>
        tag
      </Chip>,
    );

    const removeBtn = screen.getByRole("button", { name: "Remove" });
    fireEvent.click(removeBtn);
    expect(handleRemove).toHaveBeenCalledTimes(1);
    expect(handleChipClick).not.toHaveBeenCalled();
  });

  it("renders Pill with count and data-pill attribute", () => {
    render(<Pill count={5} data-testid="pill" />);
    const pill = screen.getByTestId("pill");
    expect(pill.hasAttribute("data-pill")).toBe(true);
    expect(pill.textContent).toBe("5");
    expect(pill.className.length).toBeGreaterThan(0);
  });
});
