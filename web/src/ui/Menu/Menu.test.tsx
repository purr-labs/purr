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
    expect(menu.getAttribute("data-tone")).toBe("pop");
    expect(screen.getByText("Option 1")).toBeTruthy();
  });

  it("renders Group, GroupLabel, and Separator with semantic menu attributes", () => {
    render(
      <Menu.Root open modal={false}>
        <Menu.Portal>
          <Menu.Positioner>
            <Menu.Popup role="menu" aria-label="Grouped menu">
              <Menu.Group>
                <Menu.GroupLabel>Group Title</Menu.GroupLabel>
                <Menu.Item
                  label="Item A"
                  icon={<span data-testid="icon-a">*</span>}
                  shortcut="⌘A"
                />
              </Menu.Group>
              <Menu.Separator />
              <Menu.Item label="Item B" className="custom-item" />
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>,
    );

    const label = screen.getByText("Group Title");
    expect(label.getAttribute("data-menu-part")).toBe("group-label");

    const separator = screen.getByRole("separator");
    expect(separator.getAttribute("data-menu-part")).toBe("separator");

    const itemA = screen.getByRole("menuitem", { name: /Item A/ });
    expect(itemA.getAttribute("data-menu-part")).toBe("item");
    expect(itemA.querySelector('[data-menu-part="item-icon"]')).toBeTruthy();
    expect(itemA.querySelector('[data-menu-part="item-label"]')?.textContent).toBe("Item A");
    expect(itemA.querySelector('[data-menu-part="item-shortcut"]')?.textContent).toBe("⌘A");

    const itemB = screen.getByRole("menuitem", { name: "Item B" });
    expect(itemB.classList.contains("custom-item")).toBe(true);
  });

  it("renders RadioItem and CheckboxItem with indicators", () => {
    render(
      <Menu.Root open modal={false}>
        <Menu.Portal>
          <Menu.Positioner>
            <Menu.Popup role="menu" aria-label="Checkable menu">
              <Menu.RadioGroup value="a">
                <Menu.RadioItem value="a" label="Radio A" />
                <Menu.RadioItem value="b" label="Radio B" />
              </Menu.RadioGroup>
              <Menu.CheckboxItem checked label="Check C" />
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>,
    );

    const radioA = screen.getByRole("menuitemradio", { name: "Radio A" });
    expect(radioA.getAttribute("data-menu-part")).toBe("radio-item");
    expect(radioA.getAttribute("aria-checked")).toBe("true");
    expect(radioA.querySelector('[data-menu-part="indicator"]')).toBeTruthy();

    const checkC = screen.getByRole("menuitemcheckbox", { name: "Check C" });
    expect(checkC.getAttribute("data-menu-part")).toBe("checkbox-item");
    expect(checkC.getAttribute("aria-checked")).toBe("true");
    expect(checkC.querySelector('[data-menu-part="indicator"]')).toBeTruthy();
  });

  it("gives a danger item one color, red, not the base text color as well", () => {
    // Two atomic color classes on one element are decided by stylesheet order, not class order:
    // the base `c_text` came later and won, so danger items rendered in the text color.
    render(
      <Menu.Root open modal={false}>
        <Menu.Portal>
          <Menu.Positioner>
            <Menu.Popup>
              <Menu.Item label="Keep" />
              <Menu.Item label="Delete" tone="danger" />
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>,
    );
    const classesOf = (name: string) =>
      (screen.getByRole("menuitem", { name }).getAttribute("class") ?? "").split(/\s+/);
    expect(classesOf("Delete")).toContain("c_red");
    expect(classesOf("Delete")).not.toContain("c_text");
    expect(classesOf("Keep")).toContain("c_text");
  });
});
