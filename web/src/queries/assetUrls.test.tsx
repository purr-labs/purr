// Images in a PR's content are loaded only as the server answers each one, minted under the
// incarnation of the content they came with: nothing is loaded before that answer, a legacy
// proxy URL is never loaded, and a failed minted image is asked for once more.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import type { AssetUrlDisposition } from "@purr/api-types";
import { escapeRegexLiteral } from "@purr/symbols";
import { CommentBody } from "../components/DiffPane.tsx";
import { MarkdownEditor } from "../components/MarkdownEditor.tsx";
import {
  IMAGE_KEY_ATTR,
  offeredKeyOf,
  imageKeyOf,
  imageKeyOfCandidates,
  isHeldImage,
  type ResolvedImage,
} from "../lib/heldImage.ts";
import { ReadScopeProvider } from "../lib/readScope.tsx";
import { GLOBAL_READ_SCOPE, prReadScope } from "../lib/prRef.ts";
import { markdown, markdownFile } from "../markdown.ts";
import { fixtureRef, makeAuth, renderWithData, resetUi } from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";
import { resetAccountRevisionForTests, setAccountRevision } from "../api.ts";
import { actingKey, adoptActing, installPrScope } from "./acting.ts";
import { assetUrlsQuery, useMintedRender } from "./assetUrls.ts";
import { authKey, resolvePrKey } from "./keys.ts";

/** An image's key from its candidate URLs as written, in order (as the renderer computes it). */
const imageKeyOfUrls = (urls: readonly string[]): string =>
  imageKeyOfCandidates(urls.map(imageKeyOf));
/** The key of the URL an image's Load offers, or null when it offers none. */
const offered = (img: Element | null | undefined): string | null =>
  offeredKeyOf(img?.getAttribute(IMAGE_KEY_ATTR) ?? "");

const ATTACHMENT = "https://github.com/user-attachments/assets/a";
const EXTERNAL = "https://example.com/b.png";
const LEGACY = "/api/asset-proxy?url=https%3A%2F%2Fgithub.com%2Fuser-attachments%2Fassets%2Fx";

interface Minting {
  path: string;
  incarnation: string;
  urls: string[];
  source?: string;
}

/**
 * Answers `asset-urls` by URL; records every request, mints included. Each mint is told apart
 * (`?n=`) unless `deterministic`, which signs as the server does: a re-mint under the same
 * binding answers the same URL.
 */
const server = (
  dispose: (url: string) => AssetUrlDisposition,
  { deterministic = false }: { deterministic?: boolean } = {},
) => {
  const requests: string[] = [];
  const mints: Minting[] = [];
  /** The account each judging request named. */
  const accounts: (string | null)[] = [];
  let minted = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push(path);
      if (path.endsWith("/asset-urls")) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          incarnation: string;
          urls: string[];
          source?: string;
        };
        mints.push({ path, ...body });
        accounts.push(new Headers(init?.headers).get("x-purr-account"));
        minted++;
        const urls = body.urls.map((url) => {
          const answer = dispose(url);
          return answer.kind === "minted" && !deterministic
            ? { ...answer, url: `${answer.url}?n=${minted}` }
            : answer;
        });
        const text = JSON.stringify({ urls });
        const response = new Response(text, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
        response.json = () => Promise.resolve(JSON.parse(text));
        return Promise.resolve(response);
      }
      return Promise.resolve(new Response("{}", { status: 404 }));
    }),
  );
  return { requests, mints, accounts };
};

const byKind = (url: string): AssetUrlDisposition => {
  if (url.startsWith("https://github.com/user-attachments/")) {
    return { kind: "minted", url: `/api/pr/L1/asset/${encodeURIComponent(url.slice(-4))}` };
  }
  if (new URL(url).origin === window.location.origin) return { kind: "blocked" };
  if (new URL(url).hostname === "tracker.example") return { kind: "held", host: "tracker.example" };
  return { kind: "direct" };
};

const freshClient = (): QueryClient => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(authKey(), makeAuth());
  return client;
};

