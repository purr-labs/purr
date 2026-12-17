import { describe, expect, it, vi } from "vitest";
import type { ReactElement, ReactNode } from "react";
import { fireEvent, render as renderInto, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "../queryClient.ts";
import type { DiffFile } from "@purr/api-types";
import { isImageFilename, isSvgFilename } from "../lib/diff.ts";
import { ImageCompareView, ImageDiffView } from "./ImageDiffView.tsx";
import { emptyChurn, fixtureRef, makeRangeView, makeSession, resetUi } from "../test/fixtures.tsx";
import type { SessionWithRanges } from "../lib/scope.ts";
import { NO_PLACE_KEEPING, PlaceKeeperContext, type PlaceKeeper } from "../lib/placeKeeper.ts";
import { installPrScope } from "../queries/acting.ts";

// The view reads the PR's binding incarnation, which its image URLs carry.
const withQueries = ({ children }: { children: ReactNode }): ReactNode => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);
const render = (ui: ReactElement) => renderInto(ui, { wrapper: withQueries });

const makeImageFile = (overrides?: Partial<DiffFile>): DiffFile => ({
  oldPath: "assets/logo.png",
  path: "assets/logo.png",
  oldBlob: null,
  newBlob: null,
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

describe("isSvgFilename", () => {
  it("identifies SVG files regardless of case", () => {
    expect(isSvgFilename("logo.svg")).toBe(true);
    expect(isSvgFilename("assets/icon.SVG")).toBe(true);
    expect(isSvgFilename("dir/sub/graphic.Svg")).toBe(true);
    expect(isSvgFilename("image.svg?raw=true")).toBe(true);
    expect(isSvgFilename("image.svg#frag")).toBe(true);
  });

  it("rejects non-SVG files and empty inputs", () => {
    expect(isSvgFilename("logo.png")).toBe(false);
    expect(isSvgFilename("logo.svg.png")).toBe(false);
    expect(isSvgFilename("code.ts")).toBe(false);
    expect(isSvgFilename("noext")).toBe(false);
    expect(isSvgFilename("")).toBe(false);
    expect(isSvgFilename(null)).toBe(false);
    expect(isSvgFilename(undefined)).toBe(false);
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
      "/api/pr/L1/raw?path=assets%2Flogo.png&rev=base",
    );
    expect(afterImg.getAttribute("src")).toContain(
      "/api/pr/L1/raw?path=assets%2Flogo.png&rev=head",
    );
  });

  it("a local change's images read its own repository's files at once, with no account and no binding", () => {
    const local = {
      locator: "testlocal:octo/purr#9",
      repoPath: "octo/purr",
      repoName: "purr",
      repoOwner: "octo",
      number: 9,
      needsAccount: false,
    };
    const uninstall = installPrScope();
    try {
      resetUi({ booted: true, pr: local, tabs: [local] });
      render(<ImageDiffView file={makeImageFile()} scope="head" session={session} />);
      const prefix =
        "/api/pr/testlocal%3Aocto%2Fpurr%239/repo/octo/purr/raw?path=assets%2Flogo.png";
      expect(screen.getByAltText("Before: assets/logo.png").getAttribute("src")).toBe(
        `${prefix}&rev=base-sha`,
      );
      expect(screen.getByAltText("After: assets/logo.png").getAttribute("src")).toBe(
        `${prefix}&rev=head-sha`,
      );
    } finally {
      uninstall();
    }
  });

  it("a since scope's before image waits for its baseline, then reads it (never another rev)", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const scope = `since:${"cafe".repeat(10)}`;
    const file = makeImageFile();
    const { rerender } = render(<ImageDiffView file={file} scope={scope} session={session} />);
    // No view yet: T is unknown, so no request names any other revision.
    expect(screen.getByAltText("Before: assets/logo.png").getAttribute("src")).toBeNull();
    const withView: SessionWithRanges = {
      ...session,
      ranges: {
        [scope]: makeRangeView({
          from: "fake-from",
          to: "head-sha",
          left: "tree00",
          baseline: "replayed",
          resolution: "fixture-replayed",
          files: [],
          churn: emptyChurn,
        }),
      },
    };
    rerender(<ImageDiffView file={file} scope={scope} session={withView} />);
    expect(screen.getByAltText("Before: assets/logo.png").getAttribute("src")).toContain(
      "&rev=tree00",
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

  it("renders SVG toggle between Rendered and Raw when file is an SVG with hunks", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const onSvgModeChange = vi.fn();
    const svgFile = makeImageFile({
      oldPath: "assets/icon.svg",
      path: "assets/icon.svg",
      displayPath: "assets/icon.svg",
      binary: false,
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "del", text: '<svg width="10" />', oldNumber: 1, newNumber: null },
            { type: "add", text: '<svg width="20" />', oldNumber: null, newNumber: 1 },
          ],
        },
      ],
    });
    render(
      <ImageDiffView
        file={svgFile}
        scope="head"
        session={session}
        svgMode="rendered"
        onSvgModeChange={onSvgModeChange}
      />,
    );

    const toggle = screen.getByRole("group", { name: "SVG diff view" });
    expect(toggle).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Rendered" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(screen.getByRole("radio", { name: "Raw" }).getAttribute("aria-checked")).toBe("false");

    fireEvent.click(screen.getByRole("radio", { name: "Raw" }));
    expect(onSvgModeChange).toHaveBeenCalledWith("raw");
  });

  it("does not render SVG toggle for non-SVG image files", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const onSvgModeChange = vi.fn();
    const pngFile = makeImageFile({
      oldPath: "assets/icon.png",
      path: "assets/icon.png",
      displayPath: "assets/icon.png",
    });
    render(
      <ImageDiffView
        file={pngFile}
        scope="head"
        session={session}
        onSvgModeChange={onSvgModeChange}
      />,
    );

    expect(screen.queryByRole("group", { name: "SVG diff view" })).toBeNull();
  });

  it("does not render SVG toggle for binary SVG without hunks", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const onSvgModeChange = vi.fn();
    const binarySvg = makeImageFile({
      oldPath: "assets/icon.svg",
      path: "assets/icon.svg",
      displayPath: "assets/icon.svg",
      binary: true,
      hunks: [],
    });
    render(
      <ImageDiffView
        file={binarySvg}
        scope="head"
        session={session}
        onSvgModeChange={onSvgModeChange}
      />,
    );

    expect(screen.queryByRole("group", { name: "SVG diff view" })).toBeNull();
  });

  it("renders Zoom segmented control with Fit as default", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const file = makeImageFile({ path: "assets/icon.svg", oldPath: "assets/icon.svg" });
    render(<ImageDiffView file={file} scope="head" session={session} />);

    const zoomGroup = screen.getByRole("group", { name: "Image zoom" });
    expect(zoomGroup).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Fit" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: "1x" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("radio", { name: "2x" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("radio", { name: "4x" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("radio", { name: "8x" }).getAttribute("aria-checked")).toBe("false");
  });

  // The pane's place keeper (lib/placeKeeper.ts) reads the preview as a
  // placeholder while an image is loading: its growth then is corrected even
  // while part of the preview is on screen, since a loading image is not read.
  it("marks itself a placeholder until an image has loaded", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const file = makeImageFile();
    const { container } = render(<ImageDiffView file={file} scope="head" session={session} />);
    const root = container.firstElementChild!;
    expect(root.querySelector(":scope > [data-place-placeholder]")).toBeTruthy();
    // Once one image is showing, the preview is being read.
    fireEvent.load(screen.getByAltText("Before: assets/logo.png"));
    expect(root.querySelector(":scope > [data-place-placeholder]")).toBeNull();
  });

  it("registers as a block that can be a placeholder", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const kinds: string[] = [];
    const keeper: PlaceKeeper = {
      ...NO_PLACE_KEEPING,
      register: (_element, options) => kinds.push(options.kind),
    };
    render(
      <PlaceKeeperContext.Provider value={keeper}>
        <ImageDiffView file={makeImageFile()} scope="head" session={session} />
      </PlaceKeeperContext.Provider>,
    );
    expect(kinds).toContain("placeholder-capable");
  });

  it("switching zoom mode changes image scaling", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const file = makeImageFile({ path: "assets/icon.svg", oldPath: "assets/icon.svg" });
    render(<ImageDiffView file={file} scope="head" session={session} />);

    const afterImg = screen.getByAltText("After: assets/icon.svg");
    // Simulate image loaded with natural dimensions 24x24
    Object.defineProperty(afterImg, "naturalWidth", { value: 24, configurable: true });
    Object.defineProperty(afterImg, "naturalHeight", { value: 24, configurable: true });
    fireEvent.load(afterImg);

    // Default is Fit: image has data-image-fit
    expect(afterImg.getAttribute("data-image-fit")).toBe("true");

    // Click 1x
    fireEvent.click(screen.getByRole("radio", { name: "1x" }));
    expect(afterImg.hasAttribute("data-image-fit")).toBe(false);
    expect(afterImg.style.width).toBe("24px");
    expect(afterImg.style.height).toBe("24px");

    // Click 2x
    fireEvent.click(screen.getByRole("radio", { name: "2x" }));
    expect(afterImg.style.width).toBe("48px");
    expect(afterImg.style.height).toBe("48px");

    // Click 4x
    fireEvent.click(screen.getByRole("radio", { name: "4x" }));
    expect(afterImg.style.width).toBe("96px");
    expect(afterImg.style.height).toBe("96px");

    // Click 8x
    fireEvent.click(screen.getByRole("radio", { name: "8x" }));
    expect(afterImg.style.width).toBe("192px");
    expect(afterImg.style.height).toBe("192px");

    // Click Fit again
    fireEvent.click(screen.getByRole("radio", { name: "Fit" }));
    expect(afterImg.getAttribute("data-image-fit")).toBe("true");
  });

  it("remembers comparison mode and zoom globally across image files", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const firstFile = makeImageFile({
      oldPath: "assets/first.png",
      path: "assets/first.png",
      displayPath: "assets/first.png",
    });
    const secondFile = makeImageFile({
      oldPath: "assets/second.png",
      path: "assets/second.png",
      displayPath: "assets/second.png",
    });

    const { unmount } = render(<ImageDiffView file={firstFile} scope="head" session={session} />);

    fireEvent.click(screen.getByRole("radio", { name: "Onion Skin" }));
    fireEvent.click(screen.getByRole("radio", { name: "2x" }));

    unmount();

    // Mounting a fresh ImageDiffView for another file inherits both global toggles
    render(<ImageDiffView file={secondFile} scope="head" session={session} />);
    expect(screen.getByRole("radio", { name: "Onion Skin" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(screen.getByRole("radio", { name: "2x" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("slider", { name: "Overlay opacity" })).toBeTruthy();
  });
});

describe("ImageCompareView", () => {
  const sides = {
    before: { kind: "image", src: "/minted/a?n=1", alt: "old", label: "Before" },
    after: { kind: "image", src: "/minted/b?n=1", alt: "new", label: "After" },
  } as const;

  it("shows the two given sources as old and new, with no referrer", () => {
    resetUi({ booted: true, pr: fixtureRef });
    render(<ImageCompareView aria-label="Compare" {...sides} />);
    const old = screen.getByAltText("old");
    const fresh = screen.getByAltText("new");
    expect(old.getAttribute("src")).toBe("/minted/a?n=1");
    expect(fresh.getAttribute("src")).toBe("/minted/b?n=1");
    expect(old.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(fresh.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("a failed image asks onImageError first, and Retry asks it again", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const onImageError = vi.fn((_src: string) => false);
    render(<ImageCompareView aria-label="Compare" {...sides} onImageError={onImageError} />);
    fireEvent.error(screen.getByAltText("old"));
    expect(onImageError).toHaveBeenCalledWith("/minted/a?n=1");
    expect(screen.getByText("Failed to load image")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onImageError).toHaveBeenCalledTimes(2);
    expect(onImageError).toHaveBeenLastCalledWith("/minted/a?n=1");
  });

  it("Retry loads the image again in a new element, so the same source is asked for again", () => {
    resetUi({ booted: true, pr: fixtureRef });
    render(<ImageCompareView aria-label="Compare" {...sides} onImageError={() => false} />);
    const first = screen.getByAltText("old");
    fireEvent.error(first);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const second = screen.getByAltText("old");
    expect(second).not.toBe(first);
    expect(second.getAttribute("src")).toBe("/minted/a?n=1");
    expect(within(second.parentElement!).getByText("Loading image…")).toBeTruthy();
    fireEvent.error(second);
    expect(screen.getByText("Failed to load image")).toBeTruthy();
  });

  it("a source whose promised fresh one never came fails on its next error instead of spinning", () => {
    resetUi({ booted: true, pr: fixtureRef });
    // Refused at first, then a re-mint is promised on Retry, which never changes the source.
    const onImageError = vi.fn((_src: string) => onImageError.mock.calls.length > 1);
    render(<ImageCompareView aria-label="Compare" {...sides} onImageError={onImageError} />);
    fireEvent.error(screen.getByAltText("old"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onImageError).toHaveBeenCalledTimes(2);
    fireEvent.error(screen.getByAltText("old"));
    expect(onImageError).toHaveBeenCalledTimes(2);
    const pane = screen.getByAltText("old").parentElement!;
    expect(within(pane).getByText("Failed to load image")).toBeTruthy();
    expect(within(pane).queryByText("Loading image…")).toBeNull();
  });

  it("two views at once give their sliders distinct ids, each label naming its own", () => {
    resetUi({ booted: true, pr: fixtureRef });
    const check = (mode: "Swipe" | "Onion Skin", label: string): void => {
      const { container, unmount } = render(
        <>
          <ImageCompareView aria-label="One" {...sides} />
          <ImageCompareView aria-label="Two" {...sides} />
        </>,
      );
      fireEvent.click(screen.getAllByRole("radio", { name: mode })[0]!);
      const labels = [...container.querySelectorAll("label")].filter(
        (l) => l.textContent === label,
      );
      expect(labels).toHaveLength(2);
      const inputs = labels.map((l) => document.getElementById(l.htmlFor));
      expect(inputs[0]).toBeInstanceOf(HTMLInputElement);
      expect(inputs[1]).toBeInstanceOf(HTMLInputElement);
      expect(inputs[0]).not.toBe(inputs[1]);
      expect(screen.getByLabelText("One").contains(inputs[0]!)).toBe(true);
      expect(screen.getByLabelText("Two").contains(inputs[1]!)).toBe(true);
      unmount();
    };
    check("Swipe", "Swipe:");
    check("Onion Skin", "Opacity:");
  });

  it("the swipe canvas is its own stacking context, so the divider never paints over sticky chrome", () => {
    resetUi({ booted: true, pr: fixtureRef });
    render(<ImageCompareView aria-label="Compare" {...sides} />);
    fireEvent.click(screen.getByRole("radio", { name: "Swipe" }));
    const canvas = screen.getByAltText("new").parentElement!;
    expect(canvas.className.split(" ")).toContain("isolation_isolate");
  });

  it.each(["old", "new"])(
    "a promised fresh source that is the same URL loads again, and its next failure shows (%s)",
    (alt) => {
      resetUi({ booted: true, pr: fixtureRef });
      // A re-mint under the same binding answers the same URL: the source never changes.
      const onImageError = vi.fn((_src: string) => true);
      render(<ImageCompareView aria-label="Compare" {...sides} onImageError={onImageError} />);
      const first = screen.getByAltText(alt);
      fireEvent.error(first);
      const second = screen.getByAltText(alt);
      // A new element: the browser asks for the same source again, so it ends loaded or failed.
      expect(second).not.toBe(first);
      expect(within(second.parentElement!).getByText("Loading image…")).toBeTruthy();
      fireEvent.error(second);
      expect(onImageError).toHaveBeenCalledTimes(1);
      expect(within(second.parentElement!).getByText("Failed to load image")).toBeTruthy();
    },
  );

  it.each([
    { alt: "old", side: "before" },
    { alt: "new", side: "after" },
  ] as const)("a new source for a failed image loads it afresh ($side)", ({ alt, side }) => {
    resetUi({ booted: true, pr: fixtureRef });
    const view = render(
      <ImageCompareView aria-label="Compare" {...sides} onImageError={() => false} />,
    );
    fireEvent.error(screen.getByAltText(alt));
    expect(screen.getByText("Failed to load image")).toBeTruthy();
    // The content was read again (a new binding): its images come with new sources.
    const fresh = `${sides[side].src.split("?")[0]}?n=2`;
    view.rerender(
      <ImageCompareView
        aria-label="Compare"
        {...sides}
        {...{ [side]: { ...sides[side], src: fresh } }}
        onImageError={() => false}
      />,
    );
    expect(screen.queryByText("Failed to load image")).toBeNull();
    expect(screen.getByAltText(alt).getAttribute("src")).toBe(fresh);
  });

  it("an image whose owner sends a fresh source keeps loading instead of failing", () => {
    resetUi({ booted: true, pr: fixtureRef });
    render(<ImageCompareView aria-label="Compare" {...sides} onImageError={() => true} />);
    fireEvent.error(screen.getByAltText("new"));
    expect(screen.queryByText("Failed to load image")).toBeNull();
  });
});
