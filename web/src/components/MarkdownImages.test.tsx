import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import { useMemo, useRef, type ReactElement, type ReactNode } from "react";
import type {
  AssetUrlDisposition,
  CheckAnnotationsPayload,
  ChecksRollupPayload,
} from "@purr/api-types";
import { IMAGE_KEY_ATTR } from "../lib/heldImage.ts";
import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";
import { ReadScopeProvider } from "../lib/readScope.tsx";
import { queryClient } from "../queryClient.ts";
import type { BlockImages } from "../queries/assetUrls.ts";
import { authKey } from "../queries/keys.ts";
import {
  fixtureRef,
  makeAuth,
  makeCheckStatus,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { ChecksIndicator } from "./ChecksIndicator.tsx";
import { CommentBody } from "./DiffPane.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMarkdownImages } from "./MarkdownImages.tsx";
import { SuggestionBody } from "./SuggestionDiff.tsx";

const HELD = "https://tracker.example/p.gif";
const ATTACHMENT = "https://github.com/user-attachments/assets/a";

const byKind = (url: string): AssetUrlDisposition => {
  if (url.startsWith("https://github.com/user-attachments/")) {
    return { kind: "minted", url: `/api/pr/L1/asset/${encodeURIComponent(url.slice(-4))}` };
  }
  // As the server: a URL carrying userinfo is blocked.
  if (new URL(url).username !== "") return { kind: "blocked" };
  if (new URL(url).hostname === "tracker.example") return { kind: "held", host: "tracker.example" };
  return { kind: "direct" };
};

/** Answers `asset-urls` by URL (or with `status` when given); counts the requests. */
const server = (status = 200): { asked: () => number } => {
  let asked = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!path.endsWith("/asset-urls")) {
        return Promise.resolve(new Response("{}", { status: 404 }));
      }
      asked++;
      if (status !== 200) return Promise.resolve(new Response("{}", { status }));
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        urls: string[];
      };
      const text = JSON.stringify({ urls: body.urls.map(byKind) });
      const response = new Response(text, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      response.json = () => Promise.resolve(JSON.parse(text));
      return Promise.resolve(response);
    }),
  );
  return { asked: () => asked };
};

const freshClient = (): QueryClient => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(authKey(), makeAuth());
  return client;
};

/** Judged with no account: every surface asks, with no incarnation to wait for. */
const global = (node: ReactNode): ReactElement => (
  <ReadScopeProvider scope={GLOBAL_READ_SCOPE}>{node}</ReadScopeProvider>
);

const loadButton = (): HTMLElement => screen.getByRole("button", { name: "Load" });

beforeEach(() => {
  resetUi({ pr: fixtureRef, routeSettled: true });
});
afterEach(() => {
  queryClient.clear();
});

