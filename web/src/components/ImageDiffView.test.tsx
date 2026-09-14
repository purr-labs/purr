import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { DiffFile } from "@purr/api-types";
import { ImageDiffView, isImageFilename } from "./ImageDiffView.tsx";
import { fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";

const makeImageFile = (overrides?: Partial<DiffFile>): DiffFile => ({
  oldPath: "assets/logo.png",
  path: "assets/logo.png",
  displayPath: "assets/logo.png",
  status: "modified",
  binary: true,
  hunks: [],
  additions: 0,
  deletions: 0,
  ...overrides,
});

describe("isImageFilename", () => {
  it("identifies supported image extensions", () => {
    expect(isImageFilename("icon.png")).toBe(true);
    expect(isImageFilename("photo.jpg")).toBe(true);
    expect(isImageFilename("photo.jpeg")).toBe(true);
    expect(isImageFilename("anim.gif")).toBe(true);
    expect(isImageFilename("hero.webp")).toBe(true);
    expect(isImageFilename("logo.svg")).toBe(true);
    expect(isImageFilename("favicon.ico")).toBe(true);
    expect(isImageFilename("image.bmp")).toBe(true);
    expect(isImageFilename("image.avif")).toBe(true);
    expect(isImageFilename("image.tif")).toBe(true);
    expect(isImageFilename("image.tiff")).toBe(true);
  });

  it("rejects non-image filenames and empty inputs", () => {
    expect(isImageFilename("code.ts")).toBe(false);
    expect(isImageFilename("readme.md")).toBe(false);
    expect(isImageFilename("data.json")).toBe(false);
    expect(isImageFilename("noext")).toBe(false);
    expect(isImageFilename(null)).toBe(false);
    expect(isImageFilename(undefined)).toBe(false);
  });
});

describe("ImageDiffView", () => {
  const session = makeSession();

  it("renders 2-Up view by default with Before and After panels", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const file = makeImageFile();
    render(<ImageDiffView file={file} scope="head" session={session} />);

    expect(screen.getByRole("group", { name: "Image comparison mode" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "2-Up" }).getAttribute("aria-checked")).toBe("true");

    const beforeImg = screen.getByAltText("Before: assets/logo.png");
    const afterImg = screen.getByAltText("After: assets/logo.png");

    expect(beforeImg.getAttribute("src")).toContain(
      "/api/pr/octo/purr/7/raw?path=assets%2Flogo.png&rev=base",
    );
    expect(afterImg.getAttribute("src")).toContain(
      "/api/pr/octo/purr/7/raw?path=assets%2Flogo.png&rev=head",
    );
  });

  it("renders added image with only After panel", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const file = makeImageFile({
      oldPath: null,
      path: "assets/new.png",
      displayPath: "assets/new.png",
      status: "added",
    });
    render(<ImageDiffView file={file} scope="head" session={session} />);

    expect(screen.getByText("Added image")).toBeTruthy();
    expect(screen.getByText("File was added")).toBeTruthy();
    expect(screen.getByAltText("After: assets/new.png")).toBeTruthy();
  });

  it("renders deleted image with only Before panel", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const file = makeImageFile({
      oldPath: "assets/deleted.png",
      path: null,
      displayPath: "assets/deleted.png",
      status: "removed",
    });
    render(<ImageDiffView file={file} scope="head" session={session} />);

    expect(screen.getByText("Deleted image")).toBeTruthy();
    expect(screen.getByText("File was deleted")).toBeTruthy();
    expect(screen.getByAltText("Before: assets/deleted.png")).toBeTruthy();
  });

  it("switching to Swipe mode renders slider and clipped overlay", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const file = makeImageFile();
    render(<ImageDiffView file={file} scope="head" session={session} />);

    fireEvent.click(screen.getByRole("radio", { name: "Swipe" }));

    const slider = screen.getByRole("slider", { name: "Swipe comparison position" });
    expect(slider).toBeInstanceOf(HTMLInputElement);
    if (!(slider instanceof HTMLInputElement)) throw new Error("expected input");
    expect(slider.value).toBe("50");

    const overlay = screen.getByAltText("After: assets/logo.png");
    expect(overlay.style.clipPath).toBe("inset(0 calc(100% - 50%) 0 0)");

    fireEvent.change(slider, { target: { value: "75" } });
    expect(slider.value).toBe("75");
    expect(overlay.style.clipPath).toBe("inset(0 calc(100% - 75%) 0 0)");
  });

  it("switching to Onion Skin mode renders opacity slider and transparent overlay", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const file = makeImageFile();
    render(<ImageDiffView file={file} scope="head" session={session} />);

    fireEvent.click(screen.getByRole("radio", { name: "Onion Skin" }));

    const slider = screen.getByRole("slider", { name: "Overlay opacity" });
    expect(slider).toBeInstanceOf(HTMLInputElement);
    if (!(slider instanceof HTMLInputElement)) throw new Error("expected input");
    expect(slider.value).toBe("50");

    const overlay = screen.getByAltText("After: assets/logo.png");
    expect(overlay.style.opacity).toBe("0.5");

    fireEvent.change(slider, { target: { value: "80" } });
    expect(slider.value).toBe("80");
    expect(overlay.style.opacity).toBe("0.8");
  });
});