/** The server has read `locator`: a GitHub PR, which needs an account. */
const resolvedGitHubPr = (locator: string): void => {
  queryClient.setQueryData(resolvePrKey("locator", locator), {
    ref: { locator, repoPath: "o/r", repoName: "r", repoOwner: "o", number: 1, needsAccount: true },
  });
};

const images = (): HTMLImageElement[] => [...document.querySelectorAll("img")];

beforeEach(() => {
  resetUi({ pr: fixtureRef, routeSettled: true });
});
afterEach(() => {
  queryClient.clear();
  resetAccountRevisionForTests();
});

describe("the markdown renderer offers every image to the resolver", () => {
  it("visits every srcset candidate, even after one it answered null for", () => {
    const seen: string[] = [];
    markdown(
      `<picture><source srcset="${ATTACHMENT} 1x, ${EXTERNAL} 2x"><img src="${ATTACHMENT}" alt="p"></picture>`,
      undefined,
      (url) => {
        seen.push(url);
        return null;
      },
    );
    expect(seen).toContain(EXTERNAL);
  });

  it("gives a file's absolute images to the caller's resolver", () => {
    const seen: string[] = [];
    const { html } = markdownFile(`![a](${ATTACHMENT})`, {
      filePath: "README.md",
      resolveImageUrl: (url) => {
        seen.push(url);
        return null;
      },
    });
    expect(seen).toEqual([ATTACHMENT]);
    expect(html).not.toContain(ATTACHMENT);
  });
});

