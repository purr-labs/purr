import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Kbd } from "./Kbd.tsx";

describe("Kbd primitive", () => {
  it("renders kbd element with tooltip variant by default", () => {
    render(<Kbd>⌘K</Kbd>);
    const kbd = screen.getByText("⌘K");
    expect(kbd.tagName.toLowerCase()).toBe("kbd");
    expect(kbd.classList.contains("kbd")).toBe(true);
    expect(kbd.classList.contains("tooltip")).toBe(true);
  });

  it("applies subtle and plain variants", () => {
    const { rerender } = render(<Kbd variant="subtle">Esc</Kbd>);
    let kbd = screen.getByText("Esc");
    expect(kbd.classList.contains("subtle")).toBe(true);

    rerender(<Kbd variant="plain">Enter</Kbd>);
    kbd = screen.getByText("Enter");
    expect(kbd.classList.contains("plain")).toBe(true);
  });
});
