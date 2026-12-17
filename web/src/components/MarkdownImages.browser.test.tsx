// Held images in a real browser (headless Chrome over CDP), from the markup purr renders:
// - no request reaches the image's host before Load, and exactly one after;
// - an image turning from unresolved to held moves nothing (AGENTS.md §3.1), and Load moves
//   nothing above it.
// The markup is rendered here (jsdom) at each stage and loaded into Chrome with purr's own
// stylesheets; `tracker.example` resolves to a local server that counts what reaches it.

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChromeClient } from "../../../.smoke/cdp.mjs";
import { QueryClient } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { AssetUrlDisposition } from "@purr/api-types";
import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";
import { ReadScopeProvider } from "../lib/readScope.tsx";
import { authKey } from "../queries/keys.ts";
import { fixtureRef, makeAuth, renderWithData, resetUi } from "../test/fixtures.tsx";
import { CommentBody } from "./DiffPane.tsx";

const HELD = "http://tracker.example/p.gif";
const BODY = `Above the image.\n\n![tracking pixel](${HELD})\n\nBelow the image.`;
/** A 1×1 GIF. */
const GIF = Buffer.from("R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==", "base64");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Answers `asset-urls` only once `release()` is called: the first pass stays unresolved. */
const lateServer = (): { release: () => void } => {
  let release = (): void => {};
  const answered = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!path.endsWith("/asset-urls")) return new Response("{}", { status: 404 });
      await answered;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
      const { urls } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        urls: string[];
      };
      const held: AssetUrlDisposition = { kind: "held", host: "tracker.example" };
      const text = JSON.stringify({ urls: urls.map(() => held) });
      const response = new Response(text, { status: 200 });
      response.json = () => Promise.resolve(JSON.parse(text));
      return response;
    }),
  );
  return { release };
};

/** The rendered comment's markup at one stage. */
const snapshot = (): string => document.querySelector(".comment-body")!.outerHTML;

const page = (markup: string): string => {
  const stylesDir = join(dirname(__filename), "..", "styles");
  const css = ["reset.css", "tokens.css", "families.css", "prose.css"]
    .map((f) => readFileSync(join(stylesDir, f), "utf8"))
    .join("\n");
  return `<!doctype html><html data-theme="light"><head><meta charset="utf-8" />
<style>${css}</style><style>body { margin: 0; } .comment-body { width: 600px; }</style>
</head><body>${markup}</body></html>`;
};

interface Layout {
  above: number;
  below: number;
}

describe("held images in a real browser", () => {
  it("make no request before Load, exactly one after, and move nothing", async () => {
    resetUi({ pr: fixtureRef, routeSettled: true });
    const net = lateServer();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(authKey(), makeAuth());
    renderWithData(
      <ReadScopeProvider scope={GLOBAL_READ_SCOPE}>
        <CommentBody text={BODY} incarnation={null} />
      </ReadScopeProvider>,
      { client },
    );
    // 1. Unresolved: the server has not answered.
    await waitFor(() => expect(document.querySelector(".comment-body img")).not.toBeNull());
    const unresolved = snapshot();
    // 2. Held.
    net.release();
    const load = await screen.findByRole("button", { name: "Load" });
    const held = snapshot();
    // 3. Loaded.
    fireEvent.click(load);
    await waitFor(() =>
      expect(document.querySelector(".comment-body img")?.getAttribute("src")).toBe(HELD),
    );
    const loaded = snapshot();
    // The URL reaches no attribute until Load (the notice names only its host).
    expect(unresolved).not.toContain(HELD);
    expect(held).not.toContain(HELD);

    // Restore real fetch so ChromeClient.launch can reach its DevTools endpoint.
    vi.unstubAllGlobals();
    let requests = 0;
    const tracker: Server = createServer((req, res) => {
      if (req.headers.host?.startsWith("tracker.example")) requests++;
      res.writeHead(200, { "content-type": "image/gif", "cache-control": "no-store" });
      res.end(GIF);
    });
    await new Promise<void>((resolve) => tracker.listen(0, "127.0.0.1", resolve));
    const address = tracker.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    const scratchRoot = process.env.PURR_TEST_SCRATCH ?? tmpdir();
    mkdirSync(scratchRoot, { recursive: true });
    const profileDir = mkdtempSync(join(scratchRoot, "purr-held-images-"));
    const chrome = await ChromeClient.launch(profileDir, {
      extraArgs: [
        "--remote-allow-origins=*",
        `--host-resolver-rules=MAP tracker.example 127.0.0.1:${port}`,
      ],
    });
    try {
      const { sessionId } = await chrome.createTarget();
      await chrome.send("Page.enable", {}, sessionId);
      await chrome.send("Runtime.enable", {}, sessionId);
      const { frameTree } = await chrome.send<{ frameTree: { frame: { id: string } } }>(
        "Page.getFrameTree",
        {},
        sessionId,
      );
      const show = async (markup: string): Promise<Layout> => {
        await chrome.send(
          "Page.setDocumentContent",
          { frameId: frameTree.frame.id, html: page(markup) },
          sessionId,
        );
        // Long enough for an image request to go out and come back on loopback.
        await new Promise((resolve) => setTimeout(resolve, 400));
        const { result } = await chrome.send<{ result: { value: Layout } }>(
          "Runtime.evaluate",
          {
            returnByValue: true,
            expression: `(() => {
              const p = [...document.querySelectorAll(".comment-body p")];
              const top = (text) => p.find((el) => el.textContent.includes(text)).getBoundingClientRect().top;
              return { above: top("Above the image"), below: top("Below the image") };
            })()`,
          },
          sessionId,
        );
        return result.value;
      };

      const atUnresolved = await show(unresolved);
      const atHeld = await show(held);
      expect(requests).toBe(0);
      // Unresolved to held: the notice takes the unresolved image's exact box.
      expect(atHeld).toEqual(atUnresolved);
      const atLoaded = await show(loaded);
      expect(requests).toBe(1);
      // Load grows the image downward: nothing above it moves.
      expect(atLoaded.above).toBe(atHeld.above);
    } finally {
      await chrome.close();
      tracker.close();
      rmSync(profileDir, { recursive: true, force: true });
    }
  }, 60_000);
});
