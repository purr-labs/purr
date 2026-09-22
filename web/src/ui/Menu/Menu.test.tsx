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

  it("renders Group, GroupLabel, and Separator with menu classes", () => {
    render(
      <Menu.Root open modal={false}>
        <Menu.Portal>
          <Menu.Positioner>
            <Menu.Popup role="menu" aria-label="Grouped menu">
              <Menu.Group>
                <Menu.GroupLabel>Group Title</Menu.GroupLabel>
                <Menu.Item label="Item A" />
              </Menu.Group>
              <Menu.Separator />
              <Menu.Item label="Item B" />
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>,
    );

    const label = screen.getByText("Group Title");
    expect(label.className).toContain("menu-group-label");

    const separator = screen.getByRole("separator");
    expect(separator.className).toContain("menu-separator");
  });
});
