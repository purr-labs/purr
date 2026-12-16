// The HTML artifact frame (spec §5.6, §6): the document route serves an author's stored HTML as
// a sandboxed document under a fixed CSP, through a purr capability token bound to the change,
// its binding incarnation, the artifact and the exact version. The helper script goes in without
// changing the document's mode (S10).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error — jsdom is a dev dependency without separate @types/jsdom
import { JSDOM } from "jsdom";
import type { ArtifactContentPayload } from "@purr/api-types";
import { artifactFingerprint } from "../src/artifacts/identity.ts";
import {
  ARTIFACT_FRAME_CSP,
  ARTIFACT_FRAME_HEADERS,
  FRAME_HELPER_SCRIPT,
  insertFrameHelper,
  leadingDoctypeEnd,
} from "../src/artifacts/frame.ts";
import { mapArtifact } from "../src/providers/github/artifacts.ts";
import { appCsp } from "../src/server.ts";
import { createSignedTokens } from "../src/signedTokens.ts";
import type { FakeAnswer } from "./helpers/fakeGitHubEngine.ts";
import { asHubot, hubot, ref2, startWith } from "./helpers/multiAccountServer.ts";

const helper = FRAME_HELPER_SCRIPT;

void test("helper goes after a leading doctype", () => {
  const html = "<!doctype html><p>hi</p>";
  const out = insertFrameHelper(html);
  assert.ok(out.startsWith("<!doctype html>"));
  assert.equal(out.indexOf(helper), 15);
  assert.equal(out, `<!doctype html>${helper}<p>hi</p>`);
});

void test("BOM and comments before the doctype stay before it", () => {
  const lead = "\uFEFF \n<!-- one -->\t<!-- two --!>\r\n<!--><!--->";
  const html = `${lead}<!DOCTYPE html PUBLIC "x">\n<html></html>`;
  const out = insertFrameHelper(html);
  assert.equal(out, `${lead}<!DOCTYPE html PUBLIC "x">${helper}\n<html></html>`);
});

void test("uppercase DOCTYPE is recognised", () => {
  assert.equal(insertFrameHelper("<!DOCTYPE HTML><b>x</b>"), `<!DOCTYPE HTML>${helper}<b>x</b>`);
  assert.equal(insertFrameHelper("<!DocType html>"), `<!DocType html>${helper}`);
});

void test("no doctype: helper is prepended", () => {
  for (const html of [
    "<p>hi</p>",
    "",
    "  <!-- note --><html></html>",
    // An unterminated comment: the rest of the document is that comment; nothing is skipped.
    "<!-- never closed <!doctype html>",
    // An unterminated doctype is no doctype.
    "<!doctype html",
    // A doctype after content is not leading.
    "<p>x</p><!doctype html>",
  ]) {
    assert.equal(insertFrameHelper(html), `${helper}${html}`, JSON.stringify(html));
  }
});

/** About 1 MB of short comments, none closed by `--!>`: each run ends long before the body. */
const MANY_COMMENTS = "<!----><!--x-->".repeat(70_000);

void test("a megabyte of leading comments: the helper lands right after the doctype", () => {
  const out = insertFrameHelper(`${MANY_COMMENTS}<!doctype html><p>x</p>`);
  assert.equal(out, `${MANY_COMMENTS}<!doctype html>${helper}<p>x</p>`);
});

void test("the leading scan reads each character a bounded number of times", () => {
  // Small enough that a quadratic scan fails this assertion quickly instead of hanging.
  const lead = "<!----><!--x-->".repeat(2_000);
  const html = `${lead}<!doctype html><p>x</p>`;
  let reads = 0;
  const end = leadingDoctypeEnd(html, (index) => {
    reads += 1;
    return html.charCodeAt(index);
  });
  assert.equal(end, lead.length + "<!doctype html>".length);
  // Linear: a small constant per character. A search to the end per comment reads ~10^7 here.
  assert.ok(reads <= 8 * html.length, `${reads} reads for ${html.length} characters`);
});

