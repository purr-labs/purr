import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Kbd } from "./Kbd.tsx";

describe("Kbd primitive", () => {
  it("renders kbd element with tooltip variant by default", () => {
    render(<Kbd>⌘K</Kbd>);
    const kbd = screen.getByText("⌘K");
    expect(kbd.tagName.toLowerCase()).toBe("kbd");
    expect(kbd.getAttribute("data-variant")).toBe("tooltip");
    expect(kbd.className.length).toBeGreaterThan(0);
  });

  it("applies subtle and plain variants", () => {
    const { rerender } = render(<Kbd variant="subtle">Esc</Kbd>);
    let kbd = screen.getByText("Esc");
    expect(kbd.getAttribute("data-variant")).toBe("subtle");
    const subtleClass = kbd.className;

    rerender(<Kbd variant="plain">Enter</Kbd>);
    kbd = screen.getByText("Enter");
    expect(kbd.getAttribute("data-variant")).toBe("plain");
    expect(kbd.className).not.toBe(subtleClass);
  });
});
