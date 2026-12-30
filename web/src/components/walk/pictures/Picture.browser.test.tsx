// The pictures of a walkthrough in a real browser (headless Chrome over CDP), from the markup they
// render: at every width no mark, name or label stands on another, every word is whole and inside
// of its mark, only the picture scrolls sideways, and no state of a mark moves anything.

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { WalkPicture } from "@purr/api-types";
import { ChromeClient } from "../../../../../.smoke/cdp.mjs";
import type { MarkState } from "../../../lib/walkPicture.ts";
import { generatePandaCss } from "../../../test/pandaCss.ts";
import { walkPictures } from "../../../test/walkPictures.ts";
import { Picture } from "./Picture.tsx";

const stylesDir = join(dirname(__filename), "..", "..", "..", "styles");
const sheet = (name: string, layer: string): string =>
  `@layer ${layer} { ${readFileSync(join(stylesDir, name), "utf8")} }`;

let css = "";
let chrome: ChromeClient;
let sessionId: string;
let frameId: string;
let profileDir: string;

beforeAll(async () => {
  // As web/src/styles/panda.css layers them.
  css = [
    "@layer reset, base, tokens, recipes, utilities;",
    sheet("reset.css", "reset"),
    sheet("tokens.css", "tokens"),
    sheet("families.css", "tokens"),
    (await generatePandaCss()).css,
  ].join("\n");
  const scratchRoot = process.env.PURR_TEST_SCRATCH ?? tmpdir();
  mkdirSync(scratchRoot, { recursive: true });
  profileDir = mkdtempSync(join(scratchRoot, "purr-walk-pictures-"));
  chrome = await ChromeClient.launch(profileDir, { extraArgs: ["--remote-allow-origins=*"] });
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
  if (profileDir) rmSync(profileDir, { recursive: true, force: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

interface Look {
  flaws: string[];
  /** Where each mark is. */
  marks: number[][];
  /** How far the picture scrolls sideways. */
  scrolls: number;
}

/** What can be seen to be wrong. Runs in the page. */
const look = (): Look => {
  const picture = document.querySelector("[data-picture]")!;
  const flaws: string[] = [];
  const boxOf = (el: Element): DOMRect => el.getBoundingClientRect();
  const touch = (one: DOMRect, other: DOMRect): boolean =>
    one.left < other.right - 0.5 &&
    other.left < one.right - 0.5 &&
    one.top < other.bottom - 0.5 &&
    other.top < one.bottom - 0.5;
  const marks = [...picture.querySelectorAll("[data-mark]")].map((el) => ({
    el,
    box: boxOf(el),
    name: el.textContent,
  }));
  const names = [...picture.querySelectorAll("[data-name]")].map((el) => ({
    el,
    box: boxOf(el),
    name: el.textContent,
  }));
  const all = [...marks, ...names];

  // Every word, by the lines of the page it is on.
  const words: { box: DOMRect; of: Element; word: string }[] = [];
  for (const { el, box, name } of all) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement!;
      if (boxOf(parent).width <= 1 || parent.closest("[data-flag]")) continue;
      for (const match of node.nodeValue!.matchAll(/[^\s/]+/g)) {
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const rects = [...range.getClientRects()].filter(({ width }) => width > 0);
        if (new Set(rects.map(({ top }) => Math.round(top))).size > 1)
          flaws.push(`"${match[0]}" is broken in "${name}"`);
        for (const rect of rects) {
          words.push({ box: rect, of: el, word: match[0] });
          if (
            rect.left < box.left ||
            rect.right > box.right ||
            rect.top < box.top - 1 ||
            rect.bottom > box.bottom + 1
          )
            flaws.push(`"${match[0]}" sticks out of "${name}"`);
        }
      }
    }
  }
  for (const [index, one] of all.entries()) {
    for (const other of all.slice(index + 1)) {
      if (touch(one.box, other.box)) flaws.push(`"${one.name}" is on "${other.name}"`);
    }
  }
  for (const flag of picture.querySelectorAll("[data-flag]")) {
    const box = boxOf(flag);
    const own = flag.closest("[data-mark]");
    for (const { box: word, of, word: text } of words) {
      if (touch(box, word))
        flaws.push(`"${flag.textContent}" hides "${text}" in "${of.textContent}"`);
    }
    for (const { el, box: other, name } of marks) {
      if (el !== own && touch(box, other)) flaws.push(`"${flag.textContent}" is on "${name}"`);
    }
    if (box.top < boxOf(picture).top) flaws.push(`"${flag.textContent}" is cut above`);
  }
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth)
    flaws.push("the page scrolls sideways");
  if (picture.scrollHeight > picture.clientHeight) flaws.push("the picture is cut below");
  return {
    flaws,
    scrolls: picture.scrollWidth,
    marks: marks.map(({ box }) => [box.left, box.top, box.width, box.height].map(Math.round)),
  };
};

const lookAt = async (picture: WalkPicture, width: number, state: MarkState): Promise<Look> => {
  // jsdom lays nothing out: a flow chooses its size by the room it is told it has.
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(width);
  render(<Picture picture={picture} stateOf={() => state} onOpen={vi.fn()} />);
  const html = `<!doctype html><html data-theme="light"><head><meta charset="utf-8" /><style>${css}</style>
<style>html, body { margin: 0; overflow: auto; } body { font-family: var(--font); }</style></head><body>${
    screen.getByRole("group").outerHTML
  }</body></html>`;
  cleanup();
  await chrome.send(
    "Emulation.setDeviceMetricsOverride",
    { width, height: 900, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );
  await chrome.send("Page.setDocumentContent", { frameId, html }, sessionId);
  const { result, exceptionDetails } = await chrome.send<{
    result: { value: Look };
    exceptionDetails?: { exception?: { description?: string } };
  }>("Runtime.evaluate", { returnByValue: true, expression: `(${look.toString()})()` }, sessionId);
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? "evaluate");
  return result.value;
};

it.each(walkPictures)(
  "draws $id whole at any width, and moves nothing with the reader",
  async (picture) => {
    for (const width of [380, 700, 1100]) {
      const still = await lookAt(picture, width, "none");
      expect({ width, flaws: still.flaws }).toEqual({ width, flaws: [] });
      // Not one mark but all of them, so that each is seen with what its state adds.
      for (const state of ["here", "inFile", "done"] as const) {
        const { flaws, marks, scrolls } = await lookAt(picture, width, state);
        expect({ width, state, flaws }).toEqual({ width, state, flaws: [] });
        expect(marks).toEqual(still.marks);
        expect(scrolls).toBe(still.scrolls);
      }
    }
  },
  60_000,
);
