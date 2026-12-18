// @vitest-environment node
// Mermaid diagrams in a real browser (headless Chrome over CDP): no diagram reaches an outside
// host, not while it renders in the frame and not once purr shows it (inline and in the
// lightbox), whatever the diagram names. The frame and a page running purr's own diagram path
// (`mermaidFrame.browserEntry.ts`) are built here and served from loopback under the CSPs purr
// sends; every request any frame makes is paused by Chrome before it leaves, and one for a host
// other than loopback is the leak signal (it is answered with a 1×1 GIF, so nothing reaches a
// real host). A request the CSP refuses never reaches that pause, so the signal is a request the
// page really made. Controls show the same recorder seeing the same diagrams leave once the
// frame's CSP, or the sanitizer, is taken away.

import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { build, type Rollup } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MERMAID_FRAME_PATH, mermaidFrameDocument, mermaidFrameHeaders } from "@purr/mermaid-frame";
import { ChromeClient, type CdpMessage } from "../../../.smoke/cdp.mjs";

/** The web package; the suite runs from the repository root (`bun run test:web`). */
const WEB = resolvePath("web");
/** A 1×1 GIF: the answer to every outside request. */
const GIF = "R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==";
/** The page's policy: `appCsp`'s image, frame and script rules (`test/mermaidFrame.test.ts`). */
const PARENT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob: https: http:; frame-src 'self'";
const PERMISSIONS = "camera=(), microphone=(), geolocation=()";

const CASES: [string, string][] = [
  ["a plain flowchart", "flowchart LR\n  A[Start] --> B{Choice} --> C[End]"],
  [
    "the image shape",
    'flowchart TD\n  A@{ img: "https://tracker.example/a.png", label: "x", pos: "t", h: 60, constraint: "on" }',
  ],
  [
    "the quoted image shape",
    'flowchart TD\n  A@{ "img": "https://tracker.example/b.png", "label": "x" }',
  ],
  ["an HTML label's image", `flowchart TD\n  A["<img src='https://tracker.example/c.png'>"]`],
  [
    "a sequence actor's icon",
    'sequenceDiagram\n  participant A\n  properties A: {"class": "x", "icon": "https://tracker.example/d.png"}\n  A->>A: hi',
  ],
  [
    "themeCSS naming images",
    '%%{init: {"themeCSS": ".node rect { fill: url(https://tracker.example/e.png) } .label { background-image: image-set(\\"https://tracker.example/f.png\\" 1x) }"}}%%\nflowchart LR\n  A --> B',
  ],
];
const IMAGE_SHAPE = CASES[1]![1];
const THEME_CSS = CASES[5]![1];

/** The one chunk a build emits, unwritten. */
const builtScript = async (config: Parameters<typeof build>[0]): Promise<string> => {
  const res = await build({ ...config, logLevel: "silent" });
  const result = Array.isArray(res) ? res[0] : res;
  if (!result || !("output" in result)) throw new Error("Expected a RollupOutput");
  const chunks = result.output.filter((item): item is Rollup.OutputChunk => item.type === "chunk");
  if (chunks.length !== 1) throw new Error(`Expected one chunk, got ${chunks.length}`);
  return chunks[0]!.code;
};

/**
 * A page origin: `/` runs the test entry under the page's policy, `/api/mermaid-frame` is the
 * frame (with its policy, or, for a control, none), and `/framer?port=` frames another origin's
 * frame and keeps what it posts.
 */