void test("the helper is one inline IIFE script that forwards links and Escape", () => {
  assert.match(helper, /^<script>\(\(\) => \{[\s\S]*\}\)\(\);<\/script>$/);
  assert.equal(helper.match(/<script/g)?.length, 1);
  assert.ok(helper.includes(`"purr-artifact-link"`));
  assert.ok(helper.includes(`"purr-artifact-escape"`));
  assert.ok(helper.includes("preventDefault()"));
});

// --- The helper, run ---------------------------------------------------------------------------
// The helper runs in a real DOM (jsdom, scripts on) as the frame document, which is its own
// `parent` here: what it posts arrives as `message` events on the same window.

const FRAME_URL = "http://127.0.0.1:4321/api/pr/octo/smoke/1/artifact-frame/tok";

/** `(prefers-color-scheme: dark)` as the frame sees it; jsdom has no `matchMedia`. */
class FakeDarkQuery extends EventTarget {
  matches = false;
  /** The frame's preference changes, as the OS or the iframe's `color-scheme` changes it. */
  set(matches: boolean): void {
    this.matches = matches;
    this.dispatchEvent(new Event("change"));
  }
}

/**
 * The frame document (`head`, `body`) with the helper in. `posted` holds every message the helper
 * posts but its colour-scheme reports, which `schemes` holds.
 */