describe("a comment's images", () => {
  it("load only as the server answers them, minted under the comment's incarnation", async () => {
    const net = server(byKind);
    renderWithData(
      <CommentBody
        source="published"
        text={`![a](${ATTACHMENT}) ![b](${EXTERNAL}) ![c](${LEGACY})`}
        incarnation="i1"
      />,
      { client: freshClient() },
    );
    // The first render sets no source at all.
    expect(images().map((img) => img.hasAttribute("src"))).toEqual([false, false, false]);
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toMatch(/^\/api\/pr\/L1\/asset/));
    expect(images()[1]?.getAttribute("src")).toBe(EXTERNAL);
    // The authored legacy proxy URL is purr's own origin: blocked, never loaded.
    expect(images()[2]?.hasAttribute("src")).toBe(false);
    expect(net.mints).toEqual([
      {
        path: "/api/pr/L1/asset-urls",
        incarnation: "i1",
        urls: [ATTACHMENT, EXTERNAL, `${window.location.origin}${LEGACY}`],
        source: "published",
      },
    ]);
    expect(net.requests.some((path) => path.includes("/api/asset-proxy"))).toBe(false);
  });

  it("sets no source on a picture's sources until every candidate is minted", async () => {
    const dark = `${ATTACHMENT}-dark`;
    const light = `${ATTACHMENT}-lite`;
    const net = server(byKind);
    renderWithData(
      <CommentBody
        source="published"
        text={`<picture><source media="(prefers-color-scheme: dark)" srcset="${EXTERNAL} 1x, ${dark} 2x"><source media="(prefers-color-scheme: light)" srcset="${light}"><img src="${light}" alt="logo"></picture>`}
        incarnation="i1"
      />,
      { client: freshClient() },
    );
    const sources = () => [...document.querySelectorAll("source")];
    expect(sources().map((s) => s.hasAttribute("srcset"))).toEqual([false, false]);
    expect(images()[0]?.hasAttribute("src")).toBe(false);
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toMatch(/^\/api\/pr\/L1\/asset/));
    expect(sources()[0]?.getAttribute("srcset")).toMatch(
      new RegExp(`^${escapeRegexLiteral(EXTERNAL)} 1x, /api/pr/L1/asset/.+ 2x$`),
    );
    expect(sources()[1]?.getAttribute("srcset")).toMatch(/^\/api\/pr\/L1\/asset\//);
    expect(net.mints[0]?.urls).toEqual([EXTERNAL, dark, light]);
  });

  it("keep a published comment's images through an unconfirmed edit GitHub already has every image of", async () => {
    const CAMO = "https://tracker.example/p.png";
    const net = server(
      (url) => (url === CAMO ? { kind: "minted", url: "/api/pr/L1/asset/camo" } : byKind(url)),
      { deterministic: true },
    );
    const text = (box: string, more = ""): string => `- [${box}] done\n\n![p](${CAMO})${more}`;
    const view = renderWithData(
      <CommentBody source="published" text={text(" ")} incarnation="i1" />,
      { client: freshClient() },
    );
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toBe("/api/pr/L1/asset/camo"));
    // A ticked task: the same images, unconfirmed. They stay as they were, asked for nothing.
    view.rerender(<CommentBody source="unpublished" text={text("x")} incarnation="i1" />);
    expect(images()[0]?.getAttribute("src")).toBe("/api/pr/L1/asset/camo");
    // An edit adding an image GitHub doesn't have: the block is asked for as unpublished.
    const added = " ![q](https://tracker.example/q.png)";
    view.rerender(<CommentBody source="unpublished" text={text("x", added)} incarnation="i1" />);
    await waitFor(() => expect(net.mints).toHaveLength(2));
    expect(net.mints.map((m) => m.source)).toEqual(["published", "unpublished"]);
  });

  it("read under another incarnation mints again under it", async () => {
    const net = server(byKind);
    const client = freshClient();
    const view = renderWithData(
      <CommentBody source="published" text={`![a](${ATTACHMENT})`} incarnation="i1" />,
      {
        client,
      },
    );
    await waitFor(() => expect(net.mints).toHaveLength(1));
    view.rerender(<CommentBody source="published" text={`![a](${ATTACHMENT})`} incarnation="i2" />);
    await waitFor(() => expect(net.mints.map((m) => m.incarnation)).toEqual(["i1", "i2"]));
  });

  it("of a change no account serves are judged too, and never minted", async () => {
    const net = server((url) => (url === EXTERNAL ? { kind: "direct" } : { kind: "blocked" }));
    renderWithData(
      <CommentBody
        source="published"
        text={`![b](${EXTERNAL}) ![c](${LEGACY})`}
        incarnation={null}
      />,
      {
        client: freshClient(),
      },
    );
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toBe(EXTERNAL));
    expect(images()[1]?.hasAttribute("src")).toBe(false);
    expect(net.mints[0]?.incarnation).toBe("");
  });

  it("on a surface that reads for no change are judged with no account, never minted", async () => {
    // The window holds an account, which this judge is never told.
    await setAccountRevision("rev-default");
    const net = server((url) => (url === EXTERNAL ? { kind: "direct" } : { kind: "blocked" }));
    renderWithData(
      <ReadScopeProvider scope={GLOBAL_READ_SCOPE}>
        <CommentBody
          source="published"
          text={`![b](${EXTERNAL}) ![a](${ATTACHMENT})`}
          incarnation={null}
        />
      </ReadScopeProvider>,
      { client: freshClient() },
    );
    expect(images().map((img) => img.hasAttribute("src"))).toEqual([false, false]);
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toBe(EXTERNAL));
    // An attachment is read only through a change: with none, it stays unloaded.
    expect(images()[1]?.hasAttribute("src")).toBe(false);
    expect(net.mints).toEqual([{ path: "/api/asset-urls", urls: [EXTERNAL, ATTACHMENT] }]);
    // Judged with no account, it names none.
    expect(net.accounts).toEqual([null]);
  });

  it("are not asked for while the content's incarnation is unknown", () => {
    const net = server(byKind);
    renderWithData(
      <CommentBody source="published" text={`![a](${ATTACHMENT})`} incarnation={undefined} />,
      {
        client: freshClient(),
      },
    );
    expect(images()[0]?.hasAttribute("src")).toBe(false);
    expect(net.mints).toEqual([]);
  });

  it("read a relative image from the change's head, under the content's incarnation", () => {
    const net = server(byKind);
    renderWithData(<CommentBody source="published" text="![r](./docs/r.png)" incarnation="i1" />, {
      client: freshClient(),
    });
    expect(images()[0]?.getAttribute("src")).toBe(
      "/api/pr/L1/repo/octo/purr/raw?path=docs%2Fr.png&rev=head-sha&incarnation=i1",
    );
    expect(net.mints).toEqual([]);
  });

  it("ask for a failed minted image once more, then show it as failed", async () => {
    const net = server(byKind);
    renderWithData(
      <CommentBody source="published" text={`![shot](${ATTACHMENT})`} incarnation="i1" />,
      {
        client: freshClient(),
      },
    );
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toContain("?n=1"));
    fireEvent.error(images()[0]!);
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toContain("?n=2"));
    expect(screen.queryByText(/Failed to load image/)).toBeNull();
    fireEvent.error(images()[0]!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(net.mints).toHaveLength(2);
    expect(screen.getByText(/Failed to load image "shot"/)).toBeTruthy();
  });

  it("offer no Load for a failed camo image: it fails as on GitHub, never loaded as written", async () => {
    const TRACKER = "https://tracker.example/p.png";
    server((url) =>
      url === TRACKER ? { kind: "minted", url: "/api/pr/L1/asset/camo" } : byKind(url),
    );
    renderWithData(<CommentBody source="published" text={`![p](${TRACKER})`} incarnation="i1" />, {
      client: freshClient(),
    });
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toContain("?n=1"));
    fireEvent.error(images()[0]!);
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toContain("?n=2"));
    fireEvent.error(images()[0]!);
    await waitFor(() => expect(screen.getByText(/Failed to load image "p"/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Load" })).toBeNull();
    expect(images().some((img) => img.getAttribute("src") === TRACKER)).toBe(false);
  });

  it("load a failed minted image again once when its re-mint answers the same URL, then show it as failed", async () => {
    const net = server(byKind, { deterministic: true });
    renderWithData(
      <CommentBody source="published" text={`![shot](${ATTACHMENT})`} incarnation="i1" />,
      {
        client: freshClient(),
      },
    );
    await waitFor(() => expect(images()[0]?.hasAttribute("src")).toBe(true));
    const failed = images()[0]!;
    const src = failed.getAttribute("src");
    fireEvent.error(failed);
    await waitFor(() => expect(net.mints).toHaveLength(2));
    // The same URL again: the body's HTML is unchanged, so the image must load again in a new
    // element (an unchanged source asks the browser for nothing) rather than stay broken.
    expect(images()).toHaveLength(1);
    expect(images()[0]).not.toBe(failed);
    expect(images()[0]?.getAttribute("src")).toBe(src);
    expect(screen.queryByText(/Failed to load image/)).toBeNull();
    fireEvent.error(images()[0]!);
    expect(screen.getByText(/Failed to load image "shot"/)).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(net.mints).toHaveLength(2);
  });

  it("give each failed minted image its own re-mint: a second image failing after the first's re-mint loads again too", async () => {
    // Signing is deterministic: every re-mint answers the same URLs.
    const second = `${ATTACHMENT}-two`;
    const net = server(byKind, { deterministic: true });
    renderWithData(
      <CommentBody
        source="published"
        text={`![one](${ATTACHMENT}) ![two](${second})`}
        incarnation="i1"
      />,
      { client: freshClient() },
    );
    await waitFor(() => expect(images().every((img) => img.hasAttribute("src"))).toBe(true));
    const one = screen.getByAltText("one");
    fireEvent.error(one);
    await waitFor(() => expect(net.mints).toHaveLength(2));
    expect(screen.getByAltText("one")).not.toBe(one);
    fireEvent.error(screen.getByAltText("one"));
    expect(screen.getByText(/Failed to load image "one"/)).toBeTruthy();
    // The second image's first failure: its own retry, not refused because the first had one.
    const two = screen.getByAltText("two");
    const src = two.getAttribute("src");
    fireEvent.error(two);
    await waitFor(() => expect(net.mints).toHaveLength(3));
    expect(screen.getByAltText("two")).not.toBe(two);
    expect(screen.getByAltText("two").getAttribute("src")).toBe(src);
    expect(screen.queryByText(/Failed to load image "two"/)).toBeNull();
    fireEvent.error(screen.getByAltText("two"));
    expect(screen.getByText(/Failed to load image "two"/)).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(net.mints).toHaveLength(3);
  });

  it("give an image read under a new incarnation its own re-mint again", async () => {
    const net = server(byKind);
    const view = renderWithData(
      <CommentBody source="published" text={`![shot](${ATTACHMENT})`} incarnation="i1" />,
      {
        client: freshClient(),
      },
    );
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toContain("?n=1"));
    fireEvent.error(images()[0]!);
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toContain("?n=2"));
    view.rerender(
      <CommentBody source="published" text={`![shot](${ATTACHMENT})`} incarnation="i2" />,
    );
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toContain("?n=3"));
    fireEvent.error(images()[0]!);
    await waitFor(() => expect(images()[0]?.getAttribute("src")).toContain("?n=4"));
    expect(net.mints.map((m) => m.incarnation)).toEqual(["i1", "i1", "i2", "i2"]);
    expect(screen.queryByText(/Failed to load image/)).toBeNull();
  });

  it("keep an image's one re-mint used when the same mount renders more of its content", async () => {
    // "Show all" in a long report renders again with the same images: the dispositions query
    // is built anew under the same mint, which must not hand the image a second re-mint.
    // Signing is deterministic, as the server's: the re-mint answers the same URL.
    const net = server(byKind, { deterministic: true });
    const view = renderWithData(
      <CommentBody source="published" text={`![shot](${ATTACHMENT})`} incarnation="i1" />,
      {
        client: freshClient(),
      },
    );
    await waitFor(() => expect(images()[0]?.hasAttribute("src")).toBe(true));
    const failed = images()[0]!;
    fireEvent.error(failed);
    await waitFor(() => expect(net.mints).toHaveLength(2));
    await waitFor(() => expect(images()[0]).not.toBe(failed));
    view.rerender(
      <CommentBody
        source="published"
        text={`![shot](${ATTACHMENT})\n\nThe rest.`}
        incarnation="i1"
      />,
    );
    await waitFor(() => expect(screen.getByText("The rest.")).toBeTruthy());
    fireEvent.error(images()[0]!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(net.mints).toHaveLength(2);
    expect(screen.getByText(/Failed to load image "shot"/)).toBeTruthy();
  });

  it("load a failed minted image again only once, even before its re-mint answers", async () => {
    const net = server(byKind, { deterministic: true });
    renderWithData(
      <CommentBody source="published" text={`![shot](${ATTACHMENT})`} incarnation="i1" />,
      {
        client: freshClient(),
      },
    );
    await waitFor(() => expect(images()[0]?.hasAttribute("src")).toBe(true));
    fireEvent.error(images()[0]!);
    fireEvent.error(images()[0]!);
    expect(screen.getByText(/Failed to load image "shot"/)).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(net.mints).toHaveLength(2);
  });
});

