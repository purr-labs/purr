import { render, screen, fireEvent, act } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Popover } from "./Popover.tsx";
import { Surface } from "../Surface/Surface.tsx";

describe("Popover primitive", () => {
  it("renders with data-surface='popover', data-popover-popup, and surface classes when open", () => {
    render(
      <Popover open onOpenChange={() => {}} aria-label="Details popover" className="custom-pop">
        <div>Content inside popover</div>
      </Popover>,
    );

    const dialog = screen.getByRole("dialog", { name: "Details popover" });
    expect(dialog.getAttribute("data-surface")).toBe("popover");
    expect(dialog.getAttribute("data-tone")).toBe("pop");
    expect(dialog.hasAttribute("data-popover-popup")).toBe(true);
    expect(dialog.classList.contains("custom-pop")).toBe(true);
    expect(screen.getByText("Content inside popover")).toBeDefined();
  });

  it("forwards tone='card' to PopoverPopup and Surface", () => {
    render(
      <Popover open onOpenChange={() => {}} tone="card" aria-label="Card popover">
        <div>Card content</div>
      </Popover>,
    );

    const dialog = screen.getByRole("dialog", { name: "Card popover" });
    expect(dialog.getAttribute("data-surface")).toBe("popover");
    expect(dialog.getAttribute("data-tone")).toBe("card");
    expect(dialog.classList.contains("bdr_card")).toBe(true);
  });

  it("guardNested prevents closing when another surface is open on Escape", async () => {
    const handleOpenChange = vi.fn();
    const { unmount } = render(
      <div>
        <Popover.Root open onOpenChange={handleOpenChange} guardNested>
          <Popover.Trigger type="button">Trigger</Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner>
              <Popover.Popup role="dialog" aria-label="Parent Popover" tabIndex={-1}>
                <div>Parent body</div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
        <Surface kind="tooltip" tone="card" data-testid="nested-surface">
          Nested
        </Surface>
      </div>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const dialog = screen.getByRole("dialog", { name: "Parent Popover" });
    dialog.focus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(handleOpenChange).not.toHaveBeenCalled();

    unmount();
  });

  it("guardNested allows closing when no other surfaces are open", async () => {
    const handleOpenChange = vi.fn();
    render(
      <Popover.Root open onOpenChange={handleOpenChange} guardNested>
        <Popover.Trigger type="button">Trigger</Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner>
            <Popover.Popup role="dialog" aria-label="Sole Popover" tabIndex={-1}>
              <div>Body</div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const dialog = screen.getByRole("dialog", { name: "Sole Popover" });
    dialog.focus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(handleOpenChange).toHaveBeenCalledWith(false, expect.anything());
  });
});
