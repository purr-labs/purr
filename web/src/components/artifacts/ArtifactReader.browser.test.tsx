// The artifact reader's layout in a real browser (headless Chrome over CDP), which jsdom doesn't
// have. The markup is rendered here (jsdom) and loaded into Chrome with purr's own stylesheets,
// at the Inspector's narrow width.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { cleanup, screen } from "@testing-library/react";
import type { ArtifactContentPayload, ArtifactSummary } from "@purr/api-types";
import { ChromeClient } from "../../../../.smoke/cdp.mjs";
import { openArtifactOf, selectionOf } from "../../lib/artifacts.ts";
import { authKey } from "../../queries/keys.ts";
import {
  fixtureRef,
  makeArtifact,
  makeArtifactsPayload,
  makeArtifactVersion,
  makeAuth,
  renderWithData,
  resetUi,
} from "../../test/fixtures.tsx";
import { ArtifactReader } from "./ArtifactReader.tsx";

const FP = "SELSELSELSELSELSELSEL1";
const root = join(dirname(__filename), "..", "..", "..", "..");

let scratch: string;
let css: string;
let chrome: ChromeClient;
let sessionId: string;
let frameId: string;

beforeAll(async () => {
  const scratchRoot = process.env.PURR_TEST_SCRATCH ?? tmpdir();
  mkdirSync(scratchRoot, { recursive: true });
  scratch = mkdtempSync(join(scratchRoot, "purr-artifact-reader-"));
  const generated = join(scratch, "panda.css");
  execFileSync(
    join(root, "node_modules", ".bin", "panda"),
    ["cssgen", "--log-level", "error", "--outfile", generated],
    { cwd: root },
  );
  // In the cascade layers styles/panda.css puts them in.
  const layered = (
    [
      ["reset", "reset.css"],
      ["tokens", "tokens.css"],
      ["tokens", "families.css"],
      ["base", "prose.css"],
    ] as const
  ).map(([layer, name]) => {
    const text = readFileSync(join(root, "web", "src", "styles", name), "utf8");
    return `@layer ${layer} {\n${text}\n}`;
  });
  css = [
    "@layer reset, base, tokens, recipes, utilities;",
    ...layered,
    readFileSync(generated, "utf8"),
  ].join("\n");
  chrome = await ChromeClient.launch(join(scratch, "profile"), {
    extraArgs: ["--remote-allow-origins=*"],
  });
  ({ sessionId } = await chrome.createTarget());
  await chrome.send("Page.enable", {}, sessionId);
  await chrome.send("Runtime.enable", {}, sessionId);
  const { frameTree } = await chrome.send<{ frameTree: { frame: { id: string } } }>(
    "Page.getFrameTree",
    {},
    sessionId,
  );
  frameId = frameTree.frame.id;
}, 60_000);

afterAll(async () => {
  await chrome?.close();
  rmSync(scratch, { recursive: true, force: true });
});