describe("minting", () => {
  it("re-reads the PR's acting answer when the content's binding has ended", async () => {
    const uninstall = installPrScope();
    try {
      const ref = { locator: "test:L9" };
      resolvedGitHubPr(ref.locator);
      const acting = {
        identityKey: "u",
        login: "u",
        revision: "r",
        notice: null,
        choices: [],
        scopes: { repo: { key: "o/r", label: "o/r" }, owner: { key: "o", label: "o" } },
      };
      queryClient.setQueryData(actingKey(ref), adoptActing(ref, acting, "i2"));
      const calls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL) => {
          const path = typeof input === "string" ? input : input instanceof URL ? input.href : "";
          calls.push(path);
          const body = path.endsWith("/acting")
            ? JSON.stringify(acting)
            : JSON.stringify({ code: "binding-gone", error: "gone" });
          const response = new Response(body, {
            status: path.endsWith("/acting") ? 200 : 409,
            headers: {
              "content-type": "application/json",
              "x-purr-account": "r",
              "x-purr-incarnation": "i2",
            },
          });
          response.json = () => Promise.resolve(JSON.parse(body));
          return Promise.resolve(response);
        }),
      );
      await expect(
        queryClient.fetchQuery(assetUrlsQuery(ref, "i1", [ATTACHMENT], "published")),
      ).rejects.toMatchObject({ code: "binding-gone" });
      await waitFor(() => expect(calls).toContain("/api/pr/test%3AL9/acting"));
    } finally {
      uninstall();
    }
  });
});