const runHelper = (body: string, head = "") => {
  const darkQuery = new FakeDarkQuery();
  // oxlint-disable-next-line typescript/no-unsafe-assignment, typescript/no-unsafe-call -- jsdom is untyped
  const dom = new JSDOM(
    insertFrameHelper(`<!doctype html><head>${head}</head><body>${body}</body>`),
    {
      runScripts: "dangerously",
      url: FRAME_URL,
      beforeParse: (window: { matchMedia: (query: string) => FakeDarkQuery }) => {
        window.matchMedia = (query) => {
          assert.equal(query, "(prefers-color-scheme: dark)");
          return darkQuery;
        };
      },
    },
  );
  // oxlint-disable-next-line typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- jsdom is untyped
  const win: Window & typeof globalThis = dom.window;
  const posted: unknown[] = [];
  const schemes: unknown[] = [];
  // Copied into this realm, so deep equality compares values, not jsdom's prototypes.
  win.addEventListener("message", (event) => {
    const data: unknown = event.data;
    const copy = typeof data === "object" && data !== null ? { ...data } : data;
    const isScheme =
      typeof copy === "object" && copy !== null && "type" in copy && copy.type === SCHEME;
    (isScheme ? schemes : posted).push(copy);
  });
  /** Clicks `target` as a user would; whether the helper cancelled the click. */
  const click = async (target: EventTarget): Promise<boolean> => {
    const allowed = target.dispatchEvent(
      new win.MouseEvent("click", { bubbles: true, cancelable: true, composed: true }),
    );
    // jsdom delivers `postMessage` on a later task.
    await new Promise((resolve) => setTimeout(resolve, 5));
    return !allowed;
  };
  const parsed = new Promise<void>((resolve) => {
    if (win.document.readyState === "loading") {
      win.document.addEventListener("DOMContentLoaded", () => resolve());
    } else resolve();
  });
  /** Lets jsdom finish parsing, then deliver what was posted. */
  const settle = async () => {
    await parsed;
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { win, doc: win.document, posted, schemes, darkQuery, settle, click };
};

const SCHEME = "purr-artifact-scheme";
const schemeMessage = (scheme: string, prefersDark = false) => ({
  type: SCHEME,
  scheme,
  prefersDark,
});

void test("helper: once parsed, the frame reports its declared scheme and its preference", async () => {
  // Nothing declared.
  const plain = runHelper(`<p>x</p>`);
  await plain.settle();
  assert.deepEqual(plain.schemes, [schemeMessage("normal")]);
  // Declared after the helper, at the end of the body: read once the document is parsed.
  const late = runHelper(`<p>x</p><style>:root { color-scheme: light dark }</style>`);
  await late.settle();
  assert.deepEqual(late.schemes, [schemeMessage("light dark")]);
  assert.deepEqual(late.posted, []);
});

void test("helper: a color-scheme meta counts when the root declares nothing", async () => {
  const meta = runHelper(`<p>x</p>`, `<meta name="Color-Scheme" content="dark light">`);
  await meta.settle();
  assert.deepEqual(meta.schemes, [schemeMessage("dark light")]);
  // The root's own color-scheme wins over the meta, as browsers apply it.
  const both = runHelper(
    `<p>x</p>`,
    `<meta name="color-scheme" content="dark"><style>html { color-scheme: light }</style>`,
  );
  await both.settle();
  assert.deepEqual(both.schemes, [schemeMessage("light")]);
});

void test("helper: a prefers-color-scheme change reports again", async () => {
  const frame = runHelper(`<p>x</p>`, `<style>:root { color-scheme: light dark }</style>`);
  await frame.settle();
  frame.darkQuery.set(true);
  await frame.settle();
  frame.darkQuery.set(false);
  await frame.settle();
  assert.deepEqual(frame.schemes, [
    schemeMessage("light dark"),
    schemeMessage("light dark", true),
    schemeMessage("light dark", false),
  ]);
});

const linkMessage = (href: string) => ({ type: "purr-artifact-link", href });

void test("helper: an HTML link click is cancelled and posted as its resolved href", async () => {
  const { doc, posted, click } = runHelper(
    `<a href="https://example.com/x"><b>go</b></a>` +
      `<map name="m"><area id="area" href="map/y" alt="y"></map>`,
  );
  assert.equal(await click(doc.querySelector("b")!), true);
  assert.equal(await click(doc.getElementById("area")!), true);
  assert.deepEqual(posted, [
    linkMessage("https://example.com/x"),
    linkMessage("http://127.0.0.1:4321/api/pr/octo/smoke/1/artifact-frame/map/y"),
  ]);
});

void test("helper: a click outside any link is left alone", async () => {
  const { doc, posted, click } = runHelper(`<p>text</p><a>no href</a>`);
  assert.equal(await click(doc.querySelector("p")!), false);
  assert.equal(await click(doc.querySelector("a")!), false);
  assert.deepEqual(posted, []);
});

void test("helper: an empty href posts nothing; a fragment link scrolls the frame itself", async () => {
  const { doc, posted, click } = runHelper(
    `<a id="empty" href="">e</a><a id="blank" href="  ">b</a>` +
      `<svg xmlns="http://www.w3.org/2000/svg"><a href=""><text id="svg">s</text></a></svg>` +
      `<a id="frag" href="#part">f</a><p id="part">part</p>`,
  );
  // An empty href names the frame's own document (its token URL): cancelled, never posted.
  assert.equal(await click(doc.getElementById("empty")!), true);
  assert.equal(await click(doc.getElementById("blank")!), true);
  assert.equal(await click(doc.getElementById("svg")!), true);
  // A fragment is a same-document scroll, no load: left to the frame, never posted.
  assert.equal(await click(doc.getElementById("frag")!), false);
  assert.deepEqual(posted, []);
});

void test("helper: only what the URL parser strips makes a fragment; NBSP does not", async () => {
  const { doc, posted, click } = runHelper(
    `<a id="tab" href="&#9;&#10; #part">t</a><a id="nbsp" href="&nbsp;#x">n</a><p id="part">p</p>`,
  );
  // Leading tab, newline and space: the parser strips them, so this is a same-document scroll.
  assert.equal(await click(doc.getElementById("tab")!), false);
  // NBSP is no URL whitespace: the browser navigates to a path relative to the frame's document.
  assert.equal(await click(doc.getElementById("nbsp")!), true);
  assert.deepEqual(posted, [
    linkMessage("http://127.0.0.1:4321/api/pr/octo/smoke/1/artifact-frame/%C2%A0#x"),
  ]);
});

void test("helper: SVG links post a string href, from href or xlink:href", async () => {
  const { doc, posted, click } = runHelper(
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">` +
      `<a id="svg2" href="/two"><text id="t2">two</text></a>` +
      `<a id="svg1" xlink:href="https://example.com/one"><text id="t1">one</text></a>` +
      `</svg>`,
  );
  assert.equal(await click(doc.getElementById("t2")!), true);
  assert.equal(await click(doc.getElementById("t1")!), true);
  // Relative to the document's base: a string the parent can parse, never an object.
  assert.deepEqual(posted, [
    linkMessage("http://127.0.0.1:4321/two"),
    linkMessage("https://example.com/one"),
  ]);
});

void test("helper: an SVG link's animated href posts its baseVal, not the object", async () => {
  const { doc, posted, click } = runHelper(
    `<svg xmlns="http://www.w3.org/2000/svg"><a id="s" href="/attr"><text id="t">x</text></a></svg>`,
  );
  // A browser's SVGAElement: `href` is an SVGAnimatedString, which `postMessage` can't clone.
  Object.defineProperty(doc.getElementById("s"), "href", {
    value: { baseVal: "https://example.com/animated", animVal: "https://example.com/animated" },
  });
  assert.equal(await click(doc.getElementById("t")!), true);
  assert.deepEqual(posted, [linkMessage("https://example.com/animated")]);
});

void test("helper: a link inside an open shadow root is forwarded", async () => {
  const { doc, posted, click } = runHelper(`<div id="host"></div>`);
  const root = doc.getElementById("host")!.attachShadow({ mode: "open" });
  root.innerHTML = `<a href="https://example.com/shadow"><span id="in">in</span></a>`;
  assert.equal(await click(root.getElementById("in")!), true);
  assert.deepEqual(posted, [linkMessage("https://example.com/shadow")]);
});

void test("signed tokens: tampered, foreign-keyed or malformed text redeems nothing", () => {
  const isName = (v: unknown): v is { name: string } =>
    typeof v === "object" && v !== null && "name" in v && typeof v.name === "string";
  const tokens = createSignedTokens(isName);
  const text = tokens.mint({ name: "a" });
  assert.deepEqual(tokens.redeem(text), { name: "a" });
  const [payload, mac] = text.split(".");
  const forged = Buffer.from(JSON.stringify({ name: "b" })).toString("base64url");
  for (const bad of [`${text}x`, `${forged}.${mac}`, `${payload}`, `${text}.x`, "", "."]) {
    assert.equal(tokens.redeem(bad), null, bad);
  }
  assert.equal(createSignedTokens(isName).redeem(text), null, "another process's key");
});

void test("app CSP frames only purr itself: frame-src 'self', nothing else (spec §5.6)", () => {
  // The wall against an artifact frame navigating to an external page; never widened.
  for (const html of ["", `<script>window.x = 1;</script>`]) {
    const directives = appCsp(html).split("; ");
    const framing = directives.filter((d) => /^(?:frame-src|child-src)\b/i.test(d));
    assert.deepEqual(framing, ["frame-src 'self'"], appCsp(html));
    // frame-src falls back to child-src, then default-src: both stay purr-only too.
    assert.ok(directives.includes("default-src 'self'"), appCsp(html));
  }
});

// --- The route ---------------------------------------------------------------------------------

const LIST = "repos/octo/smoke/pulls/1/artifacts";

const wire = (over: Record<string, unknown> = {}) => ({
  id: 78,
  number: 5,
  type: "embedded_html",
  name: "Visual diff",
  body: "<!doctype html><p>hi</p>",
  commit_oid: null,
  creator: { login: "octocat", type: "User" },
  updated_by_actor: { login: "octocat", type: "User" },
  created_at: "2026-12-15T19:40:00Z",
  updated_at: "2026-12-15T19:44:36Z",
  ...over,
});

const fingerprintOf = (item: ReturnType<typeof wire>): string =>
  artifactFingerprint(mapArtifact(item, "https://github.com", "octo/smoke", 1)!);

/** A PR whose artifacts list answers `items()` (its first page, any selection), bound by `acting`. */
const start = async (t: TestContext, items: () => readonly unknown[]) => {
  const s = await startWith(t, "purr-artifact-frame-", { others: [hubot] });
  let rev = 0;
  s.gh.respondAlways(LIST, (req): FakeAnswer => {
    if (/\/artifacts\/\d+$/.test(req.path)) {
      return { status: 200, body: { artifact: {}, versions: [], has_next_page: false } };
    }
    rev += 1;
    return { status: 200, headers: { etag: `"${rev}"` }, body: items() };
  });
  const acting = await fetch(`${s.pr}/acting`);
  assert.equal(acting.status, 200, await acting.clone().text());
  return s;
};

/** The frame URL the content route minted for `item`'s version. */
const frameOf = async (pr: string, item: ReturnType<typeof wire>): Promise<string> => {
  const res = await fetch(`${pr}/artifacts/${item.id}/content?fingerprint=${fingerprintOf(item)}`);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  const payload = JSON.parse(text) as ArtifactContentPayload;
  assert.equal(payload.format, "html");
  assert.ok(payload.format === "html" && payload.previewToken !== null);
  return `${pr}/artifact-frame/${payload.previewToken}`;
};

const codeOf = async (res: Response): Promise<unknown> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  return ((await res.json()) as { code?: unknown }).code;
};