let client: QueryClient;
beforeEach(() => {
  resetUi({ pr: fixtureRef, booted: true, scope: "head", artifactPreviewByDefault: true });
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(authKey(), makeAuth());
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Rect = { top: number; bottom: number; left: number; right: number };

/** The reader open on `summary`, laid out by Chrome; `expression` is read there. */
const measure = async <T,>(
  summary: ArtifactSummary,
  content: ArtifactContentPayload,
  expression: string,
): Promise<T> => {
  const view = renderWithData(
    <ArtifactReader
      open={openArtifactOf(selectionOf(summary), [summary], "head")}
      payload={makeArtifactsPayload([summary])}
      onClose={vi.fn()}
      onShowNewest={vi.fn()}
    />,
    { client, artifacts: { content: [content] } },
  );
  await screen.findByText(/^Version \d/);
  const markup = view.container.innerHTML;
  view.unmount();
  const html = `<!doctype html><html data-theme="light"><head><meta charset="utf-8" /><style>${css}</style>
<style>body { margin: 0 } #panel { display: flex; flex-direction: column; width: 280px; height: 400px }</style>
</head><body><div id="panel">${markup}</div></body></html>`;
  await chrome.send("Page.setDocumentContent", { frameId, html }, sessionId);
  const { result, exceptionDetails } = await chrome.send<{
    result: { value: T };
    exceptionDetails?: { exception?: { description?: string } };
  }>(
    "Runtime.evaluate",
    {
      returnByValue: true,
      expression: `(() => {
        const rect = (el) => { const { top, bottom, left, right } = el.getBoundingClientRect(); return { top, bottom, left, right }; };
        const scroller = document.querySelector('[aria-label="Open artifact"]');
        const card = document.querySelector("[data-artifact-card]");
        const content = document.querySelector("[data-artifact-content]");
        return ${expression};
      })()`,
    },
    sessionId,
  );
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description);
  return result.value;
};

const markdown = (body: string): ArtifactContentPayload => ({
  key: "art1",
  fingerprint: FP,
  version: 3,
  tooLarge: false,
  format: "markdown",
  body,
});

const by = (login: string, isBot: boolean): ArtifactSummary => {
  const version = makeArtifactVersion({ fingerprint: FP, createdBy: { login, isBot } });
  return makeArtifact({ selected: version, newest: version });
};

describe("the artifact reader in a real browser", () => {
  it("the byline is one line of one height, whoever added it, so switching never moves the card", async () => {
    const at = `({ card: rect(card), lines: scroller.previousElementSibling.firstElementChild.getClientRects().length })`;
    const short = await measure<{ card: Rect; lines: number }>(by("al", false), markdown("x"), at);
    const long = await measure<{ card: Rect; lines: number }>(
      by("a-very-long-automation-account-name-that-cannot-fit", true),
      markdown("x"),
      at,
    );
    expect(long.card.top).toBe(short.card.top);
    expect(long.lines).toBe(1);
  });

  it("a long body scrolls under the byline, within the panel's height", async () => {
    const seen = await measure<{ scrolls: boolean; bottom: number; moved: number; byline: number }>(
      by("al", false),
      markdown(Array.from({ length: 60 }, (_, i) => `Paragraph ${i}.`).join("\n\n")),
      `(() => {
        const byline = scroller.previousElementSibling;
        const before = [rect(byline).top, rect(card).top];
        scroller.scrollTop = 200;
        return {
          scrolls: scroller.scrollHeight > scroller.clientHeight,
          bottom: rect(scroller).bottom,
          moved: before[1] - rect(card).top,
          byline: before[0] - rect(byline).top,
        };
      })()`,
    );
    expect(seen).toEqual({ scrolls: true, bottom: 400, moved: 200, byline: 0 });
  });

  it("a long unbroken token wraps inside the card; a table keeps its words whole and scrolls", async () => {
    const sha = "2c64f7feefb6ede471694910256e9c62cff0a1b2".repeat(3);
    const word = "Internationalisation";
    const seen = await measure<{
      overflow: number;
      token: number;
      cellLines: number;
      tableMoved: number;
    }>(
      by("al", false),
      markdown(
        `Arrived in ${sha}.\n\n| ${`${word} | `.repeat(4)}\n|${"-|".repeat(4)}\n| a | b | c | d |`,
      ),
      `(() => {
        const token = [...document.querySelectorAll("p")].find((p) => p.textContent.startsWith("Arrived"));
        const range = document.createRange();
        range.selectNodeContents(document.querySelector("th"));
        let wide = document.querySelector("th");
        while (wide !== scroller && wide.scrollWidth <= wide.clientWidth) wide = wide.parentElement;
        const lastBefore = rect(document.querySelector("th:last-child")).left;
        wide.scrollLeft = 50;
        return {
          overflow: scroller.scrollWidth - scroller.clientWidth,
          token: token.scrollWidth - token.clientWidth,
          cellLines: range.getClientRects().length,
          tableMoved: lastBefore - rect(document.querySelector("th:last-child")).left,
        };
      })()`,
    );
    expect(seen).toEqual({ overflow: 0, token: 0, cellLines: 1, tableMoved: 50 });
  });

  it("Markdown is inset from the card; an HTML preview's frame spans its inner width", async () => {
    const text = await measure<{ card: Rect; text: Rect }>(
      by("al", false),
      markdown("Hello"),
      `({ card: rect(card), text: rect(content.querySelector("p")) })`,
    );
    expect(text.text.left - text.card.left).toBeGreaterThan(4);
    expect(text.card.right - text.text.right).toBeGreaterThan(4);

    const version = makeArtifactVersion({ fingerprint: FP });
    const html = await measure<{ card: Rect; frame: Rect; border: number }>(
      makeArtifact({ format: "html", selected: version, newest: version }),
      {
        key: "art1",
        fingerprint: FP,
        version: 1,
        tooLarge: false,
        format: "html",
        source: "<p>x</p>",
        previewToken: "tok-1",
      },
      `({ card: rect(card), frame: rect(document.querySelector("iframe")), border: card.clientLeft })`,
    );
    expect(html.frame.left).toBe(html.card.left + html.border);
    expect(html.frame.right).toBe(html.card.right - html.border);
  });
});
