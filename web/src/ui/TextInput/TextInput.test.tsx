import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TextInput, textInputRecipe } from "./TextInput.tsx";

describe("TextInput primitive (Panda recipe, sealed API)", () => {
  it("renders standard md input with type='text' and default variants", () => {
    render(<TextInput aria-label="Search" placeholder="Search…" />);
    const input = screen.getByRole("textbox", { name: "Search" });
    expect(input.getAttribute("type")).toBe("text");
    expect(input.getAttribute("data-size")).toBe("md");
    expect(input.hasAttribute("data-mono")).toBe(false);
    expect(input.hasAttribute("data-full-width")).toBe(false);
    expect(input.className).toBeTruthy();

    expect(textInputRecipe.raw({ size: "md" })).toMatchObject({
      paddingBlock: "3",
      paddingInline: "4",
      background: "bg",
      color: "text",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border.muted",
      borderRadius: "control",
    });
  });

  it("supports sm size, mono, and fullWidth variants", () => {
    render(<TextInput aria-label="Find" size="sm" mono fullWidth />);
    const input = screen.getByRole("textbox", { name: "Find" });
    expect(input.getAttribute("data-size")).toBe("sm");
    expect(input.hasAttribute("data-mono")).toBe(true);
    expect(input.hasAttribute("data-full-width")).toBe(true);

    expect(textInputRecipe.raw({ size: "sm", mono: true, fullWidth: true })).toMatchObject({
      height: "controlSm",
      fontFamily: "mono",
      width: "full",
    });
  });

  it("marks an invalid value with a thicker, red edge, and keeps the focus colour", () => {
    const styles: Record<string, unknown> = { ...textInputRecipe.raw({ size: "sm" }) };
    expect(styles["&[aria-invalid='true']"]).toEqual({
      boxShadow: "[inset 0 0 0 1px {colors.red}]",
    });
    expect(styles["&[aria-invalid='true']:not(:focus)"]).toEqual({ borderColor: "red" });
    expect(styles["&:focus"]).toMatchObject({ borderColor: "accent" });
  });

  it("applies NO_AUTOCORRECT attributes when noAutocorrect={true}", () => {
    const { rerender } = render(<TextInput aria-label="Filter" />);
    let input = screen.getByRole("textbox", { name: "Filter" });
    expect(input.getAttribute("autocorrect")).toBeNull();
    expect(input.getAttribute("autocapitalize")).toBeNull();

    rerender(<TextInput aria-label="Filter" noAutocorrect />);
    input = screen.getByRole("textbox", { name: "Filter" });
    expect(input.getAttribute("autocorrect")).toBe("off");
    expect(input.getAttribute("autocapitalize")).toBe("off");
    expect(input.getAttribute("spellcheck")).toBe("false");
  });

  it("forwards React 19 ref and value change events", () => {
    const ref = createRef<HTMLInputElement>();
    const onChange = vi.fn();
    render(<TextInput ref={ref} aria-label="Query" value="abc" onChange={onChange} />);

    expect(ref.current).toBeInstanceOf(HTMLInputElement);
    expect(ref.current?.value).toBe("abc");
    fireEvent.change(ref.current!, { target: { value: "abcd" } });
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