void test("frame route sends the exact CSP and headers", async (t) => {
  const item = wire();
  const s = await start(t, () => [item]);
  const res = await fetch(await frameOf(s.pr, item));
  const body = await res.text();
  assert.equal(res.status, 200, body);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(
    res.headers.get("content-security-policy"),
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts",
  );
  assert.equal(ARTIFACT_FRAME_CSP, res.headers.get("content-security-policy"));
  assert.equal(
    res.headers.get("permissions-policy"),
    "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), display-capture=(), fullscreen=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), midi=(), xr-spatial-tracking=()",
  );
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(Object.keys(ARTIFACT_FRAME_HEADERS).length, 6);
  assert.equal(body, `<!doctype html>${helper}<p>hi</p>`);
});

void test("token for another change → 404; tampered token → 404", async (t) => {
  const item = wire();
  const s = await start(t, () => [item]);
  const url = await frameOf(s.pr, item);
  assert.equal((await fetch(url)).status, 200);
  // Altered: the MAC no longer matches.
  const tampered = await fetch(`${url}x`);
  assert.equal(tampered.status, 404, await tampered.clone().text());
  // Another PR's path, bound as the same identity: the token names PR 1.
  await s.hook.rebind(ref2, { userId: "U_octocat" });
  const other = url.replace(s.pr, s.pr2);
  assert.notEqual(other, url);
  const elsewhere = await fetch(other);
  assert.equal(elsewhere.status, 404, await elsewhere.clone().text());
  // Not a token at all.
  assert.equal((await fetch(`${s.pr}/artifact-frame/nothing`)).status, 404);
});

void test("incarnation mismatch → binding-gone", async (t) => {
  const item = wire();
  const s = await start(t, () => [item]);
  const url = await frameOf(s.pr, item);
  await s.hook.rebind(s.ref, asHubot);
  const res = await fetch(url);
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "binding-gone");
});

void test("evicted body → 410 expired page", async (t) => {
  const v1 = wire({ body: "<p>v1</p>" });
  const v2 = wire({ body: "<p>v2</p>", updated_at: "2026-12-15T20:00:00Z" });
  let items: readonly unknown[] = [v1];
  const s = await start(t, () => items);
  const url = await frameOf(s.pr, v1);
  // GitHub now holds only v2: asking for it re-reads the lists, and v1's body leaves the store.
  items = [v2];
  await frameOf(s.pr, v2);
  const res = await fetch(url);
  const body = await res.text();
  assert.equal(res.status, 410, body);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.ok(body.includes("This preview expired. Close it and open the artifact again."), body);
  assert.equal(res.headers.get("content-security-policy"), ARTIFACT_FRAME_CSP);
  assert.ok(!body.includes("v1"));
});
