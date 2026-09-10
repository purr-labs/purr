import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Menu } from "./Menu.tsx";

describe("Menu primitive", () => {
  it("renders with data-surface='menu' and surface styling on Popup", () => {
    render(
      <Menu.Root open modal={false}>
        <Menu.Portal>
          <Menu.Positioner>
            <Menu.Popup role="menu" aria-label="Test menu">
              <Menu.Item label="Option 1" />
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>,
    );

    const menu = screen.getByRole("menu", { name: "Test menu" });
    expect(menu.getAttribute("data-surface")).toBe("menu");
    expect(menu.classList.contains("surface")).toBe(true);
    expect(menu.classList.contains("pop")).toBe(true);
    expect(screen.getByText("Option 1")).toBeTruthy();
  });
});
