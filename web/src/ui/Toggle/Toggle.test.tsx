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

describe("Toggle size and attached", () => {
  it("renders size sm and attached sides as distinct classes", () => {
    const { rerender } = render(<Toggle pressed={false}>Md</Toggle>);
    const md = screen.getByRole("button", { name: "Md" }).className;
    rerender(
      <Toggle pressed={false} size="sm" attached="right">
        Md
      </Toggle>,
    );
    const sm = screen.getByRole("button", { name: "Md" }).className;
    expect(sm).not.toBe(md);
    rerender(
      <Toggle pressed={false} size="sm" attached="left">
        Md
      </Toggle>,
    );
    expect(screen.getByRole("button", { name: "Md" }).className).not.toBe(sm);
  });
});

const classesOf = (props: { variant?: "ghost"; attached?: "left" | "none" }): Set<string> => {
  const { unmount } = render(
    <Toggle pressed={false} size="sm" {...props}>
      T
    </Toggle>,
  );
  const set = new Set(screen.getByRole("button", { name: "T" }).className.split(" "));
  unmount();
  return set;
};

describe("Toggle ghost joined to an action", () => {
  it("adds the hairline class only for ghost with the attached left side", () => {
    const joined = classesOf({ variant: "ghost", attached: "left" });
    const ghostOnly = classesOf({ variant: "ghost", attached: "none" });
    const leftOnly = classesOf({ attached: "left" });
    const extra = [...joined].filter((token) => !ghostOnly.has(token) && !leftOnly.has(token));
    expect(extra.length).toBeGreaterThan(0);
  });
});

describe("Toggle without pressed (an action joined to a toggle)", () => {
  it("has no aria-pressed and does not call onPressedChange, but runs onClick", () => {
    const onPressedChange = vi.fn();
    const onClick = vi.fn();
    render(
      <Toggle size="sm" attached="right" onPressedChange={onPressedChange} onClick={onClick}>
        Load
      </Toggle>,
    );
    const button = screen.getByRole("button", { name: "Load" });
    expect(button.hasAttribute("aria-pressed")).toBe(false);
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onPressedChange).not.toHaveBeenCalled();
  });
});