describe("held images on every surface", () => {
  it("each surface shows 'Image from tracker.example' with Load", async () => {
    server();
    const rollup: ChecksRollupPayload = {
      overall: "failure",
      checks: [makeCheckStatus({ name: "build", checkKey: "build", conclusion: "FAILURE" })],
    };
    const annotationsData: CheckAnnotationsPayload = {
      scope: "head",
      view: "head0000",
      head: "head0000",
      items: [],
      runs: [
        {
          checkKey: "build",
          checkName: "build",
          workflowName: null,
          checkUrl: null,
          conclusion: "FAILURE",
          title: "Failed",
          summary: `![t](${HELD})`,
          text: null,
          annotationCount: 0,
        },
      ],
      truncated: [],
      loading: false,
    };
    const Editor = (): ReactNode => <MarkdownEditor defaultValue={`![t](${HELD})`} />;
    const surfaces: [string, ReactNode, () => void][] = [
      [
        "comment",
        <CommentBody source="published" text={`![t](${HELD})`} incarnation={null} />,
        () => {},
      ],
      [
        "suggestion prose",
        <SuggestionBody
          source="published"
          incarnation={null}
          text={`![t](${HELD})\n\`\`\`suggestion\nz\n\`\`\``}
          anchor={{ lines: ["y"], firstLine: 1 }}
        />,
        () => {},
      ],
      [
        "check run details",
        <ChecksIndicator rollup={rollup} annotationsData={annotationsData} />,
        () => fireEvent.mouseEnter(document.querySelector("[data-checks-chip]")!),
      ],
      [
        "editor preview",
        <Editor />,
        () => fireEvent.click(screen.getByRole("button", { name: "Preview" })),
      ],
    ];
    for (const [name, node, open] of surfaces) {
      const view = renderWithData(global(node), { client: freshClient() });
      open();
      await waitFor(() =>
        expect(screen.getByText("Image from tracker.example"), name).toBeTruthy(),
      );
      expect(loadButton(), name).toBeTruthy();
      view.unmount();
    }
  });

  it("Load inside a link doesn't navigate", async () => {
    server();
    const outer = vi.fn();
    renderWithData(
      global(
        // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- a spy
        <div onClick={outer}>
          <CommentBody
            source="published"
            text={`[![x](${HELD})](https://elsewhere.example)`}
            incarnation={null}
          />
        </div>,
      ),
      { client: freshClient() },
    );
    const anchorClicks = vi.fn();
    await waitFor(() => expect(loadButton()).toBeTruthy());
    document.querySelector("a")?.addEventListener("click", (e) => anchorClicks(e.defaultPrevented));
    const notPrevented = fireEvent.click(loadButton());
    expect(notPrevented).toBe(false);
    expect(outer).not.toHaveBeenCalled();
    // The anchor sees the click only as one whose navigation is already cancelled.
    for (const [prevented] of anchorClicks.mock.calls) expect(prevented).toBe(true);
  });

  it("Load replaces the notice with the image", async () => {
    server();
    renderWithData(
      global(<CommentBody source="published" text={`![t](${HELD})`} incarnation={null} />),
      {
        client: freshClient(),
      },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Load" }));
    await waitFor(() => expect(document.querySelector("img")?.getAttribute("src")).toBe(HELD));
    expect(screen.queryByText("Image from tracker.example")).toBeNull();
    expect(document.querySelector("img")?.hidden).toBe(false);
  });

  it.each([
    [
      "a blocked source",
      `<img alt="t" src="https://user@tracker.example/x.png" srcset="${HELD} 2x">`,
    ],
    [
      "a blocked Markdown fallback",
      `<picture><source srcset="${HELD}">![t](https://user@tracker.example/x.png)</picture>`,
    ],
  ])("offers the held candidate beside %s, and loads it", async (_what, text) => {
    server();
    renderWithData(global(<CommentBody source="published" text={text} incarnation={null} />), {
      client: freshClient(),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Load" }));
    await waitFor(() =>
      expect(document.querySelector(`[srcset^="${HELD}"], img[src="${HELD}"]`)).not.toBeNull(),
    );
    expect(document.querySelectorAll("img[src*='user@'], [srcset*='user@']")).toHaveLength(0);
  });

  it("a failed dispositions request shows Retry, and Retry asks again", async () => {
    const net = server(403);
    renderWithData(
      global(<CommentBody source="published" text={`![t](${HELD})`} incarnation={null} />),
      {
        client: freshClient(),
      },
    );
    expect(await screen.findByText("Image unavailable")).toBeTruthy();
    const before = net.asked();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(net.asked()).toBe(before + 1));
  });

  it("a broken minted image in a suggestion's prose re-mints once, then shows the failure box", async () => {
    server();
    renderWithData(
      <SuggestionBody
        source="published"
        incarnation="i1"
        text={`![shot](${ATTACHMENT})\n\`\`\`suggestion\nz\n\`\`\``}
        anchor={{ lines: ["y"], firstLine: 1 }}
      />,
      { client: freshClient() },
    );
    const img = (): HTMLImageElement | null =>
      document.querySelector("[data-suggestion-prose] img");
    await waitFor(() => expect(img()?.getAttribute("src")).toMatch(/^\/api\/pr\/L1\/asset/));
    const first = img()!;
    fireEvent.error(first);
    await waitFor(() => expect(img()).not.toBe(first));
    expect(screen.queryByText(/Failed to load image/)).toBeNull();
    fireEvent.error(img()!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByText(/Failed to load image "shot"/)).toBeTruthy();
  });
});

describe("useMarkdownImages", () => {
  const NONE: BlockImages = {
    byKey: new Map(),
    load: () => {},
    retryDispositions: () => {},
    fallbackOf: () => null,
  };
  const Host = ({ html }: { html: string }): ReactNode => {
    const ref = useRef<HTMLDivElement | null>(null);
    const notices = useMarkdownImages(ref, html, { images: NONE, retryImage: () => false });
    return (
      <>
        {/* oxlint-disable-next-line react/no-danger -- fixed markup under test */}
        <div ref={ref} dangerouslySetInnerHTML={{ __html: html }} />
        {notices}
      </>
    );
  };

  it("an unknown key gets no notice", () => {
    render(<Host html={`<img ${IMAGE_KEY_ATTR}="0123456789abcdef" alt="x">`} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText(/Image from|Image unavailable/)).toBeNull();
  });
});

describe("useMarkdownImages ownership", () => {
  const KEY = "0123456789abcdef";
  /** A held image's mark: its own key, then the key its Load offers. */
  const MARK = `fedcba9876543210 ${KEY}`;
  const images = (load: (key: string) => void = () => {}): BlockImages => ({
    byKey: new Map([[KEY, { url: HELD, host: "tracker.example" }]]),
    load,
    retryDispositions: () => {},
    fallbackOf: () => null,
  });
  const Region = ({
    html,
    blockImages,
    retryImage = () => false,
    children,
  }: {
    html: string;
    blockImages: BlockImages;
    retryImage?: (src: string) => boolean;
    children?: ReactNode;
  }): ReactNode => {
    // The region's container holds its HTML and anything nested in it (as the rendered diff's
    // wrapper holds threads).
    const ref = useRef<HTMLElement | null>(null);
    // Memoized as every surface does: React re-sets the HTML whenever this object changes.
    const inner = useMemo(() => ({ __html: html }), [html]);
    const notices = useMarkdownImages(ref, inner, { images: blockImages, retryImage });
    return (
      <section ref={ref}>
        {/* oxlint-disable-next-line react/no-danger -- fixed markup under test */}
        <div dangerouslySetInnerHTML={inner} />
        {notices}
        {children}
      </section>
    );
  };

  it("re-installs a notice when its HTML is replaced", () => {
    const one = `<p>one</p><img ${IMAGE_KEY_ATTR}="${MARK}" alt="a">`;
    const two = `<p>two</p><img ${IMAGE_KEY_ATTR}="${MARK}" alt="a">`;
    const blockImages = images();
    const view = render(<Region html={one} blockImages={blockImages} />);
    expect(screen.getAllByRole("button", { name: "Load" })).toHaveLength(1);
    view.rerender(<Region html={two} blockImages={blockImages} />);
    expect(screen.getAllByRole("button", { name: "Load" })).toHaveLength(1);
    expect(document.querySelector("img")?.hidden).toBe(true);
  });

  it("an outer region leaves a nested region's images to it", () => {
    const outerRetry = vi.fn(() => false);
    const innerRetry = vi.fn(() => false);
    const innerLoad = vi.fn();
    const outerLoad = vi.fn();
    const outerHtml = "<p>file</p>";
    const outerImages = images(outerLoad);
    const innerImages = images(innerLoad);
    const view = render(
      <Region html={outerHtml} blockImages={outerImages} retryImage={outerRetry} />,
    );
    // A comment rendered inside the outer region's container (as the rendered diff's rows hold
    // threads): its own block, with the same URL.
    const Inner = (): ReactNode => (
      <Region
        html={`<img ${IMAGE_KEY_ATTR}="${MARK}" alt="c"><img class="comment-image" src="/x.png" alt="m">`}
        blockImages={innerImages}
        retryImage={innerRetry}
      />
    );
    view.rerender(
      <Region html={outerHtml} blockImages={outerImages} retryImage={outerRetry}>
        <Inner />
      </Region>,
    );
    const loads = screen.getAllByRole("button", { name: "Load" });
    expect(loads).toHaveLength(1);
    fireEvent.click(loads[0]!);
    expect(innerLoad).toHaveBeenCalledTimes(1);
    expect(outerLoad).not.toHaveBeenCalled();
    fireEvent.error(screen.getByAltText("m"));
    expect(innerRetry).toHaveBeenCalledTimes(1);
    expect(outerRetry).not.toHaveBeenCalled();
  });
});
