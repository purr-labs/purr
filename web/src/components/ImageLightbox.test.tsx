import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ImageLightbox } from "./ImageLightbox.tsx";
import { openLightbox, useUi } from "../store.ts";
import { resetUi } from "../test/fixtures.tsx";
import { iconText } from "../test/iconText.ts";

describe("ImageLightbox", () => {
  it("renders nothing when no lightbox image is open", () => {
    resetUi();
    const { container } = render(<ImageLightbox />);
    expect(container.firstChild).toBeNull();
  });

  it("renders dialog with image and title when openLightbox is called", () => {
    resetUi();
    openLightbox({
      url: "https://example.com/screenshot.png",
      alt: "Test screenshot",
      title: "Feature preview",
    });

    render(<ImageLightbox />);

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("Feature preview")).toBeTruthy();

    const img = screen.getByAltText("Test screenshot");
    expect(img.getAttribute("src")).toBe("https://example.com/screenshot.png");
  });

  it("closes on Escape key press", () => {
    resetUi();
    openLightbox({ url: "https://example.com/screenshot.png", alt: "Test" });
    render(<ImageLightbox />);

    expect(useUi.getState().lightboxImage).not.toBeNull();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(useUi.getState().lightboxImage).toBeNull();
  });

  it("closes on backdrop click", () => {
    resetUi();
    openLightbox({ url: "https://example.com/screenshot.png", alt: "Test" });
    render(<ImageLightbox />);

    const backdrop = screen.getByRole("dialog");
    fireEvent.click(backdrop);
    expect(useUi.getState().lightboxImage).toBeNull();
  });

  it("toggles zoom mode between Fit and 100%", () => {
    resetUi();
    openLightbox({ url: "https://example.com/screenshot.png", alt: "Test" });
    render(<ImageLightbox />);

    const img = screen.getByAltText("Test");
    fireEvent.load(img);

    const actualRadio = screen.getByRole("radio", { name: "100%" });
    const fitRadio = screen.getByRole("radio", { name: "Fit" });
    expect(fitRadio.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(actualRadio);
    expect(actualRadio.getAttribute("aria-checked")).toBe("true");
    expect(fitRadio.getAttribute("aria-checked")).toBe("false");
  });

  it("displays error state when image fails to load", () => {
    resetUi();
    openLightbox({ url: "https://example.com/broken.png", alt: "Broken" });
    render(<ImageLightbox />);

    const img = screen.getByAltText("Broken");
    fireEvent.error(img);

    const message = screen.getByText("Failed to load image");
    expect(iconText(message)).toBe("[triangle-exclamation-point]Failed to load image");
  });
});
