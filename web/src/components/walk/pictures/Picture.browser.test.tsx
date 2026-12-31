// @vitest-environment node
// The pictures of a walkthrough in a real browser (headless Chrome over CDP): at every width no
// mark, name or label stands on another, every word is whole and inside of its mark, only the
// picture scrolls sideways, no state of a mark moves anything, and the keyboard never goes to a
// mark that is not in view.

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import react from "@vitejs/plugin-react";
import { build, type Rollup } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { WalkMark, WalkPicture } from "@purr/api-types";
import { ChromeClient } from "../../../../../.smoke/cdp.mjs";
import type { MarkState } from "../../../lib/walkPicture.ts";
import { generatePandaCss } from "../../../test/pandaCss.ts";
import { walkPictures } from "../../../test/walkPictures.ts";

/** The web package; the suite runs from the repository root (`bun run test:web`). */
const WEB = resolvePath("web");

const sheet = (name: string, layer: string): string =>
  `@layer ${layer} { ${readFileSync(join(WEB, "src/styles", name), "utf8")} }`;

let chrome: ChromeClient;
let server: Server | undefined;
let sessionId = "";
let profileDir = "";

const evaluate = async <T,>(expression: string): Promise<T> => {
  const { result, exceptionDetails } = await chrome.send<{
    result: { value: T };
    exceptionDetails?: { text: string; exception?: { description?: string } };
  }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (exceptionDetails)
    throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
};

/** The page's own script, from the entry beside this file. */
const buildScript = async (): Promise<string> => {
  const res = await build({
    configFile: false,
    root: WEB,
    publicDir: false,
    logLevel: "silent",
    plugins: [react()],
    resolve: {
      alias: {
        "styled-system": join(WEB, "styled-system"),
        "@/ui": join(WEB, "src/ui/index.ts"),
      },
    },
    define: { "process.env.NODE_ENV": '"development"' },
    build: {
      write: false,
      minify: false,
      lib: {
        entry: join(WEB, "src/components/walk/pictures/Picture.browserEntry.tsx"),
        formats: ["iife"],
        name: "purrPictureTest",
        fileName: () => "entry.js",
      },
      rollupOptions: { output: { codeSplitting: false } },
    },
  });
  const result = Array.isArray(res) ? res[0] : res;
  if (!result || !("output" in result)) throw new Error("Expected a RollupOutput");
  return result.output.find((item): item is Rollup.OutputChunk => item.type === "chunk")!.code;
};