describe("a draft's preview", () => {
  it("mints under the PR's current incarnation, from its acting answer", async () => {
    const uninstall = installPrScope();
    try {
      const other = { locator: "test:L2" };
      resolvedGitHubPr(other.locator);
      const acting = {
        identityKey: "u",
        login: "u",
        revision: "r",
        notice: null,
        choices: [],
        scopes: { repo: { key: "o/r", label: "o/r" }, owner: { key: "o", label: "o" } },
      };
      const client = freshClient();
      client.setQueryData(actingKey(other), adoptActing(other, acting, "i7"));
      const net = server(byKind);
      renderWithData(
        <ReadScopeProvider scope={prReadScope(other)}>
          <MarkdownEditor defaultValue={`![a](${ATTACHMENT})`} />
        </ReadScopeProvider>,
        { client },
      );
      fireEvent.click(screen.getByRole("button", { name: "Preview" }));
      const preview = (): HTMLImageElement | null =>
        document.querySelector("[data-md-editor-preview] img");
      expect(preview()?.hasAttribute("src")).toBe(false);
      await waitFor(() => expect(net.mints).toHaveLength(1));
      expect(net.mints[0]).toMatchObject({
        path: "/api/pr/test%3AL2/asset-urls",
        incarnation: "i7",
        // A draft is never sent to GitHub to render.
        source: "unpublished",
      });
    } finally {
      uninstall();
    }
  });
});

