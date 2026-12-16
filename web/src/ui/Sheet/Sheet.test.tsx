import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Sheet, SheetHead, SheetKeys, sheetRecipe } from "./Sheet.tsx";

describe("Sheet primitive", () => {
  it("renders with data-surface='sheet' and data-variant across all variants when open", () => {
    const { rerender } = render(
      <Sheet open onOpenChange={() => {}} variant="help" aria-label="Help">
        <SheetHead title="Help Modal" />
        <div>Sheet body</div>
      </Sheet>,
    );

    const dialog = screen.getByRole("dialog", { name: "Help" });
    expect(dialog.getAttribute("data-surface")).toBe("sheet");
    expect(dialog.getAttribute("data-variant")).toBe("help");
    expect(dialog.className).toBeTruthy();
    expect(screen.getByRole("heading", { level: 3, name: "Help Modal" })).toBeDefined();

    for (const variant of ["drop", "help", "settings", "review", "large"] as const) {
      rerender(
        <Sheet open onOpenChange={() => {}} variant={variant} aria-label="Help">
          <div>Sheet body</div>
        </Sheet>,
      );
      expect(dialog.getAttribute("data-variant")).toBe(variant);
    }
  });

  it("renders backdrop when backdrop={true} and dismisses on backdrop click", () => {
    const handleOpenChange = vi.fn();
    render(
      <Sheet open onOpenChange={handleOpenChange} backdrop aria-label="Modal">
        <div>Body</div>
      </Sheet>,
    );

    const backdrop = document.querySelector("[data-sheet-backdrop]");
    expect(backdrop).not.toBeNull();
    fireEvent.click(backdrop!);
    expect(handleOpenChange).toHaveBeenCalledWith(false);
  });

  it("integrates with dismiss stack on Escape", () => {
    const handleOpenChange = vi.fn();
    render(
      <Sheet open onOpenChange={handleOpenChange} dismiss="stack" aria-label="Sheet">
        <div>Body</div>
      </Sheet>,
    );

    fireEvent.keyDown(document, { key: "Escape" });
    expect(handleOpenChange).toHaveBeenCalledWith(false);
  });

  it("renders SheetHead close button and SheetKeys footer", () => {
    const handleClose = vi.fn();
    render(
      <Sheet open onOpenChange={() => {}} aria-label="Sheet">
        <SheetHead title="Title" onClose={handleClose} />
        <div>Body</div>
        <SheetKeys>
          <span>⌘K to close</span>
        </SheetKeys>
      </Sheet>,
    );

    const closeBtn = screen.getByRole("button", { name: "Close" });
    fireEvent.click(closeBtn);
    expect(handleClose).toHaveBeenCalledTimes(1);
    expect(screen.getByText("⌘K to close")).toBeDefined();
  });

  it("restores focus to previous active element on close", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open";
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const { rerender } = render(
      <Sheet open onOpenChange={() => {}} aria-label="Modal">
        <button type="button">Inside</button>
      </Sheet>,
    );

    rerender(
      <Sheet open={false} onOpenChange={() => {}} aria-label="Modal">
        <button type="button">Inside</button>
      </Sheet>,
    );

    expect(document.activeElement).toBe(trigger);
    document.body.removeChild(trigger);
  });
});

describe("Sheet variant surfaces", () => {
  it("settings variant leaves no top padding for the sticky header to pin flush", () => {
    render(
      <Sheet open onOpenChange={() => {}} variant="settings" aria-label="Settings">
        <div>Body</div>
      </Sheet>,
    );
    expect(screen.getByRole("dialog", { name: "Settings" }).getAttribute("data-variant")).toBe(
      "settings",
    );

    const raw = sheetRecipe.raw({ variant: "settings" });
    expect(raw.popup).toMatchObject({
      paddingTop: "0",
      paddingBottom: "6",
      paddingInline: "6",
      overflowY: "auto",
      minHeight: "[0]",
      borderTopWidth: "1px",
    });
  });

  it("review variant locks horizontal overflow while scrolling vertically", () => {
    render(
      <Sheet open onOpenChange={() => {}} variant="review" aria-label="Review">
        <div>Body</div>
      </Sheet>,
    );
    expect(screen.getByRole("dialog", { name: "Review" }).getAttribute("data-variant")).toBe(
      "review",
    );

    const raw = sheetRecipe.raw({ variant: "review" });
    expect(raw.popup).toMatchObject({
      overflowY: "auto",
      overflowX: "hidden",
      minHeight: "[0]",
    });
  });

  it("large variant fills the viewport below the toolbar at a fixed height", () => {
    render(
      <Sheet open onOpenChange={() => {}} variant="large" aria-label="Preview">
        <div>Body</div>
      </Sheet>,
    );
    expect(screen.getByRole("dialog", { name: "Preview" }).getAttribute("data-variant")).toBe(
      "large",
    );

    const { width, maxWidth, height, minHeight } =
      sheetRecipe.raw({ variant: "large" }).popup ?? {};
    expect({ width, maxWidth, height, minHeight }).toEqual({
      width: "[calc(100vw - 48px)]",
      maxWidth: "[calc(100vw - 48px)]",
      height: "[calc(100vh - var(--toolbar-h) - 24px)]",
      minHeight: "[0]",
    });
  });
});