beforeAll(async () => {
  const [script, { css }] = await Promise.all([buildScript(), generatePandaCss()]);
  // As web/src/styles/panda.css layers them.
  const styles = [
    "@layer reset, base, tokens, recipes, utilities;",
    sheet("reset.css", "reset"),
    sheet("tokens.css", "tokens"),
    sheet("families.css", "tokens"),
    css,
    // The app's frame is never this narrow, but the pane a picture is in is.
    "html, body { min-width: 0; height: auto; margin: 0; overflow: visible; }",
    "body { font-family: var(--font); }",
  ].join("\n");
  const html = `<!doctype html><html data-theme="light"><head><meta charset="utf-8"><style>${styles}</style></head><body></body></html>`;

  const scratchRoot = process.env.PURR_TEST_SCRATCH ?? tmpdir();
  mkdirSync(scratchRoot, { recursive: true });
  profileDir = mkdtempSync(join(scratchRoot, "purr-walk-pictures-"));
  chrome = await ChromeClient.launch(profileDir, { extraArgs: ["--remote-allow-origins=*"] });
  ({ sessionId } = await chrome.createTarget());
  await chrome.send("Page.enable", {}, sessionId);
  await chrome.send("Runtime.enable", {}, sessionId);
  server = createServer((_, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("The page has no port");
  const url = `http://127.0.0.1:${String(address.port)}/`;
  await chrome.send("Page.navigate", { url }, sessionId);
  const start = Date.now();
  while ((await evaluate<string>("location.href + document.readyState")) !== `${url}complete`) {
    if (Date.now() - start > 15_000) throw new Error(`${url} did not load`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await evaluate(`${script}\n;globalThis.purrPictureTest = purrPictureTest; 0`);
}, 240_000);

afterAll(async () => {
  await chrome?.close();
  server?.close();
  if (profileDir) rmSync(profileDir, { recursive: true, force: true });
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
  // An emoji, however it is joined, a letter that takes its own break, or a word of others.
  const WORDS = new RegExp(
    "\\p{RGI_Emoji}|[\\u2190-\\u2bff\\u2e80-\\uffef]|[[^\\s\\/\\u2190-\\u2bff\\u2e80-\\uffef]--\\p{Emoji_Presentation}]+",
    "gv",
  );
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
      for (const match of node.nodeValue!.matchAll(WORDS)) {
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
    for (const tip of picture.querySelectorAll("[data-tip]")) {
      if (touch(box, boxOf(tip)))
        flaws.push(`"${flag.textContent}" of "${own?.ariaLabel}" hides a tip`);
    }
    if (box.top < boxOf(picture).top) flaws.push(`"${flag.textContent}" is cut above`);
    if (box.bottom > boxOf(picture).bottom) flaws.push(`"${flag.textContent}" is cut below`);
  }
  const cue = document.querySelector("[data-cue]")!;
  const isMore = picture.scrollWidth > picture.clientWidth;
  if ((getComputedStyle(cue).display !== "none") !== isMore)
    flaws.push(isMore ? "nothing says that there is more" : "it says there is more");
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth)
    flaws.push("the page scrolls sideways");
  if (picture.scrollHeight > picture.clientHeight) flaws.push("the picture is cut below");
  return {
    flaws,
    scrolls: picture.scrollWidth,
    marks: marks.map(({ box }) => [box.left, box.top, box.width, box.height].map(Math.round)),
  };
};

const resize = (width: number): Promise<unknown> =>
  chrome.send(
    "Emulation.setDeviceMetricsOverride",
    { width, height: 900, deviceScaleFactor: 1, mobile: false },
    sessionId,
  );

const show = async (picture: WalkPicture, width: number, state: MarkState): Promise<void> => {
  await resize(width);
  await evaluate(`purrPictureTest.show(${JSON.stringify(picture)}, ${JSON.stringify(state)})`);
};

const lookAt = async (picture: WalkPicture, width: number, state: MarkState): Promise<Look> => {
  await show(picture, width, state);
  return evaluate<Look>(`(${look.toString()})()`);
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

it.each(["cases", "race", "path", "swapped", "parallel", "crowded", "bytes"])(
  "shows all of %s at 700 px, to its last mark",
  async (id) => {
    const picture = walkPictures.find((one) => one.id === id)!;
    const { scrolls, marks } = await lookAt(picture, 700, "here");
    expect(scrolls).toBe(700);
    for (const [left = 0, , width = 0] of marks) expect(left + width).toBeLessThanOrEqual(700);
  },
);

it("says that there is more to the right until the reader is at its end", async () => {
  await show(
    walkPictures.find(({ id }) => id === "race")!,
    380,
    "none",
  );
  const cueAt = (left: string): Promise<string> =>
    evaluate(`(async () => {
      const picture = document.querySelector("[data-picture]");
      picture.scrollLeft = ${left};
      await purrPictureTest.frames(3);
      return getComputedStyle(document.querySelector("[data-cue]")).display;
    })()`);
  expect(await cueAt("0")).toBe("flex");
  expect(await cueAt("40")).toBe("flex");
  expect(await cueAt("picture.scrollWidth")).toBe("none");
  expect(await cueAt("40")).toBe("flex");
});

const at = (line: number): Pick<WalkMark, "at"> => ({
  at: [{ path: "a.ts", side: "after", from: line, to: line }],
});

const wide: WalkPicture = {
  id: "wide",
  name: "Case by case",
  drawing: {
    kind: "table",
    columns: ["File", "What", "Before", "After"],
    rows: [
      [
        { text: "connectionPoolABC.ts" },
        { text: "Socket", ...at(1) },
        { text: "Rollback request", ...at(2) },
        { text: "Commit", ...at(3) },
      ],
      [
        { text: "retry.ts", ...at(4) },
        { text: "Timer", ...at(5) },
        { text: "Rollback request", ...at(6) },
        { text: "Commit", ...at(7) },
      ],
    ],
  },
};

const press = async (key: "Tab", isBack: boolean): Promise<void> => {
  const event = { key, code: key, windowsVirtualKeyCode: 9, modifiers: isBack ? 8 : 0 };
  await chrome.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...event }, sessionId);
  await chrome.send("Input.dispatchKeyEvent", { type: "keyUp", ...event }, sessionId);
  await evaluate("purrPictureTest.frames(2)");
};

interface Focused {
  name: string;
  /** What of it, with its outline, is out of the picture, or under the names or the cue. */
  hidden: number;
  pageAt: number[];
}

const focused = (): Promise<Focused> =>
  evaluate(`(() => {
    const mark = document.activeElement;
    const picture = document.querySelector("[data-picture]");
    const { outlineWidth, outlineOffset } = getComputedStyle(mark);
    const around = parseFloat(outlineWidth) + parseFloat(outlineOffset);
    const box = mark.getBoundingClientRect();
    const room = picture.getBoundingClientRect();
    const names = mark.closest("[data-stays]") ? null : picture.querySelector("[data-stays]");
    const start = Math.max(room.left, names?.getBoundingClientRect().right ?? 0);
    const cue = document.querySelector("[data-cue]").getBoundingClientRect();
    const right = cue.width > 0 ? cue.left : room.right;
    // Only a mark that has no room for all of it, not even without the cue, shows its start alone.
    const all = box.right + around;
    const isTooWide = box.width + around * 2 > room.right - start;
    const end = isTooWide ? Math.min(all, box.left + right - start - around * 3) : all;
    return {
      name: mark.getAttribute("aria-label") ?? mark.textContent,
      hidden: Math.round(Math.max(0, start - (box.left - around), end - right)),
      pageAt: [scrollX, document.documentElement.scrollWidth],
    };
  })()`);

const countOfMarks = (): Promise<number> =>
  evaluate(`document.querySelectorAll("[data-picture] button").length`);

/** Marks that have room beside the names only where the cue would be, one of them just so. */
const snug: WalkPicture = {
  id: "snug",
  name: "Who may do what",
  drawing: {
    kind: "table",
    columns: ["Who", "Mode", "Result", "Action"],
    rows: [
      [
        { text: "John" },
        { text: "OK", ...at(1) },
        { text: "ConnectionAuthorizationRequest", ...at(2) },
        { text: "Open", ...at(3) },
      ],
      [
        { text: "Ada" },
        { text: "OK", ...at(4) },
        { text: "resolveAuthenticationMiddleware", ...at(5) },
        { text: "Open", ...at(6) },
      ],
    ],
  },
};

const TABBED = ["race", "path", "parallel", "crowded", "lanes", "full-table"];

it.each([wide, snug, ...walkPictures.filter(({ id }) => TABBED.includes(id))])(
  "brings each mark of $id into view as the keyboard goes there and back",
  async (picture) => {
    await show(picture, 380, "none");
    const count = await countOfMarks();
    await evaluate(`document.querySelector("main > button").focus()`);
    for (const isBack of [false, true]) {
      if (isBack) await press("Tab", false);
      for (let step = 0; step < count; step += 1) {
        await press("Tab", isBack);
        const { name, ...rest } = await focused();
        expect({ name, ...rest }).toEqual({ name, hidden: 0, pageAt: [0, 380] });
      }
    }
  },
  60_000,
);

const pictureOf = (id: string): WalkPicture => walkPictures.find((one) => one.id === id)!;

/** `picture`, a flow, with its lanes the other way round. */
const upsideDown = (picture: WalkPicture): WalkPicture => {
  const { drawing } = picture;
  if (drawing.kind !== "flow") throw new Error(`${picture.id} is no flow`);
  const last = drawing.lanes.length - 1;
  return {
    ...picture,
    id: `${picture.id} upside down`,
    drawing: {
      ...drawing,
      lanes: drawing.lanes.toReversed(),
      boxes: drawing.boxes.map((box) => ({ ...box, lane: last - box.lane })),
    },
  };
};

it.each([
  { picture: pictureOf("path"), isTurned: true },
  { picture: upsideDown(pictureOf("path")), isTurned: true },
  { picture: pictureOf("lanes"), isTurned: false },
])(
  "draws $picture.id the way that sticks out least once the pane is narrow, and keeps the keyboard's place",
  async ({ picture, isTurned }) => {
    await show(picture, 1100, "none");
    const cue = (): Promise<string> =>
      evaluate(`getComputedStyle(document.querySelector("[data-cue]")).display`);
    expect(await cue()).toBe("none");
    await evaluate(`document.querySelector("main > button").focus()`);
    await press("Tab", false);
    const { name } = await focused();
    await resize(380);
    await evaluate("purrPictureTest.frames(3)");
    expect(await focused()).toEqual({ name, hidden: 0, pageAt: [0, 380] });
    // The cue would be over what the keyboard is at; without the keyboard it is there.
    expect(await cue()).toBe("none");
    await evaluate("document.activeElement.blur()");
    expect(await cue()).toBe("flex");
    await evaluate(`document.querySelector("main > button").focus()`);
    await press("Tab", false);
    // The names of the lanes stay at the side only where the flow goes across.
    expect(await evaluate(`document.querySelector("[data-stays]") === null`)).toBe(isTurned);
    const count = await countOfMarks();
    for (let step = 1; step < count; step += 1) {
      await press("Tab", false);
      expect(await focused()).toMatchObject({ hidden: 0, pageAt: [0, 380] });
    }
  },
  60_000,
);

it("keeps the dashes of what is outside to be seen where the reader is", async () => {
  await show(
    walkPictures.find(({ id }) => id === "path")!,
    1100,
    "here",
  );
  const [style, border, background] = await evaluate<string[]>(`(() => {
    const mark = document.querySelector('button[aria-label*="outside the repository"]');
    const { borderTopStyle, borderTopColor, backgroundColor } = getComputedStyle(mark);
    return [borderTopStyle, borderTopColor, backgroundColor];
  })()`);
  expect(style).toBe("dashed");
  expect(border).not.toBe(background);
});
