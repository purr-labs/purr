// .smoke/imageRequests.mjs — what the page actually requests for content images. Boots purr
// against the fake GitHub (.smoke/run.sh), drives headless Chrome over raw CDP (.smoke/cdp.mjs)
// and records every request the page makes. Nothing leaves loopback: a minted image and one
// the server judged direct are answered by the test with a 1×1 PNG (so purr never redeems an
// attachment from GitHub), and every other non-loopback request is failed before it is sent;
// all of them are still recorded.
//
// It renders a review comment's Markdown (a GitHub attachment, an external image, a
// multi-candidate <picture> and an authored legacy proxy URL), a changed Markdown file in
// rendered mode (relative, attachment and external images), and the inbox's reply preview,
// then checks the requests: no legacy proxy, no global repository or profile route, no
// attachment loaded as written, and every content image minted, read through the PR's raw
// route with its incarnation, or loaded as written only after the server answered it direct.
//
// usage: bun run build:web && bun .smoke/imageRequests.mjs [--table] [--remounts]
//   --table     prints the observed requests, per surface, with their outcomes
//   --remounts  shows the Markdown file again three times and counts the image requests each
//               remount makes (whether a remounted image asks the server again)
import cp from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { ChromeClient, getFreePort } from "./cdp.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

const ATTACHMENT = "https://github.com/user-attachments/assets/0f0e0d0c-shot";
const DARK = "https://github.com/user-attachments/assets/1a1b1c1d-dark";
const LIGHT = "https://github.com/user-attachments/assets/2a2b2c2d-light";
const EXTERNAL = "https://images.example.test/purr.png"; // held until the reader loads it
const FAR = "https://images.example.test/far.png"; // held, near the end of a long file
const REPORT_IMAGE = "https://images.example.test/report.png"; // held, in an artifact
const EXTERNAL_2X = "https://images.example.test/purr@2x.png";
const DIRECT_HOST = "https://images.example.test/";
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const GUIDE_ATTACHMENT = "https://github.com/user-attachments/assets/4a4b4c4d-guide";
const SOURCED = "https://github.com/user-attachments/assets/5a5b5c5d-sourced";
const REPLY_IMAGE = "https://github.com/user-attachments/assets/3a3b3c3d-reply";

const commentBody = (origin) =>
  [
    "The purr, before and after:",
    "",
    `![shot](${ATTACHMENT})`,
    "",
    `![external](${EXTERNAL})`,
    "",
    "<picture>",
    `  <source media="(prefers-color-scheme: dark)" srcset="${DARK} 1x, ${EXTERNAL_2X} 2x">`,
    `  <img alt="themed" src="${LIGHT}">`,
    "</picture>",
    "",
    // A picture whose fallback has no source of its own: the source loads it.
    "<picture>",
    `  <source srcset="${SOURCED}">`,
    `  <img alt="sourced">`,
    "</picture>",
    "",
    `![legacy](${origin}/api/asset-proxy?url=${encodeURIComponent(ATTACHMENT)})`,
    "",
    "![rooted legacy](/api/asset-proxy?url=https%3A%2F%2Fgithub.com%2Fx.png)",
  ].join("\n");

const guide = [
  "# Guide",
  "",
  "![diagram](./diagram.png)",
  "",
  `![attached](${GUIDE_ATTACHMENT})`,
  "",
  `![external](${EXTERNAL})`,
  "",
].join("\n");

/** A file long enough that its rows mount as they scroll in, a held image near its end. */
const LONG_PARAGRAPHS = 240;
const long = [
  "# Long",
  "",
  ...Array.from({ length: LONG_PARAGRAPHS }, (_, i) =>
    i === LONG_PARAGRAPHS - 20 ? `![far](${FAR})\n` : `Paragraph ${i + 1} of the long file.\n`,
  ),
].join("\n");

/** A Markdown artifact on #42 with a held image between two paragraphs. */
const artifacts = {
  42: [
    {
      id: 9101,
      number: 1,
      type: "generic",
      name: "Image report",
      versions: [
        {
          body: `# Image report\n\nAbove the image.\n\n![report chart](${REPORT_IMAGE})\n\nBelow the image.\n`,
          commit_oid: null,
          created_at: "2026-09-01T10:30:00Z",
          actor: { login: "octocat", type: "User" },
        },
      ],
    },
  ],
};

