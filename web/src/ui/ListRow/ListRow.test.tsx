import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ListRow, listRowRecipe } from "./ListRow.tsx";

describe("ListRow primitive (Panda recipe, sealed API)", () => {
  it("renders a button by default with type='button' and house row layout", () => {
    render(<ListRow>Open file</ListRow>);
    const row = screen.getByRole("button", { name: "Open file" });
    expect(row.getAttribute("type")).toBe("button");
    expect(row.getAttribute("data-hover-tone")).toBe("selection");
    expect(row.hasAttribute("data-active")).toBe(false);
    expect(row.hasAttribute("data-compact")).toBe(false);
    expect(row.className).toBeTruthy();

    expect(listRowRecipe.raw({})).toMatchObject({
      transition: "[none]",
      display: "flex",
      alignItems: "center",
      gap: "2",
      width: "full",
      textAlign: "left",
    });
  });

  it("supports as='div' and as='li' polymorphic rendering", () => {
    const divRef = createRef<HTMLDivElement>();
    const liRef = createRef<HTMLLIElement>();
    render(
      <ul>
        <ListRow as="li" ref={liRef}>
          List item
        </ListRow>
        <ListRow as="div" ref={divRef} role="option" aria-selected={true} active>
          Option item
        </ListRow>
      </ul>,
    );

    expect(liRef.current).toBeInstanceOf(HTMLLIElement);
    expect(divRef.current).toBeInstanceOf(HTMLDivElement);
    expect(divRef.current?.hasAttribute("data-active")).toBe(true);
  });

  it("maps hoverTone variants to selection.quiet, control.hover, and bg.sunken", () => {
    expect(listRowRecipe.raw({ active: true, hoverTone: "selection" })).toMatchObject({
      background: "selection.quiet",
    });
    expect(listRowRecipe.raw({ active: true, hoverTone: "control" })).toMatchObject({
      background: "control.hover",
    });
    expect(listRowRecipe.raw({ active: true, hoverTone: "sunken" })).toMatchObject({
      background: "bg.sunken",
    });
  });

  it("supports compact and disabled states across button and non-button elements", () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <ListRow compact disabled onClick={onClick}>
        Disabled row
      </ListRow>,
    );
    const btn = screen.getByRole("button", { name: "Disabled row" });
    expect(btn.hasAttribute("data-compact")).toBe(true);
    expect(btn.hasAttribute("data-disabled")).toBe(true);
    expect(btn.hasAttribute("disabled")).toBe(true);
    fireEvent.click(btn);
    expect(onClick).not.toHaveBeenCalled();

    rerender(
      <ListRow as="div" role="option" compact disabled>
        Disabled option
      </ListRow>,
    );
    const opt = screen.getByRole("option", { name: "Disabled option" });
    expect(opt.getAttribute("aria-disabled")).toBe("true");
    expect(opt.hasAttribute("disabled")).toBe(false);
  });
});
