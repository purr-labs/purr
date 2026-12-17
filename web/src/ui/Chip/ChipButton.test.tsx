import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MenuRoot, MenuTrigger } from "../Menu/Menu.tsx";
import { ChipButton } from "./ChipButton.tsx";

describe("ChipButton primitive", () => {
  it("is a button with the interactive chip inside, and no button chrome of its own", () => {
    render(
      <ChipButton mono aria-label="Review commit abc1234">
        abc1234
      </ChipButton>,
    );
    const btn = screen.getByRole("button", { name: "Review commit abc1234" });
    expect(btn.getAttribute("type")).toBe("button");
    expect(btn.hasAttribute("data-chip-button")).toBe(true);
    // Not the Button recipe: that one's ghost hover would sit behind the pill's own hover.
    expect(btn.hasAttribute("data-variant")).toBe(false);
    const chip = btn.firstElementChild;
    expect(chip?.tagName).toBe("SPAN");
    expect(chip?.getAttribute("data-tone")).toBe("default");
    expect(chip?.textContent).toBe("abc1234");
  });

  it("forwards its ref and click", () => {
    const ref = createRef<HTMLButtonElement>();
    const onClick = vi.fn();
    render(
      <ChipButton ref={ref} onClick={onClick}>
        octocat
      </ChipButton>,
    );
    const btn = screen.getByRole("button", { name: "octocat" });
    expect(ref.current).toBe(btn);
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("passes disabled to the button, which then ignores clicks", () => {
    const onClick = vi.fn();
    render(
      <ChipButton disabled onClick={onClick}>
        octocat
      </ChipButton>,
    );
    const btn = screen.getByRole("button", { name: "octocat" });
    expect(btn.hasAttribute("disabled")).toBe(true);
    fireEvent.click(btn);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("works as a menu trigger's render element", () => {
    render(
      <MenuRoot>
        <MenuTrigger render={<ChipButton aria-label="Pick" />}>octocat</MenuTrigger>
      </MenuRoot>,
    );
    const btn = screen.getByRole("button", { name: "Pick" });
    expect(btn.hasAttribute("data-chip-button")).toBe(true);
    expect(btn.getAttribute("aria-haspopup")).toBe("menu");
    expect(btn.firstElementChild?.textContent).toBe("octocat");
  });
});