const fixture = (origin) => ({
  headFiles: {
    "docs/guide.md": guide,
    "docs/diagram.png": "not really a png\n",
    "docs/long.md": long,
  },
  files: [
    { path: "widget.txt", additions: 1, deletions: 0 },
    { path: "docs/guide.md", additions: 8, deletions: 0, changeType: "ADDED" },
    {
      path: "docs/long.md",
      additions: long.split("\n").length,
      deletions: 0,
      changeType: "ADDED",
    },
    { path: "docs/diagram.png", additions: 0, deletions: 0, changeType: "ADDED" },
  ],
  reviewThreads: [
    {
      id: "RT_images_1",
      isResolved: false,
      isOutdated: false,
      path: "widget.txt",
      subjectType: "LINE",
      line: 2,
      originalLine: 2,
      diffSide: "RIGHT",
      viewerCanResolve: true,
      viewerCanUnresolve: false,
      comments: {
        nodes: [
          {
            id: "PRRC_images_1",
            databaseId: 501,
            body: commentBody(origin),
            createdAt: "2026-09-01T10:00:00Z",
            url: "https://github.com/octo/smoke/pull/42#discussion_r501",
            state: "SUBMITTED",
            viewerCanUpdate: true,
            viewerCanDelete: true,
            author: { login: "reviewer1", __typename: "User", url: "https://github.com/reviewer1" },
            originalCommit: { oid: "HEAD" },
            commit: { oid: "HEAD" },
            diffHunk: "@@ -1,2 +1,3 @@\n the widget sits\n+the widget purrs",
            reactionGroups: [],
          },
        ],
        pageInfo: {},
      },
    },
  ],
});