describe("a render is settled", () => {
  /** One resolved image as the probe shows it. */
  const shown = (r: ResolvedImage): string => (isHeldImage(r) ? "held" : (r ?? "none"));
  /** Resolves `srcs` through `useMintedRender`, showing each source and whether it settled. */
  const Probe = ({
    srcs,
    incarnation,
  }: {
    srcs: readonly string[];
    incarnation: string | null | undefined;
  }): React.ReactNode => {
    const { rendered, settled } = useMintedRender(
      (resolve) => srcs.map((src) => shown(resolve(src))).join(" "),
      [srcs.join(" ")],
      incarnation,
      "published",
    );
    return <output data-settled={String(settled)}>{rendered}</output>;
  };
  const settled = (): string | null =>
    document.querySelector("output")?.getAttribute("data-settled") ?? null;

  it("once the server has answered its judged images, blocked ones included", async () => {
    server(byKind);
    renderWithData(<Probe srcs={[ATTACHMENT, LEGACY]} incarnation="i1" />, {
      client: freshClient(),
    });
    expect(settled()).toBe("false");
    await waitFor(() => expect(settled()).toBe("true"));
    expect(screen.getByText(/\?n=1 none$/)).toBeTruthy();
  });

  it("once the request for their answer has failed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("{}", { status: 403 }))),
    );
    renderWithData(<Probe srcs={[ATTACHMENT]} incarnation="i1" />, { client: freshClient() });
    expect(settled()).toBe("false");
    await waitFor(() => expect(settled()).toBe("true"));
    // Held as unavailable: offered a Retry.
    expect(screen.getByText("held")).toBeTruthy();
  });

  it("not while the content's incarnation is unknown, judged or relative", () => {
    server(byKind);
    renderWithData(<Probe srcs={[ATTACHMENT]} incarnation={undefined} />, {
      client: freshClient(),
    });
    expect(settled()).toBe("false");
    cleanup();
    renderWithData(<Probe srcs={["./docs/r.png"]} incarnation={undefined} />, {
      client: freshClient(),
    });
    expect(settled()).toBe("false");
  });

  it("at once with only relative images or none", () => {
    renderWithData(<Probe srcs={["./docs/r.png"]} incarnation="i1" />, { client: freshClient() });
    expect(settled()).toBe("true");
    cleanup();
    renderWithData(<Probe srcs={[]} incarnation={undefined} />, { client: freshClient() });
    expect(settled()).toBe("true");
  });
});