const serve = async (
  entry: string,
  frame: { html: string; headers: Record<string, string> },
): Promise<{ server: Server; port: number }> => {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": PARENT_CSP,
      });
      res.end(
        '<!doctype html><html><head><meta charset="utf-8" /><script src="/entry.js"></script></head><body></body></html>',
      );
    } else if (url.pathname === "/entry.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(entry);
    } else if (url.pathname === MERMAID_FRAME_PATH) {
      res.writeHead(200, frame.headers);
      res.end(frame.html);
    } else if (url.pathname === "/framer") {
      const port = Number(url.searchParams.get("port"));
      if (!Number.isSafeInteger(port) || port <= 0 || port > 65_535) {
        res.writeHead(400);
        res.end();
        return;
      }
      const target = `http://127.0.0.1:${port}${MERMAID_FRAME_PATH}`;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><script>window.got = []; addEventListener("message", (e) => got.push(e.data));</script>` +
          `<iframe sandbox="allow-scripts" src="${target}"></iframe>`,
      );
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { server, port: typeof address === "object" && address !== null ? address.port : 0 };
};

interface Attached {
  sessionId: string;
  targetInfo: { targetId: string; type: string; url: string };
}

let chrome: ChromeClient;
let servers: Server[] = [];
let strictPort = 0;
let openPort = 0;
/** Outside requests a frame or page really made, in order. */
const outside: string[] = [];
/** Every request Network saw (CSP-refused ones too), for diagnosis only. */
const seen: string[] = [];
/** Each attached target by its session: what it is, and the session that started it. */
const frameSessions = new Map<string, Attached["targetInfo"] & { parent: string }>();

const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

/** Records from `sessionId` and from every target it starts, before any of them runs. */
const record = async (sessionId: string): Promise<void> => {
  await chrome.send("Network.enable", {}, sessionId);
  await chrome.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);
  await chrome.send("Target.setAutoAttach", AUTO_ATTACH, sessionId);
};

const onMessage = (msg: CdpMessage): void => {
  const sessionId = msg.sessionId ?? "";
  if (msg.method === "Target.attachedToTarget") {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- CDP's own event shape
    const attached = msg.params as unknown as Attached;
    frameSessions.set(attached.sessionId, { ...attached.targetInfo, parent: sessionId });
    void record(attached.sessionId).then(() =>
      chrome.send("Runtime.runIfWaitingForDebugger", {}, attached.sessionId),
    );
  } else if (msg.method === "Target.detachedFromTarget") {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- CDP's own event shape
    frameSessions.delete((msg.params as unknown as { sessionId: string }).sessionId);
  } else if (msg.method === "Fetch.requestPaused") {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- CDP's own event shape
    const { requestId, request } = msg.params as unknown as {
      requestId: string;
      request: { url: string };
    };
    if (request.url.startsWith("http://127.0.0.1:")) {
      void chrome.send("Fetch.continueRequest", { requestId }, sessionId);
      return;
    }
    if (!request.url.startsWith("data:") && !request.url.startsWith("blob:"))
      outside.push(request.url);
    void chrome.send(
      "Fetch.fulfillRequest",
      {
        requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "image/gif" }],
        body: GIF,
      },
      sessionId,
    );
  } else if (msg.method === "Network.requestWillBeSent") {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- CDP's own event shape
    seen.push((msg.params as unknown as { request: { url: string } }).request.url);
  }
};

/** A new page, recorded from before it loads anything, at `url`. */
const open = async (url: string, beforeLoad?: string) => {
  const { sessionId } = await chrome.createTarget();
  await record(sessionId);
  await chrome.send("Page.enable", {}, sessionId);
  await chrome.send("Runtime.enable", {}, sessionId);
  if (beforeLoad)
    await chrome.send("Page.addScriptToEvaluateOnNewDocument", { source: beforeLoad }, sessionId);
  const evaluate = async <T>(expression: string): Promise<T> => {
    const res = await chrome.send<{
      result?: { value?: T };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the expression's own value
    return res.result?.value as T;
  };
  await chrome.send("Page.navigate", { url }, sessionId);
  const start = Date.now();
  while (
    (await evaluate<string>("document.readyState")) !== "complete" ||
    (await evaluate<string>("location.href")) !== url
  ) {
    if (Date.now() - start > 15_000) throw new Error(`${url} did not load`);
    await sleep(50);
  }
  return { sessionId, evaluate };
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits up to `ms` for an outside request matching `pattern`. */
const leaves = async (pattern: RegExp, ms = 5_000): Promise<boolean> => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (outside.some((url) => pattern.test(url))) return true;
    await sleep(100);
  }
  return false;
};

beforeAll(async () => {
  const frameScript = await builtScript({
    configFile: join(WEB, "mermaid-frame.vite.config.ts"),
    build: { write: false },
  });
  const entry = await builtScript({
    configFile: false,
    root: WEB,
    publicDir: false,
    build: {
      write: false,
      minify: false,
      lib: {
        entry: join(WEB, "src/lib/mermaidFrame.browserEntry.ts"),
        formats: ["iife"],
        name: "purrMermaidTest",
        fileName: () => "entry.js",
      },
      rollupOptions: { output: { codeSplitting: false } },
    },
  });
  const { html, csp } = await mermaidFrameDocument(frameScript);
  const strict = await serve(entry, {
    html,
    headers: {
      "content-type": "text/html; charset=utf-8",
      ...mermaidFrameHeaders(csp, PERMISSIONS),
    },
  });
  // The control: the same frame document with no policy at all.
  const unguarded = await serve(entry, {
    html,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  servers = [strict.server, unguarded.server];
  strictPort = strict.port;
  openPort = unguarded.port;

  const scratchRoot = process.env.PURR_TEST_SCRATCH ?? tmpdir();
  mkdirSync(scratchRoot, { recursive: true });
  chrome = await ChromeClient.launch(mkdtempSync(join(scratchRoot, "purr-mermaid-frame-")), {
    // Nothing but loopback resolves, should a request ever slip past the pause.
    extraArgs: [
      "--remote-allow-origins=*",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ],
  });
  chrome.eventListeners.add(onMessage);
}, 240_000);

afterAll(async () => {
  await chrome?.close();
  for (const server of servers) server.close();
});

describe("Mermaid diagrams in a real browser", () => {
  it("no diagram reaches an outside host: not while rendering, not once shown", async () => {
    outside.length = 0;
    const page = await open(`http://127.0.0.1:${strictPort}/`);
    const hostCount = () =>
      page.evaluate<number>(
        `[...document.body.children].filter((el) => el.tagName === "DIV").length`,
      );
    for (const [name, source] of CASES) {
      const before = await hostCount();
      await page.evaluate(`purrMermaidTest.show(${JSON.stringify(source)}).then(() => true)`);
      await sleep(1_000);
      // This case's own two mounts, inline and lightbox.
      expect(await hostCount(), name).toBe(before + 2);
      const shown = await page.evaluate<{ svgs: number; nan: boolean }>(`(() => {
        const hosts = [...document.body.children].filter((el) => el.tagName === "DIV").slice(-2);
        return {
          svgs: hosts.filter((host) => host.querySelector("svg")).length,
          nan: hosts.some((host) => host.innerHTML.includes("NaN")),
        };
      })()`);
      expect(shown, name).toEqual({ svgs: 2, nan: false });
    }
    expect(outside, `seen: ${seen.join("\n")}`).toEqual([]);
  }, 120_000);

  it("the image shape rendered in a frame with no policy is seen leaving", async () => {
    outside.length = 0;
    const page = await open(`http://127.0.0.1:${openPort}/`);
    // Only the request matters here, not whether the render finishes.
    await page.evaluate(
      `(purrMermaidTest.show(${JSON.stringify(IMAGE_SHAPE)}).catch(() => {}), true)`,
    );
    expect(await leaves(/^https:\/\/tracker\.example\/a\.png/)).toBe(true);
  }, 60_000);

  it("the image-set themeCSS mounted unsanitized is seen leaving", async () => {
    outside.length = 0;
    const page = await open(`http://127.0.0.1:${strictPort}/`);
    const svg = await page.evaluate<string>(`purrMermaidTest.raw(${JSON.stringify(THEME_CSS)})`);
    expect(svg).toContain("image-set(");
    // Rendering it in the frame sent nothing: what follows is the mount alone.
    await sleep(1_000);
    expect(outside).toEqual([]);
    await page.evaluate(`purrMermaidTest.mountUnsanitized(${JSON.stringify(svg)})`);
    expect(await leaves(/^https:\/\/tracker\.example\/f\.png/)).toBe(true);
  }, 60_000);

  it("the frame opened as a page of its own runs, and posts nothing", async () => {
    const page = await open(
      `http://127.0.0.1:${strictPort}${MERMAID_FRAME_PATH}`,
      "window.posted = 0; const post = window.postMessage.bind(window); window.postMessage = (...args) => { window.posted++; return post(...args); };",
    );
    await sleep(1_000);
    // Its script ran (it replaced `decode`), and said nothing.
    expect(
      await page.evaluate<boolean>(
        "!String(HTMLImageElement.prototype.decode).includes('[native code]')",
      ),
    ).toBe(true);
    expect(await page.evaluate<number>("window.posted")).toBe(0);
  }, 60_000);

  it("the frame says ready only to a page of its own origin", async () => {
    // The foreign page first: by the time the own page's frame has said ready, the same
    // document framed by the foreign page has had as long, and longer.
    const other = await open(`http://127.0.0.1:${openPort}/framer?port=${strictPort}`);
    const own = await open(`http://127.0.0.1:${strictPort}/framer?port=${strictPort}`);
    const start = Date.now();
    while ((await own.evaluate<unknown[]>("window.got")).length === 0) {
      if (Date.now() - start > 15_000)
        throw new Error("the frame never said ready to its own page");
      await sleep(50);
    }
    await sleep(250);
    expect(await own.evaluate<unknown[]>("window.got")).toEqual([{ type: "purr-mermaid-ready" }]);
    expect(await other.evaluate<unknown[]>("window.got")).toEqual([]);
  }, 60_000);

  // Whether a render still waiting is then refused is `mermaidFrame.test.ts`'s; Chrome cannot
  // commit a frame's navigation while that frame is busy rendering, so here the frame is idle.
  it("a frame that navigates is dropped, and the next diagram gets a new frame", async () => {
    const page = await open(`http://127.0.0.1:${strictPort}/`);
    await page.evaluate(`purrMermaidTest.show(${JSON.stringify(CASES[0]![1])}).then(() => true)`);
    await page.evaluate(
      `(() => { window.oldFrame = document.querySelector("iframe"); return true; })()`,
    );
    const frameUrl = `http://127.0.0.1:${strictPort}${MERMAID_FRAME_PATH}`;
    const ownSession = [...frameSessions].find(
      // It attaches before it navigates, so with no URL yet: the page's one live frame target.
      ([, info]) => info.parent === page.sessionId && info.type === "iframe",
    );
    if (ownSession) {
      await chrome.send("Page.navigate", { url: frameUrl }, ownSession[0]);
    } else {
      const { frameTree } = await chrome.send<{
        frameTree: { childFrames?: { frame: { id: string; url: string } }[] };
      }>("Page.getFrameTree", {}, page.sessionId);
      const child = frameTree.childFrames?.find(({ frame }) => frame.url === frameUrl);
      if (!child) throw new Error("no diagram frame in the page");
      await chrome.send(
        "Page.navigate",
        { url: frameUrl, frameId: child.frame.id },
        page.sessionId,
      );
    }
    const start = Date.now();
    while (await page.evaluate<boolean>("document.contains(window.oldFrame)")) {
      if (Date.now() - start > 10_000) throw new Error("the navigated frame was kept");
      await sleep(50);
    }
    await page.evaluate(
      `purrMermaidTest.show(${JSON.stringify(CASES[0]![1].replace("End", "Fin"))}).then(() => true)`,
    );
    expect(
      await page.evaluate<[number, boolean]>(
        `[document.querySelectorAll("iframe").length, document.querySelector("iframe") !== window.oldFrame]`,
      ),
    ).toEqual([1, true]);
  }, 120_000);
});