const boot = async (port, fixtureJson) => {
  let stderr = "";
  const proc = cp.spawn("bash", [path.join(ROOT, ".smoke", "run.sh"), String(port), fixtureJson], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr.on("data", (chunk) => (stderr += chunk.toString()));
  const start = Date.now();
  while (Date.now() - start < 30_000) {
    if (proc.exitCode !== null) throw new Error(`server exited ${proc.exitCode}: ${stderr}`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/`)).status === 200) return proc;
    } catch {
      // still starting
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill("SIGTERM");
  throw new Error(`server did not answer within 30s: ${stderr}`);
};

/** Every request the page makes, in order: method, URL, resource type, and its outcome. */
const recorder = (client, sessionId, origin) => {
  const requests = [];
  const byId = new Map();
  client.eventListeners.add((msg) => {
    if (msg.sessionId !== sessionId) return;
    const p = msg.params ?? {};
    if (msg.method === "Fetch.requestPaused") {
      const url = p.request.url;
      const local = url.startsWith(`${origin}/`);
      // Image bytes are answered here, so neither the page nor purr's asset redemption (which
      // fetches the attachment from GitHub) reaches the network: a minted URL and an image
      // the server judged direct load a 1×1 PNG.
      if ((local && /\/api\/pr\/[^/]+\/asset\//.test(url)) || url.startsWith(DIRECT_HOST)) {
        void client.send(
          "Fetch.fulfillRequest",
          {
            requestId: p.requestId,
            responseCode: 200,
            // A minted image as purr answers it: never stored.
            responseHeaders: [
              { name: "Content-Type", value: "image/png" },
              ...(local ? [{ name: "Cache-Control", value: "private, no-store" }] : []),
            ],
            body: PNG_BASE64,
          },
          sessionId,
        );
      } else if (local) {
        void client.send("Fetch.continueRequest", { requestId: p.requestId }, sessionId);
      } else {
        void client.send(
          "Fetch.failRequest",
          { requestId: p.requestId, errorReason: "BlockedByClient" },
          sessionId,
        );
      }
    } else if (msg.method === "Network.requestWillBeSent") {
      const entry = {
        method: p.request.method,
        url: p.request.url,
        type: p.type,
        status: null,
        failed: null,
        surface: recorder.surface,
      };
      requests.push(entry);
      byId.set(p.requestId, entry);
    } else if (msg.method === "Network.responseReceived") {
      const entry = byId.get(p.requestId);
      if (entry) {
        entry.status = p.response.status;
        entry.cacheControl =
          p.response.headers?.["cache-control"] ?? p.response.headers?.["Cache-Control"] ?? null;
        entry.fromCache = Boolean(p.response.fromDiskCache || p.response.fromMemoryCache);
      }
    } else if (msg.method === "Network.loadingFailed") {
      const entry = byId.get(p.requestId);
      if (entry) entry.failed = p.blockedReason ?? p.errorText;
    }
  });
  return requests;
};
recorder.surface = "boot";

const main = async () => {
  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = await boot(port, JSON.stringify(fixture(origin)));
  // Read by the fake GitHub's artifact routes on each request.
  writeFileSync(path.join(ROOT, ".smoke", "run", "artifacts.json"), JSON.stringify(artifacts));
  const chrome = await ChromeClient.launch(path.join(ROOT, ".smoke", "run", "chrome-images"));
  const failures = [];
  try {
    const { sessionId } = await chrome.createTarget();
    const send = (method, params) => chrome.send(method, params, sessionId);
    const requests = recorder(chrome, sessionId, origin);
    await send("Network.enable");
    await send("Network.setCacheDisabled", { cacheDisabled: false });
    await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const evaluate = async (expression) => {
      const res = await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
      }
      return res.result?.value;
    };
    const waitFor = async (what, expression, timeout = 15_000) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (await evaluate(expression)) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      const page = await evaluate(`document.body.innerText.slice(0, 1500)`);
      const asked = requests.map((r) => `${r.method} ${r.url} ${r.status ?? r.failed}`).join("\n");
      throw new Error(`timed out waiting for ${what}\n--- page\n${page}\n--- requests\n${asked}`);
    };
    const settle = () => new Promise((r) => setTimeout(r, 1_500));
    const click = (selector) =>
      evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error("no " + ${JSON.stringify(selector)});
        el.scrollIntoView({ block: "center" });
        el.click();
        return true;
      })()`);
    const clickText = (selector, text) =>
      evaluate(`(() => {
        const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
          (node) => node.textContent.trim() === ${JSON.stringify(text)},
        );
        if (!el) throw new Error("no " + ${JSON.stringify(text)});
        el.scrollIntoView({ block: "center" });
        el.click();
        return true;
      })()`);

    /** The images (and <picture> sources) inside `within`, by alt (sources by their img's). */
    const images = (within) =>
      evaluate(`[...document.querySelectorAll(${JSON.stringify(`${within} img, ${within} source`)})]
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          alt: el.getAttribute("alt") ?? el.parentElement?.querySelector("img")?.getAttribute("alt"),
          src: el.getAttribute("src"),
          srcset: el.getAttribute("srcset"),
          // A held image's mark carries a second key: the URL its Load offers.
          held: (el.getAttribute("data-purr-image-key") ?? "").includes(" "),
        }))`);
    const fail = (message) => failures.push(message);
    const own = (url) => url.startsWith(`${origin}/`);
    const pathOf = (url) => (own(url) ? url.slice(origin.length) : url);
    const MINTED = /^\/api\/pr\/[^/]+\/asset\/[^/?]+$/;
    const RAW = /^\/api\/pr\/[^/]+\/(repo\/[^/]+\/[^/]+\/)?raw\?.*[?&]incarnation=[^&]+/;
    /**
     * Each named image's source: "minted" (the PR's asset route), "raw" (the PR's raw route
     * with an incarnation), "unset", or the exact URL it loads as written.
     */
    const expectImages = (surface, found, expected) => {
      for (const [alt, want] of Object.entries(expected)) {
        const el = found.find((e) => e.tag === "img" && e.alt === alt);
        if (!el) {
          fail(`${surface}: no <img alt="${alt}">`);
          continue;
        }
        const ok =
          want === "minted"
            ? MINTED.test(el.src ?? "")
            : want === "raw"
              ? RAW.test(el.src ?? "")
              : want === "unset"
                ? el.src === null
                : want === "held"
                  ? el.src === null && el.held
                  : el.src === want;
        if (!ok) fail(`${surface}: <img alt="${alt}"> is ${el.src}, expected ${want}`);
      }
    };
    const ready = (within, alt, pattern) =>
      `[...document.querySelectorAll(${JSON.stringify(`${within} img`)})].some((el) =>
        el.getAttribute("alt") === ${JSON.stringify(alt)} &&
        new RegExp(${JSON.stringify(pattern)}).test(el.getAttribute("src") ?? ""))`;

    /** The held image's notice (by the image's alt) inside `within`, as an expression. */
    const noticeOf = (within, alt) =>
      `[...document.querySelectorAll(${JSON.stringify(`${within} [data-held-image-notice]`)})].find(
        (n) => n.textContent.includes(${JSON.stringify(alt)}))`;
    /** The viewport top of the deepest element whose text is exactly `text`. */
    const topOfText = (text) =>
      evaluate(`(() => {
        const all = [...document.querySelectorAll("body *")].filter(
          (el) => el.textContent.trim() === ${JSON.stringify(text)},
        );
        const el = all.find((e) => ![...e.children].some((c) => all.includes(c)));
        return el ? el.getBoundingClientRect().top : null;
      })()`);
    const requestsFor = (url) => requests.filter((r) => r.url === url).length;
    /**
     * Loads a held image: nothing reaches its host before Load, exactly one request after, and
     * the image takes the notice's place, moving nothing above it (the `above` text and the
     * notice's own top stay where they were).
     */
    const loadHeld = async (surface, within, alt, url, above) => {
      await waitFor(`${surface}: the notice for ${alt}`, `Boolean(${noticeOf(within, alt)})`);
      await evaluate(`(${noticeOf(within, alt)}).scrollIntoView({ block: "center" })`);
      await new Promise((r) => setTimeout(r, 500));
      if (requestsFor(url) !== 0) fail(`${surface}: ${url} requested before Load`);
      const aboveBefore = await topOfText(above);
      const slotBefore = await evaluate(
        `(${noticeOf(within, alt)}).parentElement.getBoundingClientRect().top`,
      );
      await evaluate(`(${noticeOf(within, alt)}).querySelector("button").click()`);
      await waitFor(
        `${surface}: ${alt} loaded`,
        `[...document.querySelectorAll(${JSON.stringify(`${within} img`)})].some((el) =>
          el.getAttribute("alt") === ${JSON.stringify(alt)} && el.getAttribute("src") === ${JSON.stringify(url)} && el.complete)`,
      );
      await new Promise((r) => setTimeout(r, 500));
      const imgTop = await evaluate(
        `[...document.querySelectorAll(${JSON.stringify(`${within} img`)})].find((el) =>
          el.getAttribute("alt") === ${JSON.stringify(alt)}).getBoundingClientRect().top`,
      );
      const aboveAfter = await topOfText(above);
      if (aboveBefore === null || aboveBefore !== aboveAfter) {
        fail(`${surface}: "${above}" moved on Load: ${aboveBefore} → ${aboveAfter}`);
      }
      if (slotBefore !== imgTop)
        fail(`${surface}: ${alt} at ${imgTop}, its notice at ${slotBefore}`);
      if (requestsFor(url) !== 1)
        fail(`${surface}: ${url} requested ${requestsFor(url)} times after Load`);
    };

    // A review comment's Markdown, inline in the diff.
    recorder.surface = "comment";
    await send("Page.navigate", { url: `${origin}/` });
    await waitFor("the file tree", `Boolean(document.querySelector("[data-file-tree]"))`);
    await clickText("[data-file-tree] *", "widget.txt");
    await waitFor("the comment's minted image", ready("[data-thread]", "shot", "/asset/"));
    const comment = await images("[data-thread]");
    expectImages("comment", comment, {
      shot: "minted",
      external: "held",
      themed: "minted",
      legacy: "unset",
      "rooted legacy": "unset",
    });
    const source = comment.find((e) => e.tag === "source");
    const candidates = (source?.srcset ?? "").split(",").map((c) => c.trim().split(/\s+/)[0]);
    // The held 2x candidate is dropped: the source keeps only what may load.
    if (!(candidates.length === 1 && MINTED.test(candidates[0]))) {
      fail(`comment: <picture><source> srcset is ${source?.srcset}`);
    }
    // The picture its source loads is sized as the loaded image, not as a placeholder.
    await waitFor(
      "the sourced picture",
      `(() => { const img = [...document.querySelectorAll("[data-thread] img")].find((el) =>
        el.getAttribute("alt") === "sourced"); return Boolean(img?.complete && img.currentSrc); })()`,
    );
    const sourcedHeight = await evaluate(`[...document.querySelectorAll("[data-thread] img")].find(
      (el) => el.getAttribute("alt") === "sourced").getBoundingClientRect().height`);
    // The 1×1 test image with its 1px border: far below the 32px placeholder.
    if (!(sourcedHeight < 10)) fail(`comment: the sourced picture is ${sourcedHeight}px tall`);
    await settle();
    recorder.surface = "comment-load";
    await loadHeld("comment", "[data-thread]", "external", EXTERNAL, "The purr, before and after:");

    // A changed Markdown file, rendered.
    recorder.surface = "file";
    await clickText("[data-file-tree] *", "guide.md");
    await waitFor("the guide's minted image", ready("", "attached", "/asset/"));
    expectImages("file", await images(""), {
      diagram: "raw",
      attached: "minted",
      external: "held",
    });
    await settle();

    // A long rendered file: its rows mount as they scroll in; the held image near its end is
    // reached by scrolling, then loaded there.
    recorder.surface = "long";
    await clickText("[data-file-tree] *", "long.md");
    await waitFor(
      "the long file",
      `[...document.querySelectorAll("body *")].some((el) => el.textContent.trim() === "Paragraph 1 of the long file.")`,
    );
    for (let step = 0; step < 200; step++) {
      if (await evaluate(`Boolean(${noticeOf("", "far")})`)) break;
      await evaluate(`(() => {
        const first = [...document.querySelectorAll("body *")].find(
          (el) => el.textContent.trim() === "Paragraph 1 of the long file.",
        );
        let scroller = first;
        while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 1 &&
          /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
        if (!scroller) throw new Error("no scroller for the long file");
        scroller.scrollTop += 600;
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 100));
    }
    await loadHeld("long", "", "far", FAR, `Paragraph ${LONG_PARAGRAPHS - 21} of the long file.`);
    await settle();

    // A Markdown artifact in the Inspector's reader.
    recorder.surface = "artifact";
    await click('[role="tab"][aria-label^="Artifacts"]');
    // A PR's only artifact opens in the reader at once; otherwise its row opens it.
    const readerOpen = `Boolean(document.querySelector('section[aria-label="Open artifact"]'))`;
    await waitFor(
      "the artifact reader or row",
      `${readerOpen} || [...document.querySelectorAll("[data-artifact-key]")].some((b) => b.textContent.includes("Image report"))`,
      30_000,
    );
    if (!(await evaluate(readerOpen))) {
      await evaluate(`[...document.querySelectorAll("[data-artifact-key]")].find((b) =>
        b.textContent.includes("Image report")).click()`);
    }
    await loadHeld(
      "artifact",
      'section[aria-label="Open artifact"]',
      "report chart",
      REPORT_IMAGE,
      "Above the image.",
    );
    await settle();

    // Does an image remounted in the same page (a recycled row, a
    // file shown again) ask the server again? Each remount shows the file again, and counts the
    // raw image requests it made.
    if (process.argv.includes("--remounts")) {
      for (let round = 1; round <= 3; round++) {
        await clickText("[data-file-tree] *", "widget.txt");
        await waitFor("the comment", ready("[data-thread]", "shot", "/asset/"));
        recorder.surface = `remount-${round}`;
        await clickText("[data-file-tree] *", "guide.md");
        await waitFor("the guide again", ready("", "attached", "/asset/"));
        await settle();
        const asked = requests.filter((r) => r.surface === recorder.surface && r.type === "Image");
        const count = (re) => asked.filter((r) => re.test(pathOf(r.url))).length;
        // Only the raw image's bytes come from purr here; a minted or direct image's are answered
        // by this test, and Chrome reuses an intercepted answer whatever its headers say.
        console.log(`remount ${round}: raw image requests ${count(RAW)}`);
      }
      const raw = requests.find((r) => r.type === "Image" && RAW.test(pathOf(r.url)));
      console.log(`raw Cache-Control: ${raw?.cacheControl}`);
      recorder.surface = "file";
    }

    // The review inbox: the thread's comment, then a reply's preview.
    recorder.surface = "inbox";
    await click('button[role="tab"][aria-label^="Review inbox"]');
    await waitFor(
      "the inbox",
      `Boolean(document.querySelector("[data-inbox-panel] [data-inbox-item-head]"))`,
    );
    await click("[data-inbox-panel] [data-inbox-item-head]");
    await waitFor(
      "the inbox comment's minted image",
      ready("[data-inbox-panel]", "shot", "/asset/"),
    );
    expectImages("inbox", await images("[data-inbox-panel]"), {
      shot: "minted",
      external: "held",
      themed: "minted",
      legacy: "unset",
      "rooted legacy": "unset",
    });
    await settle();

    recorder.surface = "inbox-reply";
    await click("[data-inbox-panel] [data-thread-actions] button");
    await waitFor("the reply box", `Boolean(document.querySelector("[data-reply-box] textarea"))`);
    await evaluate(`(() => {
      const area = document.querySelector("[data-reply-box] textarea");
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      set.call(area, ${JSON.stringify(`![reply](${REPLY_IMAGE})`)});
      area.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await clickText(
      "[data-reply-box] button, [data-reply-box] [role=radio], [data-reply-box] label",
      "Preview",
    );
    await waitFor(
      "the reply preview's minted image",
      ready("[data-md-editor-preview]", "reply", "/asset/"),
    );
    expectImages("inbox-reply", await images("[data-md-editor-preview]"), { reply: "minted" });
    await settle();

    // What the page asked for, across every surface.
    for (const r of requests) {
      const p = pathOf(r.url);
      if (p.includes("/api/asset-proxy")) fail(`legacy proxy requested: ${p}`);
      if (/^\/api\/hosts\/[^/]+\/repos\//.test(p)) {
        fail(`repository route outside the pull request requested: ${p}`);
      }
      if (/^\/api\/hosts\/[^/]+\/user\//.test(p)) {
        fail(`profile route outside the pull request requested: ${p}`);
      }
      if (r.url.startsWith("https://github.com/user-attachments/")) {
        fail(`attachment loaded as written: ${r.url}`);
      }
      if (r.type === "Image" && own(r.url) && p.startsWith("/api/")) {
        if (!MINTED.test(p) && !RAW.test(p)) fail(`content image from an unexpected route: ${p}`);
      }
      if (r.type === "Image" && !own(r.url) && r.url.startsWith(DIRECT_HOST)) {
        const loads = { [EXTERNAL]: "comment-load", [FAR]: "long", [REPORT_IMAGE]: "artifact" };
        if (loads[r.url] !== r.surface)
          fail(`held image requested unasked: ${r.url} (${r.surface})`);
      }
    }
    for (const surface of ["comment", "file", "inbox-reply"]) {
      if (!requests.some((r) => r.surface === surface && r.url.endsWith("/asset-urls"))) {
        fail(`${surface}: no mint asked`);
      }
    }

    if (process.argv.includes("--table")) {
      const seen = new Map();
      for (const r of requests) {
        if (r.type === "EventSource" || r.type === "Script" || r.type === "Stylesheet") continue;
        if (r.type === "Font" || r.type === "Document") continue;
        const p = pathOf(r.url)
          .replace(/\/api\/pr\/[^/]+\//, "/api/pr/<change>/")
          .replace(/\/asset\/[^/?]+/, "/asset/<token>")
          .replace(/incarnation=[^&]+/, "incarnation=<i>")
          .replace(/[0-9a-f]{40}/g, "<oid>");
        const outcome = r.failed ? `failed: ${r.failed}` : String(r.status ?? "pending");
        const key = `| ${r.surface} | ${r.method} ${p.split("?")[0]}${p.includes("incarnation=") ? "?…incarnation=<i>" : ""} | ${r.type} | ${outcome} |`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
      console.log("| surface | request | type | outcome |\n|---|---|---|---|");
      for (const [line, count] of seen)
        console.log(count > 1 ? line.replace(/ \|$/, ` ×${count} |`) : line);
    }
  } finally {
    await chrome.close();
    server.kill("SIGTERM");
  }
  if (failures.length > 0) {
    console.error(failures.map((f) => `FAIL ${f}`).join("\n"));
    process.exit(1);
  }
  console.log(
    "ok: no legacy proxy, no global route, every content image minted, raw or judged direct; held images load only on Load, once, moving nothing above",
  );
};

await main();