describe("held images", () => {
  const HELD = "https://tracker.example/p.gif";
  const KEY = imageKeyOf(HELD);

  it("a held image renders source-less with its marker", async () => {
    const net = server(byKind);
    renderWithData(<CommentBody source="published" text={`![t](${HELD})`} incarnation="i1" />, {
      client: freshClient(),
    });
    await waitFor(() => expect(net.mints).toHaveLength(1));
    await waitFor(() => expect(offered(images()[0])).toBe(KEY));
    expect(images()[0]?.hasAttribute("src")).toBe(false);
  });

  /** A block rendered through `useMintedRender`, with a button that loads each held image. */
  const Block = ({
    id,
    text,
    salt = 0,
    incarnation = "i1",
  }: {
    id: string;
    text: string;
    incarnation?: string;
    /** A render dependency that is no content: a new resolver, a theme. */
    salt?: number;
  }): React.ReactNode => {
    const { rendered, images: held } = useMintedRender(
      (resolve) => markdown(text, undefined, resolve).html,
      [text, salt],
      incarnation,
      "published",
    );
    return (
      <section data-testid={id}>
        {/* oxlint-disable-next-line react/no-danger -- sanitized markdown under test */}
        <div dangerouslySetInnerHTML={{ __html: rendered }} />
        {[...held.byKey].map(([key, image]) => (
          <button key={key} type="button" onClick={() => held.load(key)}>
            {`${id} ${image.host ?? "unavailable"}`}
          </button>
        ))}
      </section>
    );
  };
  const imgIn = (id: string): HTMLImageElement | null =>
    screen.getByTestId(id).querySelector("img");

  it("load() gives that URL its source in this block only", async () => {
    server(byKind);
    renderWithData(
      <>
        <Block id="one" text={`![t](${HELD})`} />
        <Block id="two" text={`![t](${HELD})`} />
      </>,
      { client: freshClient() },
    );
    fireEvent.click(await screen.findByText("one tracker.example"));
    await waitFor(() => expect(imgIn("one")?.getAttribute("src")).toBe(HELD));
    expect(offered(imgIn("one"))).toBeNull();
    expect(imgIn("two")?.hasAttribute("src")).toBe(false);
    expect(offered(imgIn("two"))).toBe(KEY);
  });

  it("consent survives an unrelated re-render and resets on new content", async () => {
    server(byKind);
    const client = freshClient();
    const view = renderWithData(<Block id="one" text={`![t](${HELD})`} />, { client });
    fireEvent.click(await screen.findByText("one tracker.example"));
    await waitFor(() => expect(imgIn("one")?.getAttribute("src")).toBe(HELD));
    view.rerender(<Block id="one" text={`![t](${HELD})`} />);
    expect(imgIn("one")?.getAttribute("src")).toBe(HELD);
    // A new render dependency that is no content (a mention resolver, the theme) keeps it.
    view.rerender(<Block id="one" text={`![t](${HELD})`} salt={1} />);
    expect(imgIn("one")?.getAttribute("src")).toBe(HELD);
    // New content (another set of images) asks again.
    view.rerender(<Block id="one" text={`![t](${HELD}) ![u](https://tracker.example/q.gif)`} />);
    await waitFor(() => expect(offered(imgIn("one"))).toBe(KEY));
    expect(imgIn("one")?.hasAttribute("src")).toBe(false);
  });

  it("consent given up for other content does not come back with the first", async () => {
    server(byKind);
    const OTHER = "https://tracker.example/q.gif";
    const view = renderWithData(<Block id="one" text={`![t](${HELD})`} />, {
      client: freshClient(),
    });
    fireEvent.click(await screen.findByText("one tracker.example"));
    await waitFor(() => expect(imgIn("one")?.getAttribute("src")).toBe(HELD));
    view.rerender(<Block id="one" text={`![u](${OTHER})`} />);
    await waitFor(() => expect(offered(imgIn("one"))).toBe(imageKeyOf(OTHER)));
    view.rerender(<Block id="one" text={`![t](${HELD})`} />);
    await waitFor(() => expect(offered(imgIn("one"))).toBe(KEY));
    expect(imgIn("one")?.hasAttribute("src")).toBe(false);
  });

  it("consent given up for another incarnation does not come back with the first", async () => {
    server(byKind);
    const view = renderWithData(<Block id="one" text={`![t](${HELD})`} />, {
      client: freshClient(),
    });
    fireEvent.click(await screen.findByText("one tracker.example"));
    await waitFor(() => expect(imgIn("one")?.getAttribute("src")).toBe(HELD));
    view.rerender(<Block id="one" text={`![t](${HELD})`} incarnation="i2" />);
    await waitFor(() => expect(offered(imgIn("one"))).toBe(KEY));
    view.rerender(<Block id="one" text={`![t](${HELD})`} />);
    await waitFor(() => expect(offered(imgIn("one"))).toBe(KEY));
    expect(imgIn("one")?.hasAttribute("src")).toBe(false);
  });

  it("consent is for the set of images: reordering them keeps it", async () => {
    server(byKind);
    const OTHER = "https://tracker.example/q.gif";
    const view = renderWithData(<Block id="one" text={`![t](${HELD}) ![u](${OTHER})`} />, {
      client: freshClient(),
    });
    // The first button is the first image's: HELD.
    const [first] = await screen.findAllByText("one tracker.example");
    if (first === undefined) throw new Error("no Load");
    fireEvent.click(first);
    await waitFor(() =>
      expect(screen.getByTestId("one").querySelector(`img[src="${HELD}"]`)).not.toBeNull(),
    );
    view.rerender(<Block id="one" text={`![u](${OTHER}) ![t](${HELD})`} />);
    await waitFor(() =>
      expect(screen.getByTestId("one").querySelector(`img[src="${HELD}"]`)).not.toBeNull(),
    );
  });

  it("blocked images keep their keys, so two stay two, offering nothing", async () => {
    const net = server(byKind);
    const a = `${window.location.origin}/a.png`;
    const b = `${window.location.origin}/b.png`;
    renderWithData(<Block id="one" text={`![a](${a}) ![b](${b})`} />, { client: freshClient() });
    await waitFor(() => expect(net.mints).toHaveLength(1));
    // Answered: the dispositions are in (one request, and the block has rendered them).
    await new Promise((settle) => setTimeout(settle, 0));
    const marks = [...screen.getByTestId("one").querySelectorAll("img")].map((img) =>
      img.getAttribute(IMAGE_KEY_ATTR),
    );
    expect(marks).toEqual([imageKeyOfUrls([a]), imageKeyOfUrls([b])]);
    expect(screen.getByTestId("one").querySelectorAll("img[src]")).toHaveLength(0);
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("the first pass already keys each judged image by its URL as written, offering nothing", async () => {
    let answer = (): void => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const net = server(byKind);
    const stubbed = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (...args: Parameters<typeof fetch>) => {
        await answered;
        return stubbed(...args);
      }),
    );
    renderWithData(<Block id="one" text={`![t](${HELD})`} />, { client: freshClient() });
    // Unjudged: keyed by its URL as written, as it will be once answered, offering nothing yet.
    expect(imgIn("one")?.getAttribute(IMAGE_KEY_ATTR)).toBe(imageKeyOfUrls([HELD]));
    expect(offered(imgIn("one"))).toBeNull();
    expect(imgIn("one")?.hasAttribute("src")).toBe(false);
    expect(screen.queryByRole("button")).toBeNull();
    answer();
    await screen.findByText("one tracker.example");
    expect(net.mints).toHaveLength(1);
  });

  it("a failed dispositions request marks judged images unavailable", async () => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        asked.push(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        return Promise.resolve(new Response("{}", { status: 403 }));
      }),
    );
    let retry: (() => void) | null = null;
    const Failing = (): React.ReactNode => {
      const { images: held } = useMintedRender(
        (resolve) => resolve(HELD),
        [HELD],
        "i1",
        "published",
      );
      retry = held.retryDispositions;
      return <output>{[...held.byKey].map(([k, v]) => `${k}=${v.url}|${String(v.host)}`)}</output>;
    };
    renderWithData(<Failing />, { client: freshClient() });
    await waitFor(() => expect(screen.getByText(`${KEY}=${HELD}|null`)).toBeTruthy());
    const before = asked.filter((p) => p.endsWith("/asset-urls")).length;
    act(() => retry?.());
    await waitFor(() =>
      expect(asked.filter((p) => p.endsWith("/asset-urls")).length).toBe(before + 1),
    );
  });
});
