// HTML artifacts (spec §5.6): Source by default, Preview in a sandboxed frame, untrusted frame
// messages, the external-link strip, the load guard, Expand, and the colour scheme.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import {
  MAX_HIGHLIGHT_SNIPPET_CHARS,
  prApiPath,
  type ArtifactContentPayload,
} from "@purr/api-types";

import {
  fixtureRef,
  makeArtifact,
  makeArtifactVersion,
  makeArtifactsPayload,
  makeAuth,
  renderWithData,
  resetUi,
  scopeFixturePrTo,
} from "../../test/fixtures.tsx";
import { queryClient } from "../../queryClient.ts";
import { FRAME_ALLOW, openArtifactOf, selectionOf } from "../../lib/artifacts.ts";
import type { CommentLinkContext } from "../../lib/commentLinkTarget.ts";
import { artifactFrameUrl } from "../../queries/artifacts.ts";
import { authKey, highlightSnippetKey } from "../../queries/keys.ts";
import { useUi } from "../../store.ts";
import { useTheme } from "../../theme.ts";
import { ArtifactHtml } from "./ArtifactHtml.tsx";
import { ArtifactReader } from "./ArtifactReader.tsx";
import { ArtifactsPanel } from "./ArtifactsPanel.tsx";

const REV = "1234abc".padEnd(40, "0");
const BASE = "9876fed".padEnd(40, "0");

const {
  openInBrowser,
  followCommentLinkTarget,
  openPrFromText,
  goToFileLine,
  viewFileAtCommit,
  linkContext,
  realViewFileAtCommit,
} = vi.hoisted(() => ({
  openInBrowser: vi.fn((_url: string) => {}),
  followCommentLinkTarget: vi.fn(),
  openPrFromText: vi.fn((_text: string, _options?: unknown) => Promise.resolve()),
  goToFileLine: vi.fn((_path: string, _line: number | null) => {}),
  viewFileAtCommit: vi.fn((_path: string, _rev: string, _line?: number | null) => {}),
  linkContext: {
    current: null as CommentLinkContext | null,
  },
  realViewFileAtCommit: {
    current: null as ((path: string, rev: string, line?: number | null) => void) | null,
  },
}));

vi.mock("../../lib/openInBrowser.ts", () => ({ openInBrowser }));

// The real navigation, observed: `followCommentLinkTarget` runs as written, down to the actions
// that open a PR (a tab, perhaps a clone) or go to a file.
vi.mock("../../actions.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../actions.ts")>();
  realViewFileAtCommit.current = actual.viewFileAtCommit;
  return { ...actual, openPrFromText, goToFileLine, viewFileAtCommit };
});

vi.mock("../RenderedMarkdown.tsx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../RenderedMarkdown.tsx")>();
  followCommentLinkTarget.mockImplementation(actual.followCommentLinkTarget);
  return { ...actual, followCommentLinkTarget };
});

vi.mock("../../queries.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../queries.ts")>();
  return {
    ...actual,
    useCommentLinkContext: () => linkContext.current ?? actual.useCommentLinkContext(),
  };
});

const SOURCE = "<!doctype html><h1>Visual diff</h1>";
/** A Reload that reads nothing: the tests of the frame alone, not of its content's read. */
const reloadNothing = (): Promise<{ isError: boolean }> => Promise.resolve({ isError: false });
const TOKEN = "tok-1";
/** What its reader says of a version opened from the list. */
const OPENED = { fingerprint: "FP", fromSearch: false, scrollerRef: { current: null } };

const renderHtml = (
  props: { source?: string; previewToken?: string; onClose?: () => void } = {},
) => {
  const onClose = props.onClose ?? vi.fn();
  const view = renderWithData(
    <ArtifactHtml
      {...OPENED}
      name="Visual diff"
      source={props.source ?? SOURCE}
      previewToken={props.previewToken ?? TOKEN}
      onClose={onClose}
      onReload={reloadNothing}
    />,
  );
  return { ...view, onClose };
};

const frameOf = (name = "Visual diff"): HTMLIFrameElement =>
  screen.getByTitle<HTMLIFrameElement>(`Artifact: ${name}`);

const showPreview = (): HTMLIFrameElement => {
  fireEvent.click(screen.getByRole("radio", { name: "Preview" }));
  return frameOf();
};

/** A message as `source` posts it. */
const post = (source: Window | null, data: unknown): void => {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source }));
  });
};

const link = (href: string) => ({ type: "purr-artifact-link", href });

/**
 * `frame` loads again and its document never answers the ping that follows, as a page it
 * navigated to wouldn't: the check times out. Timers are faked from here to the test's end.
 */
const navigateAway = (frame: HTMLIFrameElement): void => {
  vi.useFakeTimers();
  fireEvent.load(frame);
  fireEvent.load(frame);
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
};

describe("ArtifactHtml", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true, scope: "head" });
    useTheme.setState({ effective: "light" });
    openInBrowser.mockClear();
    followCommentLinkTarget.mockClear();
    openPrFromText.mockClear();
    goToFileLine.mockClear();
    viewFileAtCommit.mockReset();
    linkContext.current = null;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("opens in Source by default: source text shown, no iframe", () => {
    renderHtml();
    expect(screen.getByRole("radio", { name: "Source" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(SOURCE)).toBeTruthy();
    expect(screen.queryByTitle("Artifact: Visual diff")).toBeNull();
    expect(document.querySelector("iframe")).toBeNull();
    expect(
      screen.getByText("Previewing runs this code, which may send its contents to external sites."),
    ).toBeTruthy();
    // Expand is for Preview only.
    expect(screen.queryByRole("button", { name: "Expand" })).toBeNull();
  });

  it("the card's toolbar row: icon-only Source / Preview, a spacer, Expand as an icon, the gear", () => {
    useUi.setState({ artifactPreviewByDefault: true });
    renderHtml();
    const view = screen.getByRole("group", { name: "HTML view" });
    const row = view.parentElement!;
    const toolbar = row.closest("[data-artifact-toolbar]")!;
    expect(toolbar).not.toBeNull();
    // Icons, named by their labels.
    for (const name of ["Source", "Preview"]) {
      const option = within(view).getByRole("radio", { name });
      expect(option.textContent).toBe("");
      expect(option.querySelector("svg")).not.toBeNull();
    }
    // Expand is an icon button, then the gear, at the row's end.
    const expand = within(row).getByRole("button", { name: "Expand" });
    expect(expand.textContent).toBe("");
    const buttons = [...row.querySelectorAll("button")];
    expect(buttons.at(-1)).toBe(within(row).getByRole("button", { name: "HTML preview settings" }));
    expect(buttons.at(-2)).toBe(expand);
    // The warning: its own caption line under the row, not squeezed beside the controls.
    const warning = screen.getByText(
      "Previewing runs this code, which may send its contents to external sites.",
    );
    expect(row.contains(warning)).toBe(false);
    expect(warning.parentElement).toBe(toolbar);
    expect(row.compareDocumentPosition(warning) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("Preview's frame box is not padded (it spans the card); Source and the strip are", () => {
    renderHtml();
    const source = screen.getByText(SOURCE).closest("[data-artifact-source]")!;
    const pad = (el: Element) => el.closest("[data-artifact-html] > *")!.className.split(" ");
    expect(pad(source)).toContain("p_3");
    showPreview();
    const box = document.querySelector("[data-frame-box]")!;
    expect(box.parentElement?.hasAttribute("data-artifact-html")).toBe(true);
    expect(box.className.split(" ").filter((name) => /^p[xytblr]?_/.test(name))).toEqual([]);
  });

  it("Preview mounts the iframe with exact sandbox, allow, referrerpolicy, title and src", () => {
    renderHtml();
    const frame = showPreview();
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("allow")).toBe(FRAME_ALLOW);
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("title")).toBe("Artifact: Visual diff");
    expect(frame.getAttribute("src")).toBe(artifactFrameUrl(fixtureRef, TOKEN));
    // The source text is not shown beside the running document.
    expect(screen.queryByText(SOURCE)).toBeNull();
  });

  it("with the setting on, Preview is shown directly", () => {
    useUi.setState({ artifactPreviewByDefault: true });
    renderHtml();
    expect(screen.getByRole("radio", { name: "Preview" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(frameOf()).toBeTruthy();
  });

  it("the gear's toggle sets Show preview by default", async () => {
    renderHtml();
    fireEvent.click(screen.getByRole("button", { name: "HTML preview settings" }));
    const dialog = await screen.findByRole("dialog", { name: "HTML preview settings" });
    const toggle = within(dialog).getByRole("button", { name: "Show preview by default" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(within(dialog).getByText("Automatically run HTML artifacts when you open them").id).toBe(
      toggle.getAttribute("aria-describedby"),
    );
    fireEvent.click(toggle);
    expect(useUi.getState().artifactPreviewByDefault).toBe(true);
  });

  it("messages from another source are ignored", () => {
    const { onClose } = renderHtml();
    showPreview();
    post(window, link("https://example.com/"));
    post(null, { type: "purr-artifact-escape" });
    expect(screen.queryByRole("group", { name: "Link from the artifact" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("javascript: and data: hrefs are ignored", () => {
    renderHtml();
    const frame = showPreview();
    post(frame.contentWindow, link("javascript:alert(1)"));
    post(frame.contentWindow, link("data:text/html,<b>x</b>"));
    expect(screen.queryByRole("group", { name: "Link from the artifact" })).toBeNull();
    expect(followCommentLinkTarget).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();
  });

  it("an external link shows the strip; openInBrowser runs only after Open", () => {
    renderHtml();
    const frame = showPreview();
    post(frame.contentWindow, link("https://example.com/first"));
    expect(screen.getByText("https://example.com/first")).toBeTruthy();
    expect(openInBrowser).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openInBrowser).toHaveBeenCalledWith("https://example.com/first");
    expect(screen.queryByRole("group", { name: "Link from the artifact" })).toBeNull();
    // Dismiss clears without opening.
    post(frame.contentWindow, link("https://example.com/third"));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("group", { name: "Link from the artifact" })).toBeNull();
    expect(openInBrowser).toHaveBeenCalledTimes(1);
  });

  /** This PR, with one commit and one file in its diff, on github.com. */
  const inThisPr = (): void => {
    linkContext.current = {
      origin: "https://github.com",
      repo: fixtureRef.repoPath,
      number: fixtureRef.number,
      revs: [REV],
      base: BASE,
      paths: ["src/a.ts"],
      confirmedPulls: new Set(),
    };
  };

  // A frame can post with no click, and each distinct path or revision would open its own split
  // panel with its own reads: a file the diff doesn't show waits on the strip (spec §5.6, S11).
  it("a blob link to a file the PR didn't change shows the strip and opens nothing", () => {
    inThisPr();
    renderHtml();
    const frame = showPreview();
    for (const rev of [REV, BASE]) {
      const href = `https://github.com/${fixtureRef.repoPath}/blob/${rev.slice(0, 7)}/src/other.ts#L662-L670`;
      post(frame.contentWindow, link(href));
      expect(screen.getByText(href)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Open in purr" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    }
    expect(viewFileAtCommit).not.toHaveBeenCalled();
    expect(followCommentLinkTarget).not.toHaveBeenCalled();
    expect(goToFileLine).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();
    expect(openPrFromText).not.toHaveBeenCalled();
  });

  it("a burst of blob links opens no panel; Open in purr opens the first, at its line", async () => {
    // The real file view opener, so the store's panels show what a burst would have opened.
    viewFileAtCommit.mockImplementation(realViewFileAtCommit.current!);
    inThisPr();
    renderHtml();
    const frame = showPreview();
    const blobHref = (n: number, rev: string): string =>
      `https://github.com/${fixtureRef.repoPath}/blob/${rev.slice(0, 7)}/src/other${n}.ts#L${n}`;
    for (let n = 1; n <= 20; n += 1)
      post(frame.contentWindow, link(blobHref(n, n % 2 ? REV : BASE)));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const blobPanels = () => useUi.getState().panels.panels.filter((p) => p.kind === "blob");
    expect(viewFileAtCommit).not.toHaveBeenCalled();
    expect(blobPanels()).toHaveLength(0);
    expect(screen.getAllByRole("group", { name: "Link from the artifact" })).toHaveLength(1);
    expect(screen.getByText(blobHref(1, REV))).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open in purr" }));
    expect(viewFileAtCommit).toHaveBeenCalledTimes(1);
    expect(viewFileAtCommit).toHaveBeenCalledWith("src/other1.ts", REV, 1);
    await waitFor(() => expect(blobPanels()).toHaveLength(1));
    expect(blobPanels()[0]).toMatchObject({ path: "src/other1.ts", rev: REV, line: 1 });
    expect(screen.queryByRole("group", { name: "Link from the artifact" })).toBeNull();
    expect(openInBrowser).not.toHaveBeenCalled();
  });

  it("a link to a file in the diff navigates without the strip", () => {
    inThisPr();
    renderHtml();
    const frame = showPreview();
    post(
      frame.contentWindow,
      link(`https://github.com/${fixtureRef.repoPath}/blob/${REV}/src/a.ts#L3`),
    );
    expect(goToFileLine).toHaveBeenCalledWith("src/a.ts", 3);
    expect(screen.queryByRole("group", { name: "Link from the artifact" })).toBeNull();
    expect(openInBrowser).not.toHaveBeenCalled();
    expect(openPrFromText).not.toHaveBeenCalled();
  });

  it("another PR, in this repo or another, opens nothing and shows the strip", () => {
    inThisPr();
    renderHtml();
    const frame = showPreview();
    const sameRepo = `https://github.com/${fixtureRef.repoPath}/pull/${fixtureRef.number + 1}`;
    const otherRepo = "https://github.com/evil/clone-me/pull/1";
    for (const href of [sameRepo, otherRepo]) {
      post(frame.contentWindow, link(href));
      expect(screen.getByText(href)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Open in purr" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    }
    expect(openPrFromText).not.toHaveBeenCalled();
    expect(followCommentLinkTarget).not.toHaveBeenCalled();
    expect(goToFileLine).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();
  });

  // The `xs` size is the 22px icon square: text in it overflows ("OpenDismiss").
  it("the strip's and the navigate-away notice's buttons use the text size", () => {
    inThisPr();
    renderHtml();
    const frame = showPreview();
    post(frame.contentWindow, link(`https://github.com/${fixtureRef.repoPath}/pull/99`));
    for (const name of ["Open", "Open in purr", "Dismiss"])
      expect(screen.getByRole("button", { name }).getAttribute("data-size")).toBe("sm");
    navigateAway(frame);
    expect(screen.getByRole("button", { name: "Reload" }).getAttribute("data-size")).toBe("sm");
  });

  it("a burst of 50 other-PR links navigates nowhere and keeps the first strip", () => {
    inThisPr();
    renderHtml();
    const frame = showPreview();
    for (let n = 1; n <= 50; n += 1) {
      post(frame.contentWindow, link(`https://github.com/evil/repo${n}/pull/${n}`));
    }
    expect(openPrFromText).not.toHaveBeenCalled();
    expect(followCommentLinkTarget).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();
    expect(screen.getAllByRole("group", { name: "Link from the artifact" })).toHaveLength(1);
    expect(screen.getByText("https://github.com/evil/repo1/pull/1")).toBeTruthy();
  });

  it("a burst delivered before one render still keeps the first strip", () => {
    renderHtml();
    const frame = showPreview();
    act(() => {
      for (const href of ["https://example.com/a", "https://example.com/b"]) {
        window.dispatchEvent(
          new MessageEvent("message", { data: link(href), source: frame.contentWindow }),
        );
      }
    });
    expect(screen.getByText("https://example.com/a")).toBeTruthy();
    expect(screen.queryByText(/example\.com\/b/)).toBeNull();
  });

  it("a link posted while the strip shows never changes what Open opens", () => {
    renderHtml();
    const frame = showPreview();
    post(frame.contentWindow, link("https://example.com/read-this"));
    // As the pointer leaves the frame, it posts another address.
    post(frame.contentWindow, link("https://evil.example/swapped"));
    expect(screen.getByText("https://example.com/read-this")).toBeTruthy();
    expect(screen.queryByText(/swapped/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openInBrowser).toHaveBeenCalledTimes(1);
    expect(openInBrowser).toHaveBeenCalledWith("https://example.com/read-this");
  });

  it("an other-PR link posted while the strip shows never changes what Open in purr opens", () => {
    inThisPr();
    renderHtml();
    const frame = showPreview();
    const first = "https://github.com/octo/first/pull/1";
    post(frame.contentWindow, link(first));
    post(frame.contentWindow, link("https://github.com/evil/swapped/pull/2"));
    expect(screen.getByText(first)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open in purr" }));
    expect(openPrFromText).toHaveBeenCalledTimes(1);
    expect(openPrFromText).toHaveBeenCalledWith(first, { background: false });
    expect(openInBrowser).not.toHaveBeenCalled();
  });

  it("after Dismiss, a later link shows its own strip", () => {
    renderHtml();
    const frame = showPreview();
    post(frame.contentWindow, link("https://example.com/one"));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("group", { name: "Link from the artifact" })).toBeNull();
    post(frame.contentWindow, link("https://example.com/two"));
    expect(screen.getByText("https://example.com/two")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openInBrowser).toHaveBeenCalledWith("https://example.com/two");
  });

  it("an in-PR file link still navigates while a strip shows", () => {
    inThisPr();
    renderHtml();
    const frame = showPreview();
    post(frame.contentWindow, link("https://example.com/held"));
    post(
      frame.contentWindow,
      link(`https://github.com/${fixtureRef.repoPath}/blob/${REV}/src/a.ts#L3`),
    );
    expect(goToFileLine).toHaveBeenCalledWith("src/a.ts", 3);
    expect(screen.getByText("https://example.com/held")).toBeTruthy();
  });

  it("Open in purr opens the other PR only on its click", () => {
    inThisPr();
    renderHtml();
    const frame = showPreview();
    const href = "https://github.com/evil/clone-me/pull/1";
    post(frame.contentWindow, link(href));
    expect(openPrFromText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open in purr" }));
    expect(openPrFromText).toHaveBeenCalledTimes(1);
    expect(openPrFromText).toHaveBeenCalledWith(href, { background: false });
    expect(openInBrowser).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Link from the artifact" })).toBeNull();
  });

  it("this PR's own conversation link goes to the strip, browser only", () => {
    inThisPr();
    renderHtml();
    const frame = showPreview();
    const href = `https://github.com/${fixtureRef.repoPath}/pull/${fixtureRef.number}`;
    post(frame.contentWindow, link(href));
    expect(screen.getByText(href)).toBeTruthy();
    // purr has no action that focuses the conversation; it never pretends to open it in purr.
    expect(screen.queryByRole("button", { name: "Open in purr" })).toBeNull();
    expect(followCommentLinkTarget).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openInBrowser).toHaveBeenCalledWith(href);
  });

  it("an external link offers no Open in purr", () => {
    renderHtml();
    const frame = showPreview();
    post(frame.contentWindow, link("https://example.com/"));
    expect(screen.getByText("https://example.com/")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open in purr" })).toBeNull();
  });

  it("a second load nobody answers replaces the frame with the navigate-away notice", () => {
    renderHtml();
    const frame = showPreview();
    vi.useFakeTimers();
    fireEvent.load(frame);
    expect(frameOf()).toBe(frame);
    fireEvent.load(frame);
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.queryByTitle("Artifact: Visual diff")).toBeNull();
    expect(screen.getByText("This artifact tried to navigate away")).toBeTruthy();
    // Reload mounts a fresh frame with a fresh count.
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    const fresh = frameOf();
    expect(fresh).not.toBe(frame);
    fireEvent.load(fresh);
    expect(frameOf()).toBe(fresh);
  });

  describe("a load after the first asks the document whether it is still the same one", () => {
    const hello = (nonce: string) => ({ type: "purr-artifact-hello", nonce });
    /** The ping the parent posted to `frame` after its extra load, as the helper receives it. */
    const pingTo = (frame: HTMLIFrameElement): { send: ReturnType<typeof vi.spyOn> } => ({
      send: vi.spyOn(frame.contentWindow!, "postMessage"),
    });
    const pingedN = (send: ReturnType<typeof vi.spyOn>): string => {
      const call: unknown[] = send.mock.calls.at(-1) ?? [];
      const [data, target] = call;
      expect(target).toBe("*");
      expect(data).toMatchObject({ type: "purr-artifact-ping", n: expect.any(String) });
      if (typeof data !== "object" || data === null || !("n" in data)) throw new Error("no ping");
      return String(data.n);
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it("a pong carrying its nonce keeps the frame (WebKit's load on a #part link)", () => {
      vi.useFakeTimers();
      renderHtml();
      const frame = showPreview();
      const { send } = pingTo(frame);
      post(frame.contentWindow, hello("nonce-a"));
      fireEvent.load(frame);
      fireEvent.load(frame);
      const n = pingedN(send);
      post(frame.contentWindow, { type: "purr-artifact-pong", n, nonce: "nonce-a" });
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(screen.queryByText("This artifact tried to navigate away")).toBeNull();
      expect(frameOf()).toBe(frame);
      // And again, for the next jump.
      fireEvent.load(frame);
      const next = pingedN(send);
      expect(next).not.toBe(n);
      post(frame.contentWindow, { type: "purr-artifact-pong", n: next, nonce: "nonce-a" });
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(frameOf()).toBe(frame);
    });

    // WebKit can deliver both loads before the hello when the page moves to a `#part` as it
    // starts (restoring a section on DOMContentLoaded): the helper is there, its hello in flight.
    it("load, load, then hello and a matching pong keeps the frame", () => {
      vi.useFakeTimers();
      renderHtml();
      const frame = showPreview();
      const { send } = pingTo(frame);
      fireEvent.load(frame);
      fireEvent.load(frame);
      const n = pingedN(send);
      post(frame.contentWindow, hello("nonce-a"));
      post(frame.contentWindow, { type: "purr-artifact-pong", n, nonce: "nonce-a" });
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(screen.queryByText("This artifact tried to navigate away")).toBeNull();
      expect(frameOf()).toBe(frame);
    });

    it("load, load and no hello at all is navigation away once the check times out", () => {
      vi.useFakeTimers();
      renderHtml();
      const frame = showPreview();
      fireEvent.load(frame);
      fireEvent.load(frame);
      expect(frameOf()).toBe(frame);
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(screen.getByText("This artifact tried to navigate away")).toBeTruthy();
    });

    it("no answer within a second is navigation away", () => {
      vi.useFakeTimers();
      renderHtml();
      const frame = showPreview();
      post(frame.contentWindow, hello("nonce-a"));
      fireEvent.load(frame);
      fireEvent.load(frame);
      act(() => {
        vi.advanceTimersByTime(999);
      });
      expect(frameOf()).toBe(frame);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.getByText("This artifact tried to navigate away")).toBeTruthy();
    });

    it("a pong with another nonce, or for another ping, is no answer", () => {
      vi.useFakeTimers();
      renderHtml();
      const frame = showPreview();
      const { send } = pingTo(frame);
      post(frame.contentWindow, hello("nonce-a"));
      fireEvent.load(frame);
      fireEvent.load(frame);
      const n = pingedN(send);
      post(frame.contentWindow, { type: "purr-artifact-pong", n, nonce: "nonce-b" });
      post(frame.contentWindow, { type: "purr-artifact-pong", n: "guess", nonce: "nonce-a" });
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(screen.getByText("This artifact tried to navigate away")).toBeTruthy();
    });

    // A page that re-inserts its scripts runs the helper again in the same document (the sample
    // PR's Sandbox probe does): a second hello, no load. The first helper still answers.
    it("a second hello (the helper re-run in the same document) keeps the first nonce", () => {
      vi.useFakeTimers();
      renderHtml();
      const frame = showPreview();
      const { send } = pingTo(frame);
      post(frame.contentWindow, hello("nonce-a"));
      fireEvent.load(frame);
      post(frame.contentWindow, hello("nonce-b"));
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(frameOf()).toBe(frame);
      fireEvent.load(frame);
      const n = pingedN(send);
      post(frame.contentWindow, { type: "purr-artifact-pong", n, nonce: "nonce-b" });
      post(frame.contentWindow, { type: "purr-artifact-pong", n, nonce: "nonce-a" });
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(frameOf()).toBe(frame);
    });

    it("Reload starts afresh: the new document's hello is its first", () => {
      vi.useFakeTimers();
      renderHtml();
      const frame = showPreview();
      post(frame.contentWindow, hello("nonce-a"));
      fireEvent.load(frame);
      fireEvent.load(frame);
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      fireEvent.click(screen.getByRole("button", { name: "Reload" }));
      const fresh = frameOf();
      const fresher = pingTo(fresh);
      post(fresh.contentWindow, hello("nonce-b"));
      fireEvent.load(fresh);
      expect(frameOf()).toBe(fresh);
      // The fresh document's nonce is the one that answers: the old one was cleared.
      fireEvent.load(fresh);
      const n = pingedN(fresher.send);
      post(fresh.contentWindow, { type: "purr-artifact-pong", n, nonce: "nonce-b" });
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(frameOf()).toBe(fresh);
      expect(screen.queryByText("This artifact tried to navigate away")).toBeNull();
    });
  });

  it("a new token (a new incarnation) is a new frame with a new load count", () => {
    const view = renderHtml();
    const frame = showPreview();
    fireEvent.load(frame);
    view.rerender(
      <ArtifactHtml
        {...OPENED}
        name="Visual diff"
        source={SOURCE}
        previewToken="tok-2"
        onClose={vi.fn()}
        onReload={reloadNothing}
      />,
    );
    const next = frameOf();
    expect(next.getAttribute("src")).toBe(artifactFrameUrl(fixtureRef, "tok-2"));
    fireEvent.load(next);
    expect(screen.queryByText("This artifact tried to navigate away")).toBeNull();
    expect(frameOf()).toBe(next);
  });

  it("escape message closes the sheet first, then the reader", async () => {
    const { onClose } = renderHtml();
    showPreview();
    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    const sheet = await screen.findByRole("dialog", { name: "HTML preview: Visual diff" });
    expect(
      within(sheet).getByText(
        "If keyboard focus becomes trapped, use your browser's focus-navigation shortcut (usually F6) to leave the preview.",
      ),
    ).toBeTruthy();
    const expanded = within(sheet).getByTitle<HTMLIFrameElement>("Artifact: Visual diff");
    expect(expanded.getAttribute("sandbox")).toBe("allow-scripts");
    expect(expanded.getAttribute("src")).toBe(artifactFrameUrl(fixtureRef, TOKEN));

    post(expanded.contentWindow, { type: "purr-artifact-escape" });
    expect(screen.queryByRole("dialog", { name: "HTML preview: Visual diff" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // The inline frame is back (reloaded) once the sheet has closed.
    post(frameOf().contentWindow, { type: "purr-artifact-escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("while expanded only the sheet's frame runs; the inline view says where it is", async () => {
    renderHtml();
    showPreview();
    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    const sheet = await screen.findByRole("dialog", { name: "HTML preview: Visual diff" });
    expect(sheet.getAttribute("data-variant")).toBe("large");
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(within(sheet).getByTitle("Artifact: Visual diff")).toBeTruthy();
    expect(screen.getByText("Showing in the expanded preview")).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    expect(screen.queryByText("Showing in the expanded preview")).toBeNull();
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(frameOf()).toBeTruthy();
  });

  it("the expanded frame's external link shows the strip in the sheet", async () => {
    renderHtml();
    showPreview();
    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    const sheet = await screen.findByRole("dialog", { name: "HTML preview: Visual diff" });
    const expanded = within(sheet).getByTitle<HTMLIFrameElement>("Artifact: Visual diff");
    post(expanded.contentWindow, link("https://example.com/x"));
    expect(within(sheet).getByText("https://example.com/x")).toBeTruthy();
  });

  it("a source over 64 KiB renders plain, without highlighting", () => {
    const requested: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        requested.push(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return Promise.reject(new Error("offline"));
      }),
    );
    const big = `<p>${"x".repeat(MAX_HIGHLIGHT_SNIPPET_CHARS)}</p>`;
    renderHtml({ source: big });
    const pre = screen.getByText(big).closest("pre");
    if (pre === null) throw new Error("no source pre");
    expect(pre.hasAttribute("data-highlighted")).toBe(false);
    expect(requested.filter((url) => url.includes("/highlight/"))).toEqual([]);
  });

  it("a source within 64 KiB is highlighted as HTML", async () => {
    const source = "<h1>Visual diff";
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(authKey(), makeAuth());
    client.setQueryData(
      highlightSnippetKey(`${prApiPath(fixtureRef)}/highlight/snippets`, "html", source),
      {
        status: "ok",
        lines: ['<span class="hl-tag">&lt;h1&gt;</span>Visual diff'],
      },
    );
    renderWithData(
      <ArtifactHtml
        {...OPENED}
        name="Visual diff"
        source={source}
        previewToken={TOKEN}
        onClose={vi.fn()}
        onReload={reloadNothing}
      />,
      { client },
    );
    const pre = await screen.findByText(
      (_, element) => element?.getAttribute("data-highlighted") === "",
    );
    expect(pre.textContent).toBe(source);
    expect(pre.querySelector("[class]")?.textContent).toBe("<h1>");
  });

  // Item 4: Source wore bare monospace text. It now sits in the markup rendered Markdown gives a
  // fenced block (`.comment-body pre > code`, prose.css), so it shares that surface rather than a
  // copy of its values. `comment-body` is the global prose class, not a generated one.
  it.each([
    ["plain", `<p>${"x".repeat(MAX_HIGHLIGHT_SNIPPET_CHARS)}</p>`, false],
    ["highlighted", "<h1>Visual diff", true],
  ])("the %s source wears the fenced code block's surface", async (_kind, source, highlighted) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(authKey(), makeAuth());
    client.setQueryData(
      highlightSnippetKey(`${prApiPath(fixtureRef)}/highlight/snippets`, "html", source),
      { status: "ok", lines: ['<span class="hl-tag">&lt;h1&gt;</span>Visual diff'] },
    );
    renderWithData(
      <ArtifactHtml
        {...OPENED}
        name="Visual diff"
        source={source}
        previewToken={TOKEN}
        onClose={vi.fn()}
        onReload={reloadNothing}
      />,
      { client },
    );
    const pre = await screen.findByText(
      (_, element) =>
        element?.tagName === "PRE" && element.hasAttribute("data-highlighted") === highlighted,
    );
    expect(pre.parentElement?.classList.contains("comment-body")).toBe(true);
    expect(pre.children).toHaveLength(1);
    expect(pre.firstElementChild?.tagName).toBe("CODE");
    expect(pre.firstElementChild?.textContent).toBe(source);
  });

  it("empty html source shows the empty notice in Source", () => {
    renderHtml({ source: "  \n\t" });
    expect(screen.getByText("This artifact is empty.")).toBeTruthy();
  });

  it("the frame's color-scheme follows purr's theme without remounting", () => {
    renderHtml();
    const frame = showPreview();
    expect(frame.style.colorScheme).toBe("light");
    act(() => useTheme.setState({ effective: "dark" }));
    expect(frame.style.colorScheme).toBe("dark");
    expect(frameOf()).toBe(frame);
  });

  describe("the backdrop behind the frame (Chrome's, in every engine)", () => {
    const report = (frame: HTMLIFrameElement, scheme: string, prefersDark: boolean): void =>
      post(frame.contentWindow, { type: "purr-artifact-scheme", scheme, prefersDark });
    const backdropOf = (frame: HTMLIFrameElement): string | null =>
      frame.getAttribute("data-frame-backdrop");

    it("before any report the document counts as light: a light backdrop in dark purr only", () => {
      useTheme.setState({ effective: "dark" });
      renderHtml();
      const frame = showPreview();
      expect(backdropOf(frame)).toBe("light");
      act(() => useTheme.setState({ effective: "light" }));
      expect(backdropOf(frame)).toBeNull();
      expect(frameOf()).toBe(frame);
    });

    // [declared scheme, frame prefers dark, purr's theme, backdrop]
    const pairings: [string, boolean, "light" | "dark", string | null][] = [
      ["normal", false, "dark", "light"],
      ["normal", true, "dark", "light"],
      ["normal", false, "light", null],
      ["light only", true, "dark", "light"],
      ["light dark", true, "dark", null],
      ["dark light", true, "dark", null],
      // WebKitGTK: the frame follows the OS, so a dark-capable document can be light in dark purr.
      ["light dark", false, "dark", "light"],
      ["light dark", false, "light", null],
      // ...and dark in light purr: Chrome paints the dark Canvas behind it.
      ["light dark", true, "light", "dark"],
      ["dark", false, "dark", null],
      ["dark", false, "light", "dark"],
      ["dark only", true, "light", "dark"],
      ["garbage", true, "dark", "light"],
    ];
    for (const [scheme, prefersDark, theme, backdrop] of pairings) {
      it(`"${scheme}", prefers ${prefersDark ? "dark" : "light"}, purr ${theme}: ${String(backdrop)}`, () => {
        useTheme.setState({ effective: theme });
        renderHtml();
        const frame = showPreview();
        report(frame, scheme, prefersDark);
        expect(backdropOf(frame)).toBe(backdrop);
      });
    }

    it("follows new reports and purr's theme without remounting", () => {
      useTheme.setState({ effective: "dark" });
      const { onClose } = renderHtml();
      const frame = showPreview();
      report(frame, "light dark", true);
      expect(backdropOf(frame)).toBeNull();
      act(() => useTheme.setState({ effective: "light" }));
      expect(backdropOf(frame)).toBe("dark");
      report(frame, "light dark", false);
      expect(backdropOf(frame)).toBeNull();
      act(() => useTheme.setState({ effective: "dark" }));
      expect(backdropOf(frame)).toBe("light");
      expect(frameOf()).toBe(frame);
      // A report is no link and no Escape: nothing shows, opens, navigates or closes.
      expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
      expect(followCommentLinkTarget).not.toHaveBeenCalled();
      expect(openInBrowser).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("ignores another window's report and a malformed one", () => {
      useTheme.setState({ effective: "dark" });
      renderHtml();
      const frame = showPreview();
      post(null, { type: "purr-artifact-scheme", scheme: "dark", prefersDark: true });
      post(window, { type: "purr-artifact-scheme", scheme: "dark", prefersDark: true });
      post(frame.contentWindow, { type: "purr-artifact-scheme", scheme: "dark" });
      expect(backdropOf(frame)).toBe("light");
    });

    it("a new frame starts again from the light default", () => {
      useTheme.setState({ effective: "dark" });
      const view = renderHtml();
      report(showPreview(), "dark", false);
      expect(backdropOf(frameOf())).toBeNull();
      view.rerender(
        <ArtifactHtml
          {...OPENED}
          name="Visual diff"
          source={SOURCE}
          previewToken="tok-2"
          onClose={vi.fn()}
          onReload={reloadNothing}
        />,
      );
      expect(backdropOf(frameOf())).toBe("light");
    });

    it("Reload after navigating away starts again from the light default", () => {
      useTheme.setState({ effective: "dark" });
      renderHtml();
      const frame = showPreview();
      report(frame, "dark", false);
      navigateAway(frame);
      fireEvent.click(screen.getByRole("button", { name: "Reload" }));
      expect(backdropOf(frameOf())).toBe("light");
    });

    it("the expanded frame gets its own backdrop from its own reports", async () => {
      useTheme.setState({ effective: "dark" });
      renderHtml();
      report(showPreview(), "dark", false);
      fireEvent.click(screen.getByRole("button", { name: "Expand" }));
      const sheet = await screen.findByRole("dialog", { name: "HTML preview: Visual diff" });
      const expanded = within(sheet).getByTitle<HTMLIFrameElement>("Artifact: Visual diff");
      expect(backdropOf(expanded)).toBe("light");
      report(expanded, "dark only", false);
      expect(backdropOf(expanded)).toBeNull();
    });
  });
});

describe("ArtifactHtml in the reader", () => {
  const FP = "HTMLHTMLHTMLHTMLHTML01";
  const version = makeArtifactVersion({ fingerprint: FP, title: "Visual diff" });
  const row = makeArtifact({ format: "html", selected: version, newest: version });
  const content: ArtifactContentPayload = {
    key: row.key,
    fingerprint: FP,
    version: 1,
    tooLarge: false,
    format: "html",
    source: SOURCE,
    previewToken: TOKEN,
  };

  const INCARNATION = "inc-7";
  let unscope: () => void = () => {};

  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true, scope: "head", artifactPreviewByDefault: true });
    useTheme.setState({ effective: "light" });
    // The content key the reader computes carries a real incarnation, not "none".
    queryClient.clear();
    unscope = scopeFixturePrTo(INCARNATION);
  });
  afterEach(() => {
    unscope();
    queryClient.clear();
  });

  const renderReader = (onClose = vi.fn()) => {
    queryClient.setQueryData(authKey(), makeAuth());
    renderWithData(
      <ArtifactReader
        open={openArtifactOf(selectionOf(row), [row], "head")}
        payload={makeArtifactsPayload([row])}
        onClose={onClose}
        onShowNewest={vi.fn()}
      />,
      { client: queryClient, artifacts: { content: [content], incarnation: INCARNATION } },
    );
    return onClose;
  };

  it("Close is reachable while the frame has focus", async () => {
    // Close is the switcher bar's (F10), above the reader: the panel holds both.
    queryClient.setQueryData(authKey(), makeAuth());
    renderWithData(<ArtifactsPanel />, {
      client: queryClient,
      artifacts: {
        byScope: { head: makeArtifactsPayload([row]) },
        content: [content],
        incarnation: INCARNATION,
      },
    });
    const frame = await screen.findByTitle<HTMLIFrameElement>("Artifact: Visual diff");
    const reader = screen.getByRole("region", { name: "Artifacts" });
    frame.focus();
    expect(document.activeElement).toBe(frame);
    // Nothing in purr holds Tab or Shift-Tab at the frame.
    for (const shiftKey of [false, true]) {
      const tab = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      frame.dispatchEvent(tab);
      expect(tab.defaultPrevented).toBe(false);
    }
    // The parent-owned Close is in the panel's tab order, before the frame, outside it.
    const order = [...reader.querySelectorAll<HTMLElement>("*")].filter(
      (node) => node.tabIndex >= 0 && !node.hasAttribute("disabled"),
    );
    const close = screen.getByRole("button", { name: "Close artifact" });
    expect(order).toContain(close);
    expect(order.indexOf(close)).toBeLessThan(order.indexOf(frame));
    // Shift-Tab, step by step, from the frame reaches Close.
    let at = order.indexOf(frame);
    while (at > 0 && order[at] !== close) {
      at -= 1;
      order[at]?.focus();
    }
    expect(document.activeElement).toBe(close);
  });

  it("Escape in the gear's popover closes the popover, not the reader", async () => {
    const onClose = renderReader();
    fireEvent.click(await screen.findByRole("button", { name: "HTML preview settings" }));
    const dialog = await screen.findByRole("dialog", { name: "HTML preview settings" });
    fireEvent.keyDown(within(dialog).getByRole("button", { name: "Show preview by default" }), {
      key: "Escape",
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "HTML preview settings" })).toBeNull(),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Open artifact" })).toBeTruthy();
  });

  it("Expand and back keeps the reader's scroll: Preview's box stays, placeholder inside", async () => {
    renderReader();
    const frame = await screen.findByTitle<HTMLIFrameElement>("Artifact: Visual diff");
    const reader = screen.getByRole("region", { name: "Open artifact" });
    // jsdom lays nothing out, so a clamp can't be observed: the box that gives the reader its
    // extent (70vh) must stay the same node, holding the placeholder while the sheet is open.
    const box = frame.closest<HTMLElement>("[data-frame-box]");
    expect(box).not.toBeNull();
    reader.scrollTop = 120;

    fireEvent.click(screen.getByRole("button", { name: "Expand" }));
    const sheet = await screen.findByRole("dialog", { name: "HTML preview: Visual diff" });
    const placeholder = screen.getByText("Showing in the expanded preview");
    expect(placeholder.closest("[data-frame-box]")).toBe(box);
    expect(reader.contains(box)).toBe(true);
    expect(reader.scrollTop).toBe(120);

    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    const back = screen.getByTitle<HTMLIFrameElement>("Artifact: Visual diff");
    expect(back.closest("[data-frame-box]")).toBe(box);
    expect(reader.scrollTop).toBe(120);
  });

  it("Escape on the expanded sheet's own Close closes only the sheet", async () => {
    const onClose = renderReader();
    fireEvent.click(await screen.findByRole("button", { name: "Expand" }));
    const sheet = await screen.findByRole("dialog", { name: "HTML preview: Visual diff" });
    const close = within(sheet).getByRole("button", { name: "Close" });
    close.focus();
    fireEvent.keyDown(close, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "HTML preview: Visual diff" })).toBeNull(),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Open artifact" })).toBeTruthy();
  });

  /** Answers each content read with a freshly minted token (tok-2, tok-3, …); counts the reads. */
  const mintOnRead = (sameToken = false, status = 200): { reads: () => number } => {
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const fresh = url.includes("/content?");
        if (fresh) reads += 1;
        const text = JSON.stringify(
          fresh
            ? { ...content, previewToken: sameToken ? TOKEN : `tok-${reads + 1}` }
            : { error: `unexpected ${url}` },
        );
        const response = new Response(text, {
          status: fresh ? status : 404,
          headers: { "content-type": "application/json", "x-purr-incarnation": INCARNATION },
        });
        response.json = () => Promise.resolve(JSON.parse(text));
        return Promise.resolve(response);
      }),
    );
    return { reads: () => reads };
  };
  const EXPIRED = { type: "purr-artifact-expired" };
  const frameSrc = (): string | null =>
    screen.queryByTitle<HTMLIFrameElement>("Artifact: Visual diff")?.getAttribute("src") ?? null;

  it("an expired preview offers Reload, which reads the content again and frames its new token", async () => {
    const { reads } = mintOnRead();
    renderReader();
    const frame = await screen.findByTitle<HTMLIFrameElement>("Artifact: Visual diff");
    expect(frameSrc()).toBe(artifactFrameUrl(fixtureRef, TOKEN));
    // The version left the server's store: the frame's expired page says so.
    post(frame.contentWindow, EXPIRED);
    expect(screen.getByText("This preview expired")).toBeTruthy();
    expect(frameSrc()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(frameSrc()).toBe(artifactFrameUrl(fixtureRef, "tok-2")));
    expect(reads()).toBe(1);
    expect(screen.queryByText("This preview expired")).toBeNull();
  });

  it("a Reload whose read answers the same token (minted from the version) still frames it anew", async () => {
    const { reads } = mintOnRead(true);
    renderReader();
    const before = await screen.findByTitle<HTMLIFrameElement>("Artifact: Visual diff");
    post(before.contentWindow, EXPIRED);
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(frameSrc()).toBe(artifactFrameUrl(fixtureRef, TOKEN)));
    expect(screen.getByTitle("Artifact: Visual diff")).not.toBe(before);
    expect(reads()).toBe(1);
    expect(screen.queryByText("This preview expired")).toBeNull();
  });

  it("a Reload whose read fails counts for nothing: Reload is offered again", async () => {
    // A refusal, not retried (a 5xx is retried with backoff first).
    const { reads } = mintOnRead(false, 400);
    renderReader();
    const frame = await screen.findByTitle<HTMLIFrameElement>("Artifact: Visual diff");
    post(frame.contentWindow, EXPIRED);
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Reload" }).hasAttribute("disabled")).toBe(false),
    );
    expect(reads()).toBeGreaterThan(0);
    expect(screen.getByText("This preview expired")).toBeTruthy();
    expect(screen.queryByText("The preview isn't available for this version")).toBeNull();
  });

  it("a reloaded preview that loaded live gets Reload again when it expires later", async () => {
    const { reads } = mintOnRead();
    renderReader();
    post(
      (await screen.findByTitle<HTMLIFrameElement>("Artifact: Visual diff")).contentWindow,
      EXPIRED,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(frameSrc()).toBe(artifactFrameUrl(fixtureRef, "tok-2")));
    // The real page loaded: its helper reports the document's scheme (the expired page has none).
    const live = screen.getByTitle<HTMLIFrameElement>("Artifact: Visual diff");
    post(live.contentWindow, {
      type: "purr-artifact-scheme",
      scheme: "normal",
      metas: [],
      prefersDark: false,
    });
    // Evicted again, hours later: that is not the loop, so Reload is offered again.
    post(live.contentWindow, EXPIRED);
    expect(screen.queryByText("The preview isn't available for this version")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(frameSrc()).toBe(artifactFrameUrl(fixtureRef, "tok-3")));
    expect(reads()).toBe(2);
  });

  it("a preview still expired after one Reload isn't offered Reload again; Source and Copy still work", async () => {
    const { reads } = mintOnRead();
    renderReader();
    post(
      (await screen.findByTitle<HTMLIFrameElement>("Artifact: Visual diff")).contentWindow,
      EXPIRED,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(frameSrc()).toBe(artifactFrameUrl(fixtureRef, "tok-2")));
    // Evicted again (its page always is): no second Reload, which would loop.
    post(screen.getByTitle<HTMLIFrameElement>("Artifact: Visual diff").contentWindow, EXPIRED);
    expect(screen.getByText("The preview isn't available for this version")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(frameSrc()).toBeNull();
    expect(reads()).toBe(1);
    // The source is the content answer's own: still shown, still copied.
    expect(screen.getByRole("button", { name: "Copy contents" }).hasAttribute("disabled")).toBe(
      false,
    );
    fireEvent.click(screen.getByRole("radio", { name: "Source" }));
    expect(document.querySelector("[data-artifact-source]")?.textContent).toContain("Visual diff");
  });

  it("the reader's Escape still closes it, and the frame's own Close is the reader's", async () => {
    const onClose = renderReader();
    const frame = await screen.findByTitle<HTMLIFrameElement>("Artifact: Visual diff");
    post(frame.contentWindow, { type: "purr-artifact-escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole("region", { name: "Open artifact" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
