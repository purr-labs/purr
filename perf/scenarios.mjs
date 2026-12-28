// perf/scenarios.mjs — what the benchmark measures, in the page itself.
// Frame times are rAF intervals (every frame, not only long ones); long
// frames come from the Long Animation Frames API; mounted rows count real
// diff rows (placeholders excluded).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getFreePort } from "../.smoke/cdp.mjs";
import {
  AFTER_REMOVALS_FILE,
  APP_DIR,
  ARTIFACT_LOG,
  ARTIFACT_PR,
  BIG_FILE,
  BIG_MD,
  LOCKFILE,
  REMOVALS_DIR,
  REMOVALS_FILE,
  REMOVALS_PR,
  REMOVED_BLOCK_LINES,
  bootFixture,
} from "./fixture.mjs";
import { fullPrefetchMatchesObservedView } from "./prefetchAuthority.mjs";

/** The fixture PR's locator (the server's name for it), as a hash `pr=` value. */
const locatorOf = (number) => `github:github.com:octo/smoke#${number}`;
const PR = encodeURIComponent(locatorOf(42));
const hashFor = ({ file, dir }) =>
  `#pr=${PR}&file=${encodeURIComponent(file)}&view=split${dir === undefined ? "" : `&dir=${encodeURIComponent(dir)}`}`;
/** The artifact PR (#43: #42's change in four commits, with artifacts) on the big file. */
const ARTIFACT_HASH = `#pr=${encodeURIComponent(locatorOf(ARTIFACT_PR))}&file=${encodeURIComponent(BIG_FILE)}&view=split`;
/** The Inspector's minimum width (`INSPECTOR_WIDTH_MIN` in `web/src/App.tsx`). */
const INSPECTOR_MIN_PX = 280;

/**
 * In-page helpers, prepended to every scenario body. The context setting
 * persists on the server across runs and scenarios, so every scenario sets
 * the one it measures.
 */
export const HELPERS = String.raw`
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const frame = () => new Promise((r) => requestAnimationFrame(r));
const button = (label) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
const pane = () => document.querySelector(".diff");
const rows = () => document.querySelectorAll("tr[data-right-key], tr[data-left-key]").length;
const until = async (pred, ms = 20000) => { const t = performance.now(); while (!pred()) { if (performance.now() - t > ms) throw new Error("timeout: " + pred); await wait(50); } };
const loadAllInView = async () => { for (const b of [...document.querySelectorAll("button")].filter((b) => b.textContent.trim() === "Load diff")) { b.click(); await wait(300); } };
const setContext = async (label) => { const b = button(label); if (b && b.getAttribute("aria-pressed") !== "true") { b.click(); await wait(1500); } };
const quiet = (root, ms) => new Promise((resolve) => { let last = performance.now(); const mo = new MutationObserver(() => { last = performance.now(); }); mo.observe(root, { subtree: true, childList: true, attributes: true, characterData: true }); const tick = () => { if (performance.now() - last >= ms) { mo.disconnect(); resolve(last); } else setTimeout(tick, 50); }; tick(); });
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : 0; };
/** Resolves once the pane's content height has not changed for ms (a slow diff's arrival included). */
const heightSettled = async (sc, ms = 2000) => { let last = sc.scrollHeight; let since = performance.now(); while (performance.now() - since < ms) { await wait(100); if (sc.scrollHeight !== last) { last = sc.scrollHeight; since = performance.now(); } } };
/** Settled frames only: what the frame painted, after its layout and ResizeObserver pass. */
const painted = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
/**
 * Reads of what a frame painted. A commit that lands after a frame (a chunk
 * mounting, in a task) is laid out by a read itself, before the next frame's
 * ResizeObserver pass corrects it: a state no frame paints. So when the DOM
 * changed since the frame, a settled read waits for the next one.
 */
const paintedReads = (sc) => {
  let mutations = 0; let atFrame = 0;
  const mo = new MutationObserver((list) => { mutations += list.length; });
  mo.observe(sc, { subtree: true, childList: true, attributes: true, characterData: true });
  const framePainted = () => new Promise((r) => requestAnimationFrame(() => { mutations += mo.takeRecords().length; atFrame = mutations; setTimeout(r, 0); }));
  const settledRead = async () => { for (let wait = 0; wait < 5; wait++) { mutations += mo.takeRecords().length; if (mutations === atFrame) return; await framePainted(); } };
  return { framePainted, settledRead, stop: () => mo.disconnect() };
};
/**
 * Content the reader sees must move exactly as far as they scroll, even
 * through chunks whose heights are still estimates. From a place deep in
 * the document, scroll up 100px a frame to the top, and each frame compare
 * where a visible row painted against where the scroll alone puts it.
 */
const unmeasuredScrollProbe = async (sc) => {
  await quiet(sc, 800);
  if (sc.scrollTop < 5000) throw new Error("not deep in the document: " + sc.scrollTop);
  const viewTop = () => sc.getBoundingClientRect().top;
  const visibleRow = () => [...sc.querySelectorAll("tr[data-right-key], tr[data-left-key]")].find((tr) => { const r = tr.getBoundingClientRect(); return r.height > 0 && r.top >= viewTop() + 100 && r.bottom <= viewTop() + sc.clientHeight - 100; });
  // A read must see what a frame painted (see paintedReads).
  const { framePainted, settledRead, stop } = paintedReads(sc);
  let maxScrollJumpPx = 0; let frames = 0;
  let tracked = visibleRow(); let last = tracked ? tracked.getBoundingClientRect().top : 0;
  while (sc.scrollTop > 0 && frames < 400) {
    const from = sc.scrollTop;
    sc.scrollTop = Math.max(0, from - 100);
    const moved = from - sc.scrollTop;
    await framePainted(); frames++;
    await settledRead();
    if (tracked && tracked.isConnected) maxScrollJumpPx = Math.max(maxScrollJumpPx, Math.abs(tracked.getBoundingClientRect().top - last - moved));
    tracked = visibleRow(); last = tracked ? tracked.getBoundingClientRect().top : 0;
  }
  stop();
  return { maxScrollJumpPx, scrollFrames: frames };
};
const scrollProbe = async (pxPerFrame, maxFrames, from = 0) => {
  const sc = pane(); sc.scrollTop = from; await wait(800);
  const loaf = []; const po = new PerformanceObserver((l) => loaf.push(...l.getEntries())); po.observe({ type: "long-animation-frame" });
  const intervals = []; let maxRows = rows(); let prev = await frame(); const startTop = sc.scrollTop;
  for (let i = 0; i < maxFrames && sc.scrollTop + sc.clientHeight < sc.scrollHeight - 2; i++) {
    sc.scrollTop += pxPerFrame; const now = await frame(); intervals.push(now - prev); prev = now; maxRows = Math.max(maxRows, rows());
  }
  await wait(300); po.disconnect();
  return { scrolledPx: sc.scrollTop - startTop, maxFrameMs: Math.max(0, ...intervals), p95FrameMs: pct(intervals, 0.95), longFrames: loaf.filter((f) => f.duration > 50).length, maxMountedRows: maxRows };
};
/** The Inspector's Artifacts tab, its list, a row by name, and the open reader (spec §5.4). */
const artifactsTab = () => document.querySelector('[role="tab"][aria-label^="Artifacts"]');
const artifactList = () => document.querySelector('[role="group"][aria-label="Artifact list"]');
const artifactRow = (name) => [...document.querySelectorAll("[data-artifact-key]")].find((b) => b.textContent.includes(name));
const reader = () => document.querySelector('section[aria-label="Open artifact"]');
/**
 * While an artifact is open the list folds into the switcher's bar (spec §5.4): its trigger opens
 * the same list in a popover, mounted only while open. The bar carries the list's busy and stale
 * cues, so "the list" below is whichever of the two shows.
 */
const artifactSwitcher = () => document.querySelector('[role="group"][aria-label="Artifact switcher"]');
const switcherTrigger = () => artifactSwitcher()?.querySelector('button[aria-label^="Switch artifact:"]') ?? null;
const switcherPopover = () => document.querySelector('[role="dialog"][aria-label="All artifacts"]');
const listOrBar = () => artifactList() ?? artifactSwitcher();
/** Opens the switcher's popover; resolves once its list is in. */
const openSwitcher = async () => { if (!artifactList()) { switcherTrigger().click(); await until(() => switcherPopover() && artifactList()); } };
/** Escape from inside the popover; resolves once it is gone and focus is back on the trigger. */
const closeSwitcher = async () => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await until(() => !switcherPopover() && document.activeElement === switcherTrigger()); };
/** The open artifact's title: its heading wraps the switcher's trigger, named by the title (F10). */
const readerTitle = () => { const heading = artifactSwitcher()?.querySelector('[role="heading"][aria-level="4"]'); return document.getElementById(heading?.getAttribute("aria-labelledby") ?? "")?.textContent ?? ""; };
/** Close: the switcher bar's last control, outside the reader's scroller (F10). */
const closeButton = () => artifactSwitcher()?.querySelector('button[aria-label="Close artifact"]') ?? null;
const showAll = () => [...(reader()?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim().startsWith("Show all"));
/**
 * Throws when the artifact list scrolls sideways: a control wider than its box (a text button in
 * the 22px xs icon square, item 5) pushes the list's scroll width past its client width.
 */
const assertNoListOverflow = (where) => { const sc = document.querySelector("[data-artifact-list-scroll]"); if (!sc) throw new Error("no artifact list at " + where); if (sc.scrollWidth > sc.clientWidth) throw new Error("the artifact list overflows sideways at " + where + ": scrollWidth " + sc.scrollWidth + " > clientWidth " + sc.clientWidth); };
/** The author filter's trigger: the filter row's menu button (its shown text is the picked author). */
const authorTrigger = () => document.querySelector('[data-artifact-list-scroll] [aria-haspopup="menu"]');
/** Picks an author in the list's filter (null for "Any author"); resolves once the trigger shows it. */
const pickAuthor = async (pick) => { await until(() => authorTrigger()); authorTrigger().click(); await until(() => document.querySelector('[role="menuitemradio"]')); const items = [...document.querySelectorAll('[role="menuitemradio"]')]; const item = pick === null ? items[0] : pick(items.slice(1).map((i) => i.textContent.trim())); const el = typeof item === "string" ? items.find((i) => i.textContent.trim() === item) : item; el.click(); const want = el.textContent.trim(); await until(() => authorTrigger().textContent.trim() === want && !document.querySelector('[role="menuitemradio"]')); };
/** The longest login in the author menu: the widest the filter row gets. */
const longestAuthor = (logins) => logins.reduce((a, b) => (b.length > a.length ? b : a));
const openArtifactsTab = async () => { await until(() => artifactsTab()); if (artifactsTab().getAttribute("aria-selected") !== "true") artifactsTab().click(); await until(() => listOrBar() && !listOrBar().hasAttribute("aria-busy")); };
/**
 * Opens the named artifact from the list, or from the switcher's popover while another is open;
 * resolves once its body has rendered (ready) and the popover is gone.
 */
const openArtifact = async (name, ready) => {
  await until(() => artifactRow(name) || switcherTrigger());
  const shown = (switcherTrigger()?.getAttribute("aria-label") ?? "").startsWith("Switch artifact: " + name + ",");
  if (!shown && artifactRow(name)?.getAttribute("aria-current") !== "true") {
    if (!artifactRow(name)) { await openSwitcher(); await until(() => artifactRow(name)); }
    artifactRow(name).click();
  }
  await until(() => readerTitle().includes(name) && ready() && !switcherPopover());
};
/** Back to the Inspector's default (open, on Conversation), as every other scenario expects it. */
const restoreInspector = async () => { const convo = document.querySelector('[role="tablist"][aria-label="Inspector tabs"] [role="tab"][aria-label^="Conversation"]'); if (convo && convo.getAttribute("aria-selected") !== "true") { convo.click(); await wait(300); } };
const waitForObservationWindow = async (idleMs = 2000, timeoutMs = 25000) => {
  await until(() => window.__purrPerf && window.__purrPerf.fetching() === 0, timeoutMs);
  let lastSeq = window.__purrPerf.requests().at(-1)?.seq ?? 0;
  let since = performance.now();
  while (performance.now() - since < idleMs) {
    await wait(100);
    const latest = window.__purrPerf.requests(lastSeq);
    const currentSeq = latest.at(-1)?.seq ?? lastSeq;
    if (currentSeq !== lastSeq || window.__purrPerf.fetching() > 0) {
      lastSeq = currentSeq;
      since = performance.now();
      await until(() => window.__purrPerf.fetching() === 0, timeoutMs);
    }
  }
};
`;

/**
 * In-page: the centre of a gutter action host well inside the pane's viewport,
 * remembered as `window.__perfPointer` for the scenario body; the driver moves
 * the mouse there.
 */
export const POINTER_OVER_GUTTER = String.raw`(() => {
  const sc = document.querySelector(".diff");
  const view = sc.getBoundingClientRect();
  const host = [...sc.querySelectorAll("[data-action-host]")].find((cell) => {
    const box = cell.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.top >= view.top + 100 && box.bottom <= view.bottom - 100 && box.left >= view.left && box.right <= view.right;
  });
  if (!host) throw new Error("no gutter action host in view");
  const box = host.getBoundingClientRect();
  window.__perfPointer = { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
  return window.__perfPointer;
})()`;

/**
 * The initial load, timed to the first highlighted line of the big file, then a file switch.
 * `root` is the checkout being measured (HEAD, or the base with --base); each run boots its own
 * fixture from it, so the highlight cache starts cold. `artifactsOnMainPr`: the PR carries
 * artifacts, so discovery (spec §7) answers with them during the load.
 */
const timeToColour =
  (name, { artifactsOnMainPr = false } = {}) =>
  async ({ chrome, root }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purr-ttc-"));
    let server;
    let tabTargetId;
    try {
      server = await bootFixture({
        root,
        port: await getFreePort(),
        dir: path.join(dir, "fixture"),
        artifactsOnMainPr,
      });
      const { targetId, sessionId } = await chrome.createTarget();
      tabTargetId = targetId;
      const send = (method, params) => chrome.send(method, params, sessionId);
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
          awaitPromise: true,
          returnByValue: true,
          timeout: 180_000,
        });
        if (res.exceptionDetails)
          throw new Error(
            `${name}: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`,
          );
        return res.result.value;
      };

      const navUrl = `${server.url}${hashFor({ file: BIG_FILE })}`;
      await send("Page.navigate", { url: navUrl });
      let ready = null;
      for (let i = 0; i < 200 && !ready; i++) {
        await new Promise((r) => setTimeout(r, 25));
        ready = await evaluate("document.readyState !== 'loading' ? true : null").catch(() => null);
      }
      const selBig = `table[data-path="${BIG_FILE}"] [class*="hl-"], table[data-path="${BIG_FILE}"] [class*="hljs-"]`;
      const firstColourMs = await evaluate(`new Promise((resolve) => {
        const started = performance.now();
        const tick = () => {
          if (document.querySelector(${JSON.stringify(selBig)})) return resolve(performance.now());
          if (performance.now() - started > 60000) return resolve(null);
          requestAnimationFrame(tick);
        };
        tick();
      })`);
      if (firstColourMs === null) {
        throw new Error(`${name}: timeout waiting for first colour on ${BIG_FILE}`);
      }

      const switchFile = `${APP_DIR}/mod-11.ts`;
      const selSwitch = `table[data-path="${switchFile}"] [class*="hl-"], table[data-path="${switchFile}"] [class*="hljs-"]`;
      const switchColourMs = await evaluate(`(async () => {
        const t0 = performance.now();
        location.hash = ${JSON.stringify(hashFor({ file: switchFile }))};
        const t = await new Promise((resolve) => {
          const started = performance.now();
          const tick = () => {
            if (document.querySelector(${JSON.stringify(selSwitch)})) return resolve(performance.now());
            if (performance.now() - started > 60000) return resolve(null);
            requestAnimationFrame(tick);
          };
          tick();
        });
        return t === null ? null : t - t0;
      })()`);
      if (switchColourMs === null) {
        throw new Error(`${name}: timeout waiting for switch colour on ${switchFile}`);
      }

      if (artifactsOnMainPr) {
        // Discovery must have answered, or this measured the load without it.
        const discovered = await evaluate(`(async () => { ${HELPERS}
          await until(() => artifactsTab()?.getAttribute("aria-label") === "Artifacts, 3 artifacts", 30000);
          return true;
        })()`);
        if (discovered !== true) throw new Error(`${name}: discovery never answered`);
        // §7's shape: one discovery request, after the diff's first paint; no scope list (the
        // tab is closed). Request times are Date.now(); first colour is on the page's clock.
        const shape = await evaluate(`(() => {
          const requests = window.__purrPerf.requests();
          const newest = requests.filter((r) => r.route === "artifacts/newest");
          const firstDiff = requests.find((r) => r.route === "diff");
          return {
            newest: newest.length,
            scoped: requests.filter((r) => r.route === "artifacts").length,
            newestAt: newest[0]?.at ?? null,
            firstDiffAt: firstDiff?.at ?? null,
            firstColourAt: performance.timeOrigin + ${firstColourMs},
          };
        })()`);
        if (shape.newest !== 1) throw new Error(`${name}: ${shape.newest} discovery requests`);
        if (shape.scoped !== 0) throw new Error(`${name}: ${shape.scoped} scope-list requests`);
        if (shape.firstDiffAt === null || shape.newestAt < shape.firstDiffAt) {
          throw new Error(`${name}: discovery went out before the diff (${JSON.stringify(shape)})`);
        }
        console.error(
          `${name}: discovery ${(shape.newestAt - shape.firstColourAt).toFixed(0)} ms after first colour, ${shape.newestAt - shape.firstDiffAt} ms after the first diff request`,
        );
      }
      return { firstColourMs, switchColourMs };
    } finally {
      if (tabTargetId) {
        await chrome.send("Target.closeTarget", { targetId: tabTargetId }).catch(() => {});
      }
      await server?.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

/**
 * Commit stepping on the artifact PR: `]` through its four commits with nothing cached in the
 * client (cold; from the second run on the server's artifact cache is warm, which is accepted),
 * then `[` back to the head and `]` through them again (warm). Each step is settled in full (the
 * scope changed, nothing fetching, the list's own answer, a quiet layout) before the next.
 *
 * With the tab open the list and the reader no longer show together (spec §5.4: an open artifact
 * folds the list into the switcher's bar), so the tab-open scenario steps twice, each pass in a
 * freshly loaded page so that both have cold steps: once with the full list and no artifact open
 * (`fullList`), once with the log open under the bar. See `artifactsCommitStepping`.
 *
 * - coldDiffStepMs / warmDiffStepMs (budgeted; diffStepMs, their max, is reported unbudgeted):
 *   context-switch's signal, the diff pane's last mutation after the key, from a
 *   MutationObserver held through the whole step (a network gap can't end it early). Diff
 *   mutations are told apart by their place under `.diff`, so a replaced pane still counts.
 * - listReadyMs (full-list pass): the first frame at which the new scope's own list answer is in
 *   the cache and the full list's cues say so (not busy, no row's relation marked stale). It times
 *   the whole list rendering, every row, never the lighter bar.
 * - readerReadyMs (log-open pass, unbudgeted): the first frame at which the reader shows the log's
 *   version for the new scope (its heading names the commit).
 *
 * `artifactsTab: false` is the control: the Inspector stays open on Conversation.
 */
const commitStepping = ({ artifactsTab, fullList = false }) => String.raw`
      await until(() => pane());
      if (new URLSearchParams(location.hash.slice(1)).get("commit") !== null) throw new Error("not on the head scope: " + location.hash);
      await setContext("3 lines");
      await until(() => rows() > 0);
      const tabOpen = ${artifactsTab};
      // Which pass of the tab-open scenario: the full list (no artifact open), or the log open.
      const listPass = tabOpen && ${fullList};
      const readerPass = tabOpen && !listPass;
      if (listPass) {
        await openArtifactsTab();
        // The tab opens on its first artifact: Close it, so the full list shows and stays.
        await until(() => artifactList() || reader());
        closeButton()?.click();
        await until(() => artifactList() && !reader() && !artifactSwitcher());
      } else if (readerPass) {
        await openArtifactsTab();
        await openArtifact(${JSON.stringify(ARTIFACT_LOG)}, () => showAll());
      } else {
        await restoreInspector();
        if (artifactsTab()?.getAttribute("aria-selected") === "true") throw new Error("the Artifacts tab is open in the control");
      }
      await waitForObservationWindow(1000);
      const root = document.querySelector("main[data-layout]");
      const content = document.querySelector("section[data-content]");
      const scopeOf = () => new URLSearchParams(location.hash.slice(1)).get("commit");
      const diffSig = () => (pane()?.scrollHeight ?? 0) + "#" + [...(pane()?.querySelectorAll("tr[data-right-key], tr[data-left-key]") ?? [])].slice(0, 30).map((tr) => (tr.dataset.rightKey ?? "") + "/" + (tr.dataset.leftKey ?? "") + ":" + tr.textContent.slice(0, 80)).join("|");
      const inDiff = (rec) => {
        const el = rec.target.nodeType === 1 ? rec.target : rec.target.parentElement;
        if (el && el.closest(".diff")) return true;
        for (const n of rec.addedNodes) if (n.nodeType === 1 && (n.matches(".diff") || n.querySelector(".diff"))) return true;
        return false;
      };
      // A row chunk going back to its placeholder (lib/chunkRecycler.ts): the band's housekeeping
      // after the step, flushed on an animation frame and rendered at default priority, which
      // React does not let interrupt the reader's transition. Such a flush that lands while the
      // transition yields renders right after the reader's commit, in the same task, beside the
      // sync update the new body schedules as it mounts (useMentionHovercards' ref), so it can
      // share the swap's observer batch or follow it. It is not the step's diff render.
      const recycled = (rec) => rec.target.nodeType === 1 && rec.target.matches("tbody.row-chunk-placeholder");
      // The log's version per scope: its heading names the commit (the head's is the last).
      const logCommit = new Map([[null, 4]]);
      const visited = [];
      const step = async (key, coldIndex) => {
        const from = scopeOf(); const sigBefore = diffSig();
        const seq = window.__purrPerf.requests().at(-1)?.seq ?? 0;
        let lastDiff = null;
        const mo = new MutationObserver((list) => { const t = performance.now(); if (list.some(inDiff)) lastDiff = t; });
        mo.observe(content, { subtree: true, childList: true, attributes: true, characterData: true });
        // The reader body's own changes (not its header, not the stale mark on its wrapper), and
        // whether one ever arrives in the same observer batch as the step's diff render (recycling
        // aside). One batch is one task: a commit, and any React flushes synchronously after it.
        // Spec §7 keeps the reader's swap out of the diff's commit.
        let readerBodyAt = null; let bodyWithDiff = false; let lastStepDiff = null;
        const inStepDiff = (rec) => inDiff(rec) && !recycled(rec);
        const inBody = (rec) => {
          const el = rec.target.nodeType === 1 ? rec.target : rec.target.parentElement;
          const body = el?.closest("[data-artifact-content]");
          return body != null && !(rec.type === "attributes" && rec.target === body);
        };
        const order = new MutationObserver((list) => {
          const t = performance.now();
          const body = list.some(inBody);
          const diff = list.some(inStepDiff);
          if (body) readerBodyAt = t;
          if (diff) lastStepDiff = t;
          if (body && diff) bodyWithDiff = true;
        });
        if (readerPass) order.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
        const t0 = performance.now();
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
        // Frame-polled readiness of the full list (list pass) or the reader (log-open pass).
        const ready = tabOpen ? (async () => {
          let listAt = null; let readerAt = null;
          while (listPass ? listAt === null : readerAt === null) {
            const now = await frame();
            if (now - t0 > 20000) throw new Error("the artifacts never settled for " + scopeOf() + " (list " + listAt + ", reader " + readerAt + ")");
            const scope = scopeOf();
            if (scope === from) continue;
            if (coldIndex !== undefined && !logCommit.has(scope)) logCommit.set(scope, coldIndex + 1);
            if (listPass && listAt === null) {
              // The full list's own readiness (see listReadyMs): never the bar.
              const list = artifactList();
              if (!list || reader()) throw new Error("the full list did not stay on the step to " + scope);
              if (list && !list.hasAttribute("aria-busy") && !list.querySelector("[data-stale]") &&
                window.__purrPerf.entries().some((e) => e.queryKey[2] === "artifacts" && e.queryKey[3] === "scope" && e.queryKey[4] === (scope ?? "head") && e.dataArrived)) listAt = now - t0;
            }
            if (readerPass && readerAt === null && reader()?.querySelector("h1")?.textContent.includes("commit " + logCommit.get(scope))) readerAt = now - t0;
          }
          return { listAt, readerAt };
        })() : Promise.resolve({ listAt: null, readerAt: null });
        await until(() => scopeOf() !== from, 5000);
        const { listAt, readerAt } = await ready;
        await until(() => window.__purrPerf.fetching() === 0 && (!tabOpen || (listOrBar() && !listOrBar().hasAttribute("aria-busy"))));
        await quiet(root, 300);
        mo.disconnect(); order.disconnect();
        if (lastDiff === null) throw new Error("no diff mutation on the step to " + scopeOf());
        if (rows() === 0 || diffSig() === sigBefore) throw new Error("the diff did not change on the step to " + scopeOf());
        // The log has a version on every commit: the reader must still show it.
        if (readerPass && !readerTitle().includes(${JSON.stringify(ARTIFACT_LOG)})) throw new Error("the reader left the log at " + scopeOf() + ": " + readerTitle());
        visited.push(scopeOf());
        const listed = window.__purrPerf.requests(seq).some((r) => r.route === "artifacts");
        return { diffMs: lastDiff - t0, listAt, readerAt, listed, readerBodyAt, lastStepDiff, bodyWithDiff, to: scopeOf() };
      };
      const cold = []; const warm = [];
      for (let i = 0; i < 4; i++) { const s = await step("]", i); if (tabOpen && !s.listed) throw new Error("a cold step read no scope list"); cold.push(s); }
      for (let i = 0; i < 4; i++) warm.push(await step("["));
      for (let i = 0; i < 4; i++) warm.push(await step("]"));
      // Every warm step swaps the log's version (one per commit): that swap must land after the
      // step's diff render (its last mutation, chunk recycling aside), in a commit of its own (spec
      // §7). A batching regression would put it back in the diff's commit, which a ~150 ms budget
      // against a ~115 ms control misses.
      if (readerPass) {
        for (const s of warm) {
          if (s.readerBodyAt === null) throw new Error("the reader's body did not change on the warm step to " + s.to);
          if (s.lastStepDiff === null) throw new Error("no diff mutation but chunk recycling on the warm step to " + s.to);
          if (s.bodyWithDiff) throw new Error("the reader's body changed in the same commit as the diff on the warm step to " + s.to);
          if (s.readerBodyAt <= s.lastStepDiff) throw new Error("the reader's body changed before the diff's last mutation on the warm step to " + s.to + " (" + Math.round(s.readerBodyAt - s.lastStepDiff) + " ms)");
        }
      }
      if (new Set(visited.filter((v) => v !== null)).size < 4) throw new Error("stepped through fewer than 4 commits: " + visited.join(", "));
      // The PR keeps its scope across tabs: back to the head, so the next run starts there.
      while (scopeOf() !== null) await step("[");
      await restoreInspector();
      const max = (xs, f) => Math.max(...xs.map(f));
      const all = [...cold, ...warm];
      const diff = { diffStepMs: max(all, (s) => s.diffMs), coldDiffStepMs: max(cold, (s) => s.diffMs), warmDiffStepMs: max(warm, (s) => s.diffMs) };
      if (listPass) return { ...diff, listReadyMs: max(all, (s) => s.listAt), coldListReadyMs: max(cold, (s) => s.listAt), warmListReadyMs: max(warm, (s) => s.listAt) };
      if (readerPass) return { ...diff, readerReadyMs: max(all, (s) => s.readerAt) };
      return diff;`;

/**
 * The tab-open stepping scenario's two passes (see commitStepping), each in a freshly loaded page
 * so the client cache starts empty: the full list first, then the log open under the bar. The
 * diff's step times are the worse of the two passes; listReadyMs comes from the first,
 * readerReadyMs from the second.
 */
const artifactsCommitStepping = async ({ send, evaluate, url }) => {
  const pass = (body) => evaluate(`(async () => { ${HELPERS}\n${body}\n})()`);
  const list = await pass(commitStepping({ artifactsTab: true, fullList: true }));
  // A fresh document: nothing in the client's cache, so the log-open pass has its own cold steps.
  await send("Page.navigate", { url: "about:blank" });
  await send("Page.navigate", { url: `${url}${ARTIFACT_HASH}` });
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const withReader = await pass(commitStepping({ artifactsTab: true }));
  const worse = (metric) => Math.max(list[metric], withReader[metric]);
  return {
    diffStepMs: worse("diffStepMs"),
    coldDiffStepMs: worse("coldDiffStepMs"),
    warmDiffStepMs: worse("warmDiffStepMs"),
    listReadyMs: list.listReadyMs,
    coldListReadyMs: list.coldListReadyMs,
    warmListReadyMs: list.warmListReadyMs,
    readerReadyMs: withReader.readerReadyMs,
  };
};

/** The removals PR (#44) on its large file, or on that file's folder. */
const removalsHash = ({ view, dir }) =>
  `#pr=${encodeURIComponent(locatorOf(REMOVALS_PR))}&file=${encodeURIComponent(REMOVALS_FILE)}&view=${view}${dir === undefined ? "" : `&dir=${encodeURIComponent(dir)}`}`;

/** In-page, after HELPERS: the folded lines for code a push removed. */
const REMOVALS_HELPERS = String.raw`
/** Undefined in a checkout from before removed lines showed. */
const removedToggle = () => button("Removed");
const spots = () => [...pane().querySelectorAll("tr[data-removal-key]:not([data-removed-line])")];
const spotOf = (text) => spots().find((tr) => tr.textContent.includes(text));
const toggleOf = (spot) => spot.querySelector("button[aria-expanded]");
const removalsReady = async (context) => {
  await until(() => pane());
  if (!removedToggle()) return false;
  if (removedToggle().getAttribute("aria-pressed") !== "true") removedToggle().click();
  await until(() => rows() > 0 || button("Load diff"));
  await loadAllInView();
  await setContext(context);
  await until(() => rows() > 0 && spots().length > 0);
  await heightSettled(pane(), 1000);
  return true;
};
/** Scrolls from part of the way down until the folded line that holds text is mounted. */
const scrollToSpot = async (text, part = 0.85) => {
  const sc = pane();
  for (sc.scrollTop = sc.scrollHeight * part; !spotOf(text); sc.scrollTop += 600) {
    if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2) throw new Error("no folded line with " + text);
    await painted();
  }
  return spotOf(text);
};
`;

/** The first line of the 3,000-line block: what its folded line shows. */
const BLOCK_TEXT = "const block1 ";

/**
 * In-page: how far the line being read moves while something changes above it. Every painted frame
 * is read, not only the last, and the line must stay in the document.
 */
const REMOVALS_DRIFT = String.raw`
const drift = (window.__drift ??= { max: 0, steps: [] });
const sc = pane();
const { framePainted, settledRead } = paintedReads(sc);
/** Where the reading starts: below the pane's top, or the header that sticks to it. */
const readingTop = () => {
  const top = sc.getBoundingClientRect().top;
  const heads = [...sc.querySelectorAll("[data-section-head]")].map((head) => head.getBoundingClientRect());
  return Math.max(top, ...heads.filter((box) => box.top <= top + 1 && box.bottom > top).map((box) => box.bottom));
};
/** Rows of the file's own code, by their text: a push renumbers them. */
const NAME = /const ((?:rule|scope)\d+) /;
const codeRows = () => [...sc.querySelectorAll("tr[data-right-key]:not([data-removal-key])")].filter((tr) => NAME.test(tr.textContent));
const nameOf = (tr) => NAME.exec(tr.textContent)[1];
const rowNamed = (name) => codeRows().find((tr) => nameOf(tr) === name);
const firstRead = () => codeRows().find((tr) => tr.getBoundingClientRect().top >= readingTop() - 0.5);
/** Puts the code row of that name, which is mounted, at the top of what is read. */
const readFrom = async (name) => {
  for (let i = 0; i < 3; i++) {
    sc.scrollTop += rowNamed(name).getBoundingClientRect().top - readingTop() - 1;
    await quiet(sc, 300);
  }
  await wait(700); // past any hold
  if (nameOf(firstRead()) !== name) throw new Error("not reading " + name + " but " + nameOf(firstRead()));
};
/** Reads from the first code row below the element; answers its name. */
const readBelow = async (element) => {
  const name = nameOf(codeRows().find((tr) => element.compareDocumentPosition(tr) & Node.DOCUMENT_POSITION_FOLLOWING));
  await readFrom(name);
  return name;
};
const click = (cell) => { for (const type of ["mousedown", "mouseup"]) cell.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 })); cell.click(); };
const focusLine = async (name) => { click([...rowNamed(name).querySelectorAll("td.num")].at(-1)); await quiet(sc, 300); };
const change = async (label, name, act, isDone) => {
  await framePainted(); await settledRead();
  const before = rowNamed(name).getBoundingClientRect().top;
  let moved = 0;
  const read = async () => {
    await framePainted(); await settledRead();
    const row = rowNamed(name);
    if (!row) throw new Error(label + ": the line being read left the document");
    moved = Math.max(moved, Math.abs(row.getBoundingClientRect().top - before));
  };
  await act();
  const start = performance.now();
  while (!isDone()) {
    if (performance.now() - start > 20000) throw new Error(label + ": never happened");
    await read();
  }
  for (const until = performance.now() + 700; performance.now() < until; ) await read();
  drift.max = Math.max(drift.max, moved);
  drift.steps.push(label + ":" + moved.toFixed(2));
  return moved;
};
/** The block's own row: folded it shows the block's first line, and it is the only one opened. */
const blockSpot = () => spotOf(${JSON.stringify(BLOCK_TEXT)}) ?? spots().find((tr) => toggleOf(tr)?.getAttribute("aria-expanded") === "true");
/** The block's rows are part of the pane's height. */
const isTall = (height) => sc.scrollHeight >= height + ${REMOVED_BLOCK_LINES} * 20 - 100;
`;

/** In-page: everything but the push, in one view; leaves the reader below the block. */
const removalsDriftSteps = (view) => String.raw`
if (!(await removalsReady(${JSON.stringify(view.context)}))) return false;
${REMOVALS_DRIFT}
const label = (step) => ${JSON.stringify(view.name)} + "-" + step;
const toggleAround = async (step, name) => {
  await focusLine(name);
  await change(label(step + "-off"), name, () => removedToggle().click(), () => spots().length === 0);
  await change(label(step + "-on"), name, () => removedToggle().click(), () => spots().length > 0);
};
if (${view.dir !== undefined}) {
  // The next file's lines, below everything the toggle takes from this one.
  const next = () => sc.querySelector('[data-section-path="${AFTER_REMOVALS_FILE}"]');
  await until(() => next());
  sc.scrollTop += next().getBoundingClientRect().top - sc.getBoundingClientRect().top;
  await until(() => next().querySelector("tr[data-right-key]"));
  await toggleAround("toggle-next-file", await readBelow(next()));
}
await scrollToSpot(${JSON.stringify(BLOCK_TEXT)});
const name = await readBelow(blockSpot());
await toggleAround("toggle", name);

const height = sc.scrollHeight;
await readBelow(blockSpot());
await change(label("open"), name, () => toggleOf(blockSpot()).click(), () => isTall(height));
await change(label("close"), name, () => toggleOf(blockSpot()).click(), () => !isTall(height));
await change(label("open-again"), name, () => toggleOf(blockSpot()).click(), () => isTall(height));

// The end of the removal comes into view, and Shift+R reviews the two lines a drag selected.
const removedRows = () => [...sc.querySelectorAll("tr[data-removed-line]")];
const back = readingTop() - removedRows().at(-5).getBoundingClientRect().top;
sc.scrollTop -= back;
await quiet(sc, 300);
await wait(700);
const cellAt = (fromEnd) => removedRows().at(-fromEnd).querySelector("td.num");
/** Whether the third line from the end has been reviewed. */
const isPartDone = () => cellAt(3).closest("tr").matches('[data-reviewed="true"], :has([data-reviewed="true"])');
const pointer = (type, target, box) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, buttons: 1, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 }));
await change(label("review-part"), name, () => {
  const from = cellAt(4);
  const to = cellAt(3);
  pointer("pointerdown", from, from.getBoundingClientRect());
  pointer("pointermove", window, to.getBoundingClientRect());
  pointer("pointerup", window, to.getBoundingClientRect());
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "R", shiftKey: true, bubbles: true }));
}, isPartDone);

// Then all of it, by its own box, with the removal wholly above. Its row stays mounted while it has
// the focus, which the drag took: it is pressed again first.
const readAt = sc.scrollTop + back;
sc.scrollTop -= ${REMOVED_BLOCK_LINES} * 20;
await until(() => blockSpot());
blockSpot().click();
await quiet(sc, 300);
// Rows drawn on the way can be taller than they were taken for, so the line is not quite there.
for (sc.scrollTop = readAt; !rowNamed(name); sc.scrollTop += 300) {
  if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2) throw new Error("no line " + name);
  await painted();
}
await readFrom(name);
await change(label("review-all"), name, () => {
  const box = blockSpot()?.querySelector('input[type="checkbox"]');
  if (!box) throw new Error("the open removal's own row is not mounted");
  box.click();
}, () => !blockSpot() && !isTall(height));

// Undone, so the next view starts as this one did. Undo goes to what it brought back, on purpose,
// so it is not measured.
const undo = async (isDone) => {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "u", bubbles: true }));
  await until(isDone);
  await quiet(sc, 1000);
};
await undo(() => isTall(height));
await undo(() => !isPartDone());
// The push comes with the removal open. With less than the whole file shown, the few lines around it
// are read again at the new head, and gone until then: the reader is on the next hunk.
const lastRemoved = removedRows().at(-1);
const nextHunk = [...sc.querySelectorAll("tr[data-hunk-head]")].find((head) => lastRemoved.compareDocumentPosition(head) & Node.DOCUMENT_POSITION_FOLLOWING);
await readBelow(nextHunk ?? lastRemoved);
return true;
`;

/** In-page: the reader refreshes after a push that took one more line from above. */
const removalsPushStep = (view, { head, text }) => String.raw`
${REMOVALS_DRIFT}
const name = nameOf(firstRead());
const isAtHead = () => sc.querySelector('table[data-path="${REMOVALS_FILE}"]')?.dataset.revRight === "${head}";
await change(${JSON.stringify(`${view.name}-push`)}, name, () => document.querySelector('button[aria-label="Refresh"]').click(), isAtHead);
if (!sc.querySelector("tr[data-removed-line]")) throw new Error("the push folded the open removal");
await scrollToSpot(${JSON.stringify(text)}, 0.5);
return drift;
`;

/**
 * Nothing a removal does moves the line being read: 300 single lines and one block of 3,000 that a
 * push took after the review, toggled, opened, closed, reviewed in part and in full, and added to
 * by another push. Its fixture is its own, so every run starts from the same reviews and the same head.
 */
const removalsDrift = async ({ send, evaluate, root }) => {
  const views = [
    { name: "unified", view: "unified", context: "Full" },
    { name: "split", view: "split", context: "3 lines" },
    { name: "folder", view: "split", context: "Full", dir: REMOVALS_DIR },
  ];
  const inPage = (body) =>
    evaluate(`(async () => { ${HELPERS}\n${REMOVALS_HELPERS}\n${body}\n})()`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purr-removals-"));
  const server = await bootFixture({
    root,
    port: await getFreePort(),
    dir: path.join(dir, "fixture"),
  });
  try {
    let maxDriftPx = 0;
    for (const view of views) {
      await send("Page.navigate", { url: "about:blank" });
      await send("Page.navigate", { url: `${server.url}${removalsHash(view)}` });
      await new Promise((resolve) => setTimeout(resolve, 2500));
      if (!(await inPage(removalsDriftSteps(view)))) return {};
      const result = await inPage(removalsPushStep(view, server.pushRemoval()));
      const moved = result.steps.filter((step) => !step.endsWith(":0.00"));
      if (moved.length > 0) throw new Error(`the line being read moved: ${moved.join(", ")}`);
      maxDriftPx = Math.max(maxDriftPx, result.max);
    }
    return { maxDriftPx };
  } finally {
    await send("Page.navigate", { url: "about:blank" });
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

export const SCENARIOS = [
  {
    name: "single-full-scroll",
    hash: hashFor({ file: BIG_FILE }),
    heap: true,
    body: String.raw`
      await until(() => pane());
      await loadAllInView();
      await setContext("Full");
      await until(() => rows() > 0);
      return scrollProbe(100, 600);`,
  },
  {
    name: "markdown-scroll",
    hash: `#pr=${PR}&file=${encodeURIComponent(BIG_MD)}&view=unified`,
    heap: true,
    setup: String.raw`
      await until(() => pane());
      await until(() => document.querySelector(".md-diff-table") && rows() > 0);
      button("Raw").click();
      await until(() => !document.querySelector(".md-diff-table"));
      await wait(100);
      const t0 = performance.now();
      button("Rendered").click();
      window.__mdFirstRenderMs = await new Promise((resolve, reject) => {
        const tick = () => {
          if (document.querySelector(".md-diff-table") && rows() > 0) {
            resolve(performance.now() - t0);
            return;
          }
          if (performance.now() - t0 > 20000) {
            reject(new Error("timeout waiting for .md-diff-table"));
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });`,
    body: String.raw`
      const probe = await scrollProbe(100, 600);
      return { firstRenderMs: window.__mdFirstRenderMs, ...probe };`,
  },
  {
    name: "find-scroll",
    hash: hashFor({ file: BIG_FILE }),
    heap: true,
    body: String.raw`
      await until(() => pane());
      await loadAllInView();
      await setContext("Full");
      await until(() => rows() > 0);
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          metaKey: true,
          ctrlKey: !navigator.platform.includes("Mac"),
          bubbles: true,
          cancelable: true,
        }),
      );
      await until(() => document.querySelector('input[aria-label="Find in pane"]'));
      const input = document.querySelector('input[aria-label="Find in pane"]');
      // Semicolon ends 4 of the 6 fixture line shapes, so it matches most rows.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ";");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await until(() => document.querySelector("mark.find-match"));
      await wait(300);
      return scrollProbe(100, 600);`,
  },
  {
    name: "folder-full-scroll",
    hash: hashFor({ file: `${APP_DIR}/mod-00.ts`, dir: APP_DIR }),
    heap: true,
    body: String.raw`
      await until(() => pane());
      await setContext("Full");
      await until(() => rows() > 0);
      return scrollProbe(100, 600);`,
  },
  {
    name: "context-switch",
    hash: hashFor({ file: BIG_FILE }),
    body: String.raw`
      await until(() => pane());
      await loadAllInView();
      await setContext("3 lines");
      await until(() => rows() > 0);
      const sc = pane(); sc.scrollTop = Math.round(sc.scrollHeight * 0.4); await wait(1000);
      const top = () => sc.getBoundingClientRect().top;
      const row = [...document.querySelectorAll("tr[data-right-key]")].find((tr) => { const t = tr.getBoundingClientRect().top - top(); return t > 200 && t < 500; });
      const cell = row.querySelector('td.num[data-side="RIGHT"]') ?? row.querySelector("td.num");
      cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); cell.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 })); cell.click();
      await wait(400);
      const key = row.dataset.rightKey;
      const at = () => document.querySelector('tr[data-right-key="' + key + '"]').getBoundingClientRect().top - top();
      let maxSwitchMs = 0; let maxDriftPx = 0;
      for (let round = 0; round < 2; round++) {
        for (const label of ["12", "Full", "3 lines"]) {
          const before = at(); const t0 = performance.now(); button(label).click();
          const last = await quiet(sc, 300);
          const drift = Math.abs(at() - before);
          if (round === 1) { maxSwitchMs = Math.max(maxSwitchMs, last - t0); maxDriftPx = Math.max(maxDriftPx, drift); }
        }
      }
      return { maxSwitchMs, maxDriftPx };`,
  },
  {
    name: "hover-scroll",
    hash: hashFor({ file: BIG_FILE }),
    // Runs first; then the driver rests the pointer over a visible gutter
    // action host (POINTER_OVER_GUTTER) before the body scrolls under it.
    setup: String.raw`
      await until(() => pane());
      await loadAllInView();
      await setContext("Full");
      await until(() => rows() > 0);
      pane().scrollTop = 0; await wait(800);`,
    pointerOverGutter: true,
    body: String.raw`
      const { x, y } = window.__perfPointer;
      const under = document.elementFromPoint(x, y);
      if (!under || !under.closest(".diff")) throw new Error("the pointer is not over the diff: " + (under ? under.outerHTML.slice(0, 120) : "nothing"));
      await until(() => document.querySelectorAll(".diff .line-actions").length === 1, 3000);
      const probe = await scrollProbe(100, 300);
      return { maxFrameMs: probe.maxFrameMs, p95FrameMs: probe.p95FrameMs };`,
  },
  {
    // Deep-linked to a late file, so the sections and chunks above it have
    // never rendered and their heights are still estimates.
    name: "folder-unmeasured-scroll",
    hash: hashFor({ file: `${APP_DIR}/mod-50.ts`, dir: APP_DIR }),
    body: String.raw`
      await until(() => pane());
      await setContext("Full");
      await until(() => rows() > 0);
      const sc = pane();
      await until(() => sc.querySelector('[data-section-path="${APP_DIR}/mod-50.ts"]'));
      sc.querySelector('[data-section-path="${APP_DIR}/mod-50.ts"]').scrollIntoView({ block: "start" });
      return unmeasuredScrollProbe(sc);`,
  },
  {
    // The same in one 10k-line file: jump (as a scrollbar drag does) near its
    // end, so every chunk above is an estimate.
    name: "single-unmeasured-scroll",
    hash: hashFor({ file: BIG_FILE }),
    body: String.raw`
      await until(() => pane());
      await loadAllInView();
      await setContext("Full");
      await until(() => rows() > 0);
      const sc = pane();
      sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) * 0.85);
      return unmeasuredScrollProbe(sc);`,
  },
  {
    // How honest the scrollbar is before anything has rendered: the folder
    // document's height on load against its height once every section and
    // chunk has rendered once, as a percentage of the latter.
    name: "folder-estimate",
    hash: hashFor({ file: `${APP_DIR}/mod-00.ts`, dir: APP_DIR }),
    body: String.raw`
      await until(() => pane());
      await setContext("Full");
      await until(() => rows() > 0);
      const sc = pane();
      await heightSettled(sc);
      const before = sc.scrollHeight;
      for (let i = 0; i < 4000 && sc.scrollTop + sc.clientHeight < sc.scrollHeight - 2; i++) {
        sc.scrollTop += 600;
        await painted();
      }
      await heightSettled(sc);
      const after = sc.scrollHeight;
      return { estimateErrorPct: (Math.abs(after - before) / after) * 100 };`,
  },
  {
    name: "single-estimate",
    hash: hashFor({ file: BIG_FILE }),
    body: String.raw`
      await until(() => pane());
      await loadAllInView();
      await setContext("Full");
      await until(() => rows() > 0);
      const sc = pane();
      await heightSettled(sc);
      const before = sc.scrollHeight;
      for (let i = 0; i < 4000 && sc.scrollTop + sc.clientHeight < sc.scrollHeight - 2; i++) {
        sc.scrollTop += 600;
        await painted();
      }
      await heightSettled(sc);
      const after = sc.scrollHeight;
      return { estimateErrorPct: (Math.abs(after - before) / after) * 100 };`,
  },
  {
    // A section above the reader changes height outside any row chunk: the
    // gated lockfile's "Load diff" is opened while the reader is further down
    // the document. The reader's row must not move.
    name: "folder-gate-above",
    hash: `#pr=${PR}&file=${encodeURIComponent(`${APP_DIR}/mod-00.ts`)}&view=split&dir=%2F`,
    body: String.raw`
      await until(() => pane());
      await setContext("Full");
      const sc = pane();
      await until(() => sc.querySelector('[data-section-path="${LOCKFILE}"]'));
      await heightSettled(sc);
      const gate = sc.querySelector('[data-section-path="${LOCKFILE}"]');
      // Just past the gated section: it stays mounted (in the near band) while
      // wholly above the viewport, as when "Load diff" was clicked and the
      // reader scrolled on before the diff arrived.
      sc.scrollTop = gate.offsetTop + gate.offsetHeight + 400;
      await heightSettled(sc);
      const view = sc.getBoundingClientRect();
      if (gate.getBoundingClientRect().bottom > view.top) throw new Error("the lockfile section is not above the reader");
      const row = [...sc.querySelectorAll("tr[data-right-key]")].find((tr) => { const r = tr.getBoundingClientRect(); return r.top > view.top + 150 && r.bottom < view.bottom - 150; });
      if (!row) throw new Error("no row in view");
      await painted();
      const before = row.getBoundingClientRect().top;
      const load = [...gate.querySelectorAll("button")].find((b) => b.textContent.trim() === "Load diff");
      if (!load) throw new Error("no Load diff on the lockfile section");
      // Only what frames painted (see paintedReads): the diff renders over
      // several commits, and a read between one and the next frame would lay
      // out a state no frame shows.
      const { framePainted, settledRead, stop } = paintedReads(sc);
      load.click();
      let gateDriftPx = 0;
      const start = performance.now();
      // The row must stay in the document: a drift measured only while it is
      // connected would read a recycled row as no drift at all.
      while (performance.now() - start < 4000) { await framePainted(); await settledRead(); if (!row.isConnected) throw new Error("the reader's row left the document"); gateDriftPx = Math.max(gateDriftPx, Math.abs(row.getBoundingClientRect().top - before)); }
      stop();
      return { gateDriftPx, grew: gate.getBoundingClientRect().height };`,
  },
  {
    name: "prefetch-full",
    hash: hashFor({ file: `${APP_DIR}/mod-30.ts`, dir: APP_DIR }),
    body: String.raw`
      await until(() => pane());
      await setContext("3 lines");
      await until(() => rows() > 0);
      const sc = pane(); sc.scrollTop = Math.round(sc.scrollHeight * 0.5); await wait(2000);
      const mid = sc.getBoundingClientRect().top + sc.clientHeight / 2;
      const section = [...sc.querySelectorAll("[data-section-path]")].find((s) => { const r = s.getBoundingClientRect(); return r.top <= mid && r.bottom >= mid; });
      const visible = section?.dataset.sectionPath ?? "";
      const fetched = [];
      const orig = window.fetch;
      window.fetch = (input, init) => { const u = String(input instanceof Request ? input.url : input); if (u.includes("/diff?") && u.includes(encodeURIComponent(visible))) fetched.push(u); return orig(input, init); };
      const t0 = performance.now(); button("Full").click();
      const last = await quiet(sc, 300);
      window.fetch = orig;
      return { switchMs: last - t0, inViewFetches: fetched.length };`,
  },
  {
    // Last: it leaves this PR's focused line and place (persisted UI state)
    // where its last jump landed, which the scenarios above must not inherit.
    // Holding n (review navigation) across a folder: every press after the
    // first is an auto-repeat, dropped while a step runs, so steps never
    // stack; it must still cross files, or the frames measured nothing.
    //
    // Frame intervals come in whole vsync steps (16.7 ms), so the frame
    // guards count in frames: `droppedFrames` is the gaps of two frames or
    // more among the 70, `maxGapFrames` the longest gap. A percentile or a
    // millisecond maximum of them sits on a step edge (33.3 vs 33, 50.1 vs
    // 50) and flips with Chrome's scheduling.
    // `taskMsPerPress` is the renderer main thread's CPU time (CDP
    // `TaskDuration` in thread ticks) across the presses and the settle after
    // them, per press: it moves with our work in small amounts, not whole
    // frames. Both read the same, unchanged press loop.
    name: "hold-next",
    hash: hashFor({ file: `${APP_DIR}/mod-00.ts`, dir: APP_DIR }),
    run: async ({ send, evaluate }) => {
      await evaluate(`(async () => { ${HELPERS}
        await until(() => pane());
        // The context is a persisted preference an earlier scenario may have
        // left at Full: pin the default, so this measures navigation itself.
        await setContext("3 lines");
        await until(() => rows() > 0);
        await wait(800);
      })()`);
      await send("Performance.enable", { timeDomain: "threadTicks" });
      const taskSeconds = async () =>
        (await send("Performance.getMetrics")).metrics.find((m) => m.name === "TaskDuration").value;
      const presses = 40;
      const before = await taskSeconds();
      const frames = await evaluate(String.raw`(async () => { ${HELPERS}
        const fileOf = () => new URLSearchParams(location.hash.slice(1)).get("file");
        const files = new Set([fileOf()]);
        const loaf = []; const po = new PerformanceObserver((l) => loaf.push(...l.getEntries())); po.observe({ type: "long-animation-frame" });
        const intervals = []; let prev = await frame();
        for (let i = 0; i < ${presses}; i++) {
          document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true, repeat: i % 4 !== 0 }));
          const now = await frame(); intervals.push(now - prev); prev = now;
          files.add(fileOf());
        }
        for (let i = 0; i < 30; i++) { const now = await frame(); intervals.push(now - prev); prev = now; files.add(fileOf()); }
        po.disconnect();
        if (files.size < 3) throw new Error("n did not cross files: " + [...files].join(", "));
        const inFrames = (ms) => Math.round(ms / (1000 / 60));
        return { maxGapFrames: Math.max(0, ...intervals.map(inFrames)), droppedFrames: intervals.filter((ms) => inFrames(ms) >= 2).length, longFrames: loaf.filter((f) => f.duration > 50).length };
      })()`);
      const after = await taskSeconds();
      return { ...frames, taskMsPerPress: ((after - before) * 1000) / presses };
    },
  },
  {
    name: "memory-tabs",
    query: "perfGcMs=1500",
    hash: hashFor({ file: BIG_FILE }),
    // `snapshot`, when given (perf/heapSnapshot.mjs), is awaited once after cycle 3's GC.
    run: async ({ send, evaluate, snapshot }) => {
      const cdpClick = async (selector) => {
        const pos = await evaluate(`(() => {
          const el = document.querySelector('${selector}');
          if (!el) return null;
          const rect = el.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        })()`);
        if (!pos) throw new Error("Element not found: " + selector);
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pos.x, y: pos.y });
        await send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: pos.x,
          y: pos.y,
          button: "left",
          clickCount: 1,
        });
        await new Promise((r) => setTimeout(r, 50));
        await send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: pos.x,
          y: pos.y,
          button: "left",
          clickCount: 1,
        });
      };

      // Precondition check: assert all gcTimes are 1500ms
      await evaluate(`(async () => {
        ${HELPERS}
        await until(() => pane());
        await setContext("Full");
        await loadAllInView();
        await until(() => rows() > 0, 15000);

        // Warm up hashchange routing and PR navigation transitions on #42
        for (let i = 0; i < 2; i++) {
          location.hash = "";
          await wait(300);
          location.hash = "#pr=${PR}";
          await until(() => document.querySelector("[data-pr-number], .pr-number"), 15000);
          await wait(300);
        }

        // Scroll through #42 in warmup so V8 JIT compiles diff row renderers before cycle 1
        const sc = pane();
        if (sc) {
          for (let top = 0; top < 20000; top += 2000) {
            sc.scrollTop = top;
            await wait(50);
          }
          sc.scrollTop = 0;
          await wait(100);
        }
        await until(() => window.__purrPerf);
        const gcs = window.__purrPerf.gcTimes();
        for (const gc of gcs) {
          if (gc !== 1500) throw new Error("Precondition failed: gcTime " + gc + " !== 1500");
        }
        await setContext("3");
        await wait(500);
      })()`);

      // Warmup on #42 and close initial tab via SessionsMenu real close control
      await cdpClick("[data-sessions-trigger], .tb-sessions-trigger");
      await evaluate(`(async () => {
        ${HELPERS}
        await until(() => document.querySelectorAll('[data-sessions-part="close"]').length > 0, 5000);
        const closeBtn = document.querySelector('[data-sessions-part="close"]');
        if (closeBtn) closeBtn.click();
        location.hash = "";
        await wait(1500 + 500);
        await waitForObservationWindow(2000);
      })()`);

      // Warm up background tab Ctrl-click on landing row #42
      await evaluate(`(async () => {
        ${HELPERS}
        await until(() => document.querySelectorAll("[data-browse-row], .pr-browser-row").length > 0, 15000);
      })()`);
      const pos42 = await evaluate(`(() => {
        const row = [...document.querySelectorAll("[data-browse-row], .pr-browser-row")].find((r) =>
          r.innerText.includes("#42"),
        );
        if (!row) return null;
        const rect = row.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      if (pos42) {
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pos42.x, y: pos42.y });
        await send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: pos42.x,
          y: pos42.y,
          button: "left",
          clickCount: 1,
          modifiers: 2,
        });
        await new Promise((r) => setTimeout(r, 50));
        await send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: pos42.x,
          y: pos42.y,
          button: "left",
          clickCount: 1,
          modifiers: 2,
        });
        await new Promise((r) => setTimeout(r, 200));

        // Close #42 background tab via SessionsMenu
        await cdpClick("[data-sessions-trigger], .tb-sessions-trigger");
        await evaluate(`(async () => {
          ${HELPERS}
          await until(() => document.querySelectorAll('[data-sessions-part="close"]').length > 0, 5000);
          const closeBtn = document.querySelector('[data-sessions-part="close"]');
          if (closeBtn) closeBtn.click();
          location.hash = "";
          await wait(1500 + 500);
          await waitForObservationWindow(2000);
        })()`);
      }

      await send("HeapProfiler.collectGarbage");
      await new Promise((r) => setTimeout(r, 100));
      await send("HeapProfiler.collectGarbage");
      await new Promise((r) => setTimeout(r, 100));
      await send("HeapProfiler.collectGarbage");

      const cycleHeaps = [];
      const PERF_GC_MS = 1500;

      for (let cycle = 0; cycle < 3; cycle++) {
        // Record cycle request checkpoint before opening background tabs
        const cpCycle = await evaluate(`window.__purrPerf.requests().at(-1)?.seq ?? 0`);

        // 1. Ensure landing page and open background tabs #107 and #108 via real Ctrl-click in PrBrowser
        await evaluate(`(async () => {
          ${HELPERS}
          if (location.hash !== "") location.hash = "";
          await until(() => document.querySelectorAll("[data-browse-row], .pr-browser-row").length > 0, 15000);
        })()`);

        for (const p of [107, 108]) {
          const pos = await evaluate(`(() => {
            const row = [...document.querySelectorAll("[data-browse-row], .pr-browser-row")].find((r) =>
              r.innerText.includes("#" + ${p}),
            );
            if (!row) throw new Error("Row for PR #" + ${p} + " not found in PrBrowser");
            const rect = row.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          })()`);
          await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pos.x, y: pos.y });
          await send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: pos.x,
            y: pos.y,
            button: "left",
            clickCount: 1,
            modifiers: 2,
          });
          await new Promise((r) => setTimeout(r, 50));
          await send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: pos.x,
            y: pos.y,
            button: "left",
            clickCount: 1,
            modifiers: 2,
          });
          await new Promise((r) => setTimeout(r, 200));
        }

        // 2. View #101 through #106 via URL hash navigation
        await evaluate(`(async () => {
          ${HELPERS}
          // View #101 and wait for full-context idle prefetch
          location.hash = "#pr=${encodeURIComponent(locatorOf(101))}";
          await until(() => {
            const el = document.querySelector("[data-pr-number], .pr-number");
            return el && el.textContent.includes("#101") && pane() && rows() > 0;
          }, 15000);

          // Assert exact full-context diff prefetch was populated on #101
          const fullPrefetchMatchesObservedView = ${fullPrefetchMatchesObservedView.toString()};
          await until(
            () =>
              fullPrefetchMatchesObservedView(window.__purrPerf.entries(), {
                pr: "${locatorOf(101)}",
                path: "src/app/mod-00.ts",
              }),
            10000,
          );

          // View remaining PRs #102 through #106
          for (let p = 102; p <= 106; p++) {
            location.hash = "#pr=" + encodeURIComponent("${locatorOf(0).slice(0, -1)}" + p);
            await until(() => {
              const el = document.querySelector("[data-pr-number], .pr-number");
              return el && el.textContent.includes("#" + p) && pane() && rows() > 0;
            }, 15000);
            await waitForObservationWindow(1000);
          }
          await waitForObservationWindow(2000);
        })()`);

        // Close all tabs via SessionsMenu real close controls
        await cdpClick("[data-sessions-trigger], .tb-sessions-trigger");
        await new Promise((r) => setTimeout(r, 500));
        await evaluate(`(async () => {
          ${HELPERS}
          await until(() => document.querySelectorAll('[data-sessions-part="close"]').length > 0, 15000);
          // Close inactive tabs first while SessionsMenu remains open
          const allCloseBtns = [...document.querySelectorAll('[data-sessions-part="close"]')];
          for (const b of allCloseBtns) {
            const row = b.closest("li, [data-session-row]");
            if (
              !row ||
              (!row.classList.contains("active") &&
                !row.hasAttribute("data-active") &&
                !row.querySelector('[aria-current="true"]'))
            ) {
              b.click();
              await wait(50);
            }
          }
          // Now close the last remaining active tab
          const lastBtn = document.querySelector('[data-sessions-part="close"]');
          if (lastBtn) {
            lastBtn.click();
            await wait(100);
          }
          location.hash = "";

          // Wait for observation window and TanStack GC
          await wait(${PERF_GC_MS + 500});
          await waitForObservationWindow(2000);

          // Assert background tabs never received a session or diff request across the full cycle
          const bgRequests = window.__purrPerf.requests(${cpCycle}).filter((r) =>
            (r.route === "session" || r.route === "diff") &&
            (r.pr === "${locatorOf(107)}" || r.pr === "${locatorOf(108)}"),
          );
          if (bgRequests.length > 0) {
            throw new Error("Background tabs received requests: " + JSON.stringify(bgRequests));
          }

          // Exact assertion: entries() has no entry whose pr is any of #101-#108
          const entries = window.__purrPerf.entries();
          const extraPrEntries = entries.filter((e) => {
            if (!e.pr) return false;
            const match = e.pr.match(/#(\\d+)$/);
            if (!match) return false;
            const n = Number(match[1]);
            return n >= 101 && n <= 108;
          });
          if (extraPrEntries.length > 0) {
            throw new Error("entries survived for closed PRs: " + JSON.stringify(extraPrEntries));
          }
        })()`);

        await send("HeapProfiler.collectGarbage");
        await new Promise((r) => setTimeout(r, 100));
        await send("HeapProfiler.collectGarbage");
        await new Promise((r) => setTimeout(r, 100));
        await send("HeapProfiler.collectGarbage");
        await new Promise((r) => setTimeout(r, 100));
        const { usedSize } = await send("Runtime.getHeapUsage");
        cycleHeaps.push(usedSize / 1e6);
        if (cycle === 2) await snapshot?.({ send });
      }

      const heapC1 = cycleHeaps[0];
      const heapC3 = cycleHeaps[2];
      const growthPct = (heapC3 - heapC1) / heapC1;
      if (growthPct > 0.1) {
        throw new Error(
          `cycleHeaps=${JSON.stringify(cycleHeaps)}: cycle 3 heap (${heapC3.toFixed(2)} MB) exceeded 10% of cycle 1 (${heapC1.toFixed(2)} MB): ${(growthPct * 100).toFixed(1)}%`,
        );
      }

      return { heapAfterCloseMB: heapC3 };
    },
  },
  {
    name: "request-focus",
    hash: hashFor({ file: BIG_FILE }),
    run: async ({ chrome, send, evaluate, targetId }) => {
      // 1. Initial load on #42 and setup inactive panel BEFORE focus checkpoint
      await evaluate(`(async () => {
        ${HELPERS}
        await until(() => pane());
        await loadAllInView();
        await setContext("Full");
        await until(() => rows() > 0);
        await until(() => window.__purrPerf);

        // Setup inactive panel: ensure 2 panels are open
        if (document.querySelectorAll(".diff").length === 1) {
          await until(() => document.querySelector('button[aria-label="Split panel"]'), 25000);
          document.querySelector('button[aria-label="Split panel"]').click();
          await until(() => document.querySelectorAll(".diff").length === 2, 25000);
        }

        // The two panels' ids, in layout order: the ids a page mints depend on what it built
        // before (a deep link the server resolves first opens a fresh tab, for one).
        const panelIds = [
          ...new Set([...document.querySelectorAll("[data-panel-id]")].map((el) => el.dataset.panelId)),
        ];
        window.__P1 = panelIds[0];
        window.__P2 = panelIds[1];

        // Activate the first panel so it is active and the second is inactive
        const firstPanel = document.querySelector('[data-panel-id="' + window.__P1 + '"]');
        if (firstPanel) firstPanel.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));

        // Wait for complete observation window (2s idle, 0 fetching)
        await waitForObservationWindow(2000);
      })()`);

      // 2. Take checkpoint: enumerate measured rows in panel-1 and inactive panel body
      const { cp, measuredRowIds, inactivePanelId } = await evaluate(`(() => {
        const renders0 = window.__purrPerf.renders();
        window.__renders0 = renders0;
        const rows = [
          ...new Set(
            [...document.querySelectorAll('[data-panel-id="' + window.__P1 + '"] tr[data-right-key], [data-panel-id="' + window.__P1 + '"] tr[data-left-key]')]
              .map((tr) => {
                const key = tr.dataset.rightKey ?? tr.dataset.leftKey;
                return "row:" + window.__P1 + ":src/engine/engine.ts:" + key;
              })
              .filter(Boolean),
          ),
        ];
        if (rows.length === 0) throw new Error("No mounted rows found in the first panel");
        if (!rows.every((id) => id.startsWith("row:" + window.__P1 + ":"))) throw new Error("Row ID outside the first panel");
        return {
          cp: window.__purrPerf.requests().at(-1)?.seq ?? 0,
          measuredRowIds: rows,
          inactivePanelId: "panel:" + window.__P2,
        };
      })()`);

      // 3. Focus trigger: visibilitychange via CDP Emulation.setFocusEmulationEnabled and target activation
      const cpFocus = await evaluate(`window.__purrPerf.requests().at(-1)?.seq ?? 0`);
      await send("Emulation.setFocusEmulationEnabled", { enabled: false });
      const { targetId: decoyTarget } = await chrome.createTarget();
      await chrome.send("Target.activateTarget", { targetId: decoyTarget });
      await new Promise((r) => setTimeout(r, 200));

      await send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await chrome.send("Target.activateTarget", { targetId });
      await chrome.send("Target.closeTarget", { targetId: decoyTarget });
      await new Promise((r) => setTimeout(r, 200));

      // Positive control: activity request after focus
      await evaluate(`(async () => {
        ${HELPERS}
        await until(
          () => window.__purrPerf.requests(${cpFocus}).some((r) => r.route === "activity"),
          5000,
        );
      })()`);

      // 4. Online trigger: onlineManager via CDP Network.emulateNetworkConditions
      const cpOnline = await evaluate(`window.__purrPerf.requests().at(-1)?.seq ?? 0`);
      await send("Network.emulateNetworkConditions", {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0,
      });
      await new Promise((r) => setTimeout(r, 200));
      await send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });

      // Positive control: activity request after reconnect
      await evaluate(`(async () => {
        ${HELPERS}
        await until(
          () => window.__purrPerf.requests(${cpOnline}).some((r) => r.route === "activity"),
          5000,
        );
      })()`);

      // 5. Post-trigger quiescence: wait for complete observation window
      await evaluate(`(async () => {
        ${HELPERS}
        await waitForObservationWindow(2000);
      })()`);

      // 6. Assert focus & reconnect
      const focusChecks = await evaluate(`(() => {
        const delta = window.__purrPerf.requests(${cp});
        const forbidden = delta.filter((r) =>
          (r.method === "GET" && r.route === "session") ||
          (r.method === "GET" && r.route === "diff") ||
          (r.method === "POST" && r.route === "diff/bulk")
        );
        const rendersAfter = window.__purrPerf.renders();
        let unwantedRenders = 0;
        // Check rows in panel-1
        for (const id of ${JSON.stringify(measuredRowIds)}) {
          const count0 = window.__renders0[id] ?? 0;
          const countNow = rendersAfter[id] ?? 0;
          if (countNow > count0) unwantedRenders += (countNow - count0);
        }
        // Check inactive panel body
        const inactiveCount0 = window.__renders0["${inactivePanelId}"] ?? 0;
        const inactiveCountNow = rendersAfter["${inactivePanelId}"] ?? 0;
        if (inactiveCountNow > inactiveCount0) unwantedRenders += (inactiveCountNow - inactiveCount0);

        delete window.__renders0;
        return {
          forbiddenCount: forbidden.length,
          forbidden,
          unwantedRenders,
        };
      })()`);

      if (focusChecks.forbiddenCount > 0) {
        throw new Error(
          "Unwanted requests on focus/reconnect: " + JSON.stringify(focusChecks.forbidden),
        );
      }

      // Negative control: verify that forbidden request filter catches forbidden routes
      const testForbidden = [
        { method: "GET", route: "session" },
        { method: "GET", route: "diff" },
        { method: "POST", route: "diff/bulk" },
      ];
      const caughtCount = testForbidden.filter(
        (r) =>
          (r.method === "GET" && r.route === "session") ||
          (r.method === "GET" && r.route === "diff") ||
          (r.method === "POST" && r.route === "diff/bulk"),
      ).length;
      if (caughtCount !== 3) {
        throw new Error(
          "Negative control failed: forbidden request filter did not catch forbidden routes",
        );
      }

      if (focusChecks.unwantedRenders > 0) {
        throw new Error("Unwanted renders on focus/reconnect: " + focusChecks.unwantedRenders);
      }

      // 7. Remount: Close and reopen one Dockview panel group through the real UI
      await evaluate(`(async () => {
        ${HELPERS}
        await waitForObservationWindow(2000);
      })()`);

      const cpRemount = await evaluate(`window.__purrPerf.requests().at(-1)?.seq ?? 0`);
      const { outsideGroupRows } = await evaluate(`(() => {
        window.__rendersBeforeRemount = window.__purrPerf.renders();
        const rows = [
          ...new Set(
            [...document.querySelectorAll('[data-panel-id="' + window.__P1 + '"] tr[data-right-key], [data-panel-id="' + window.__P1 + '"] tr[data-left-key]')]
              .map((tr) => {
                const key = tr.dataset.rightKey ?? tr.dataset.leftKey;
                return "row:" + window.__P1 + ":src/engine/engine.ts:" + key;
              })
              .filter(Boolean),
          ),
        ];
        if (rows.length === 0) throw new Error("No mounted rows in outside group");
        return { outsideGroupRows: rows };
      })()`);

      // Close second panel group via its real tab close button in Dockview
      await evaluate(`(async () => {
        ${HELPERS}
        await until(() => document.querySelectorAll("[data-dock-tab-close], .dock-tab-close, .doctab-close").length > 1, 25000);
        const closeBtns = document.querySelectorAll("[data-dock-tab-close], .dock-tab-close, .doctab-close");
        const closeBtn = closeBtns[closeBtns.length - 1];
        if (closeBtn) closeBtn.click();
        await waitForObservationWindow(2000, 25000);
      })()`);

      // Reopen split panel via real split button in JumpBar
      await evaluate(`(async () => {
        ${HELPERS}
        await until(() => document.querySelector('button[aria-label="Split panel"]'), 25000);
        document.querySelector('button[aria-label="Split panel"]').click();
        await waitForObservationWindow(2000, 25000);
      })()`);

      // Assert remount: 0 extra session, diff, or diff/bulk requests
      const remountChecks = await evaluate(`(() => {
        const delta = window.__purrPerf.requests(${cpRemount});
        const forbidden = delta.filter((r) =>
          (r.method === "GET" && r.route === "session") ||
          (r.method === "GET" && r.route === "diff") ||
          (r.method === "POST" && r.route === "diff/bulk")
        );

        const rendersAfter = window.__purrPerf.renders();
        let rendersOutside = 0;
        const inc = [];
        // Check measured rows outside remounted group (panel-1)
        for (const id of ${JSON.stringify(outsideGroupRows)}) {
          const count0 = window.__rendersBeforeRemount[id] ?? 0;
          const countNow = rendersAfter[id] ?? 0;
          if (countNow > count0) {
            rendersOutside += (countNow - count0);
            inc.push({ id, before: count0, after: countNow });
          }
        }
        // Check panel-1 body outside remounted group
        const p1Count0 = window.__rendersBeforeRemount["panel:" + window.__P1] ?? 0;
        const p1CountNow = rendersAfter["panel:" + window.__P1] ?? 0;
        if (p1CountNow > p1Count0) rendersOutside += (p1CountNow - p1Count0);

        delete window.__rendersBeforeRemount;
        return {
          forbiddenCount: forbidden.length,
          forbidden,
          rendersOutside,
          inc: inc.slice(0, 10),
        };
      })()`);

      if (remountChecks.forbiddenCount > 0) {
        throw new Error(
          "Extra session/diff/diff-bulk requests on remount: " +
            JSON.stringify(remountChecks.forbidden),
        );
      }
      if (remountChecks.rendersOutside > 0) {
        throw new Error(
          "Unwanted renders outside remounted group: " +
            remountChecks.rendersOutside +
            " - " +
            JSON.stringify(remountChecks.inc),
        );
      }

      return {
        unwantedRequests: focusChecks.forbiddenCount + remountChecks.forbiddenCount,
        unwantedRenders: focusChecks.unwantedRenders + remountChecks.rendersOutside,
      };
    },
  },
  {
    name: "time-to-colour",
    run: timeToColour("time-to-colour"),
  },
  {
    // The initial load with discovery answering (spec §7): time-to-colour's measurement, on a
    // fixture whose PR carries artifacts. Its budgets are time-to-colour's, which must still hold.
    name: "artifacts-initial-load",
    run: timeToColour("artifacts-initial-load", { artifactsOnMainPr: true }),
  },
  {
    // Commit stepping with the Artifacts tab open and the large log in the reader (spec §7).
    name: "artifacts-commit-stepping",
    hash: ARTIFACT_HASH,
    run: artifactsCommitStepping,
  },
  {
    // The control: the same steps with the Inspector open on Conversation (the same diff width),
    // so coldDiffStepMs / warmDiffStepMs here against the scenario above show what the open tab
    // costs the diff.
    name: "artifacts-commit-stepping-control",
    hash: ARTIFACT_HASH,
    body: commitStepping({ artifactsTab: false }),
  },
  {
    // A large Markdown report opened and expanded in full (spec §7, §5.4): the 6,000-line log
    // with "Show all", then the diff scrolled under it. Measures whether the reader's DOM slows
    // diff scrolling; budgets follow markdown-scroll's.
    name: "artifacts-large-markdown",
    hash: ARTIFACT_HASH,
    heap: true,
    setup: String.raw`
      await until(() => pane());
      await loadAllInView();
      await setContext("Full");
      await until(() => rows() > 0);
      await openArtifactsTab();
      await openArtifact(${JSON.stringify(ARTIFACT_LOG)}, () => showAll());
      const headings = () => reader().querySelectorAll("h2").length;
      const bounded = headings();
      await quiet(reader(), 500);
      const t0 = performance.now();
      showAll().click();
      await until(() => !showAll() && headings() > bounded && headings() >= 100);
      // Outside the scroll window: the expansion is timed on its own (reported, unbudgeted).
      window.__showAllMs = (await quiet(reader(), 500)) - t0;`,
    body: String.raw`
      if (showAll() || reader().querySelectorAll("h2").length < 100) throw new Error("the log is not shown in full");
      const probe = await scrollProbe(100, 600);
      if (!reader() || reader().querySelectorAll("h2").length < 100) throw new Error("the log left the reader while scrolling");
      await restoreInspector();
      return { ...probe, showAllMs: window.__showAllMs };`,
  },
  {
    // Opening, resizing and closing the Inspector on the Artifacts tab with a focused diff line
    // (spec §7, AGENTS.md §3.1): the line must not move. Measured as context-switch measures,
    // after each change settles; the resize is a real pointer drag of the handle.
    name: "artifacts-inspector-drift",
    hash: ARTIFACT_HASH,
    run: async ({ send, evaluate }) => {
      const page = (body) => evaluate(`(async () => { ${HELPERS}\n${body}\n})()`);
      await page(String.raw`
        await until(() => pane());
        await loadAllInView();
        await setContext("3 lines");
        await until(() => rows() > 0);
        const toggle = () => document.getElementById("insp-toggle");
        // Start closed: from another tab, the toolbar toggle first returns to Conversation.
        for (let i = 0; i < 2 && document.querySelector("aside[data-inspector]"); i++) { toggle().click(); await wait(500); }
        if (document.querySelector("aside[data-inspector]")) throw new Error("the Inspector did not close");
        const sc = pane(); await heightSettled(sc, 1000);
        sc.scrollTop = Math.round(sc.scrollHeight * 0.4); await wait(1000);
        const top = () => sc.getBoundingClientRect().top;
        const row = [...document.querySelectorAll("tr[data-right-key]")].find((tr) => { const t = tr.getBoundingClientRect().top - top(); return t > 200 && t < 500; });
        const cell = row.querySelector('td.num[data-side="RIGHT"]') ?? row.querySelector("td.num");
        cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); cell.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 })); cell.click();
        await wait(400);
        const key = row.dataset.rightKey;
        window.__drift = { max: 0, steps: [] };
        window.__driftAt = () => { const tr = document.querySelector('tr[data-right-key="' + key + '"]'); if (!tr) throw new Error("the focused line left the document"); return tr.getBoundingClientRect().top - top(); };
        window.__driftChange = async (label, change) => {
          const before = window.__driftAt();
          await change();
          await quiet(sc, 300);
          const drift = Math.abs(window.__driftAt() - before);
          window.__drift.max = Math.max(window.__drift.max, drift);
          window.__drift.steps.push(label + ":" + drift.toFixed(2));
        };
        // Close (F10: the switcher bar's, outside the reader's scroller; it replaced F7's sticky
        // title row) stays visible and in place while the reader scrolls: from the reader's top to
        // where it was scrolled, Close's box is unchanged (0 px), on screen, and Close is what is
        // under its centre (nothing covers it). A move is folded into readerDriftPx.
        window.__checkCloseInPlace = async (where) => {
          const r = reader(); const close = closeButton();
          if (!close) throw new Error("no Close artifact in the switcher's bar at " + where);
          if (r.contains(close)) throw new Error("Close is inside the reader's scroller at " + where);
          const scrolled = r.scrollTop;
          if (scrolled <= 0) throw new Error("the reader is not scrolled for the Close check at " + where);
          const at = () => { const b = close.getBoundingClientRect(); return { top: b.top, left: b.left, width: b.width, height: b.height }; };
          const visible = (label) => {
            const b = close.getBoundingClientRect();
            if (b.width === 0 || b.height === 0 || b.bottom <= 0 || b.top >= innerHeight || b.right <= 0 || b.left >= innerWidth) throw new Error("Close is off screen " + label + " at " + where + ": " + JSON.stringify(at()));
            const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
            if (!hit || !close.contains(hit)) throw new Error("Close is covered " + label + " at " + where + " by " + (hit?.outerHTML.slice(0, 80) ?? "nothing"));
          };
          visible("(scrolled)");
          const before = at();
          r.scrollTop = 0;
          await quiet(r, 100);
          if (r.scrollTop !== 0) throw new Error("the reader did not scroll to its top at " + where);
          visible("(at the top)");
          const top = at();
          r.scrollTop = scrolled;
          await quiet(r, 100);
          visible("(scrolled back)");
          const back = at();
          const moved = Math.max(...["top", "left", "width", "height"].map((k) => Math.max(Math.abs(top[k] - before[k]), Math.abs(back[k] - before[k]))));
          window.__drift.readerMax = Math.max(window.__drift.readerMax ?? 0, moved);
          if (moved > 0) throw new Error("Close moved while the reader scrolled at " + where + ": " + JSON.stringify({ before, top, back }));
        };
        // The reader card at the Inspector's current width (F10): nothing in the reader scrolls
        // sideways. The log's prose holds a 40-character sha (it wraps, overflow-wrap: anywhere);
        // its code blocks keep their own horizontal scroll (white-space: pre, wider than the card at
        // the narrowest width).
        window.__checkCard = (where) => {
          const r = reader();
          const card = r.querySelector("[data-artifact-card]");
          const prose = r.querySelector("[data-artifact-prose]");
          if (!card || !prose) throw new Error("no reader card with prose at " + where);
          for (const [name, el] of [["the reader", r], ["the card", card], ["the card's content", r.querySelector("[data-artifact-content]")], ["the prose", prose]]) {
            if (el.scrollWidth > el.clientWidth) throw new Error(name + " overflows sideways at " + where + ": scrollWidth " + el.scrollWidth + " > clientWidth " + el.clientWidth);
          }
          const token = [...prose.querySelectorAll("p")].find((p) => /[0-9a-f]{40}/.test(p.textContent));
          if (!token) throw new Error("no long-token paragraph in the log at " + where);
          if (token.getBoundingClientRect().right > card.getBoundingClientRect().right) throw new Error("the long token pokes out of the card at " + where);
          // A table scrolls on its own: its cells keep their words whole (one line box for one word).
          const cell = [...prose.querySelectorAll("td")].find((td) => td.textContent.trim() === "CheckoutButtonSuite");
          if (!cell) throw new Error("no table cell in the log at " + where);
          const words = document.createRange(); words.selectNodeContents(cell);
          if (words.getClientRects().length !== 1) throw new Error("a table cell's word broke across lines at " + where + ": " + words.getClientRects().length + " line boxes");
          const pre = prose.querySelector("pre");
          if (!pre || getComputedStyle(pre).whiteSpace !== "pre" || !["auto", "scroll"].includes(getComputedStyle(pre).overflowX) || pre.scrollWidth <= pre.clientWidth) throw new Error("the log's code block no longer scrolls on its own at " + where);
        };
        // Switching artifacts (F10): the steppers walk to the last artifact and back to the log;
        // the switcher's bar and the reader's top never move (the byline is one fixed-height
        // line, a bot badge or not), and the focused diff line doesn't either (maxDriftPx).
        window.__checkStepping = async (where) => {
          const bar = artifactSwitcher();
          const place = () => { const b = bar.getBoundingClientRect(); const rt = reader().getBoundingClientRect(); return { bar: b.top, barHeight: b.height, reader: rt.top }; };
          const before = place();
          const stepper = (label) => bar.querySelector('button[aria-label="' + label + '"]');
          const title = () => switcherTrigger().getAttribute("aria-label");
          let steps = 0;
          const step = async (label) => {
            const from = title();
            await window.__driftChange("step-" + label, async () => {
              stepper(label).click();
              await until(() => title() !== from && reader() && reader().querySelector("[data-artifact-content]") && !reader().querySelector("[data-artifact-content]").textContent.includes("Loading artifact"));
            });
            const now = place();
            const moved = Math.max(Math.abs(now.bar - before.bar), Math.abs(now.barHeight - before.barHeight), Math.abs(now.reader - before.reader));
            window.__drift.readerMax = Math.max(window.__drift.readerMax ?? 0, moved);
            if (moved > 0) throw new Error("switching artifacts moved the reader (" + from + " -> " + title() + ") at " + where + ": " + JSON.stringify(before) + " -> " + JSON.stringify(now));
            steps++;
          };
          while (stepper("Next artifact").getAttribute("aria-disabled") !== "true") await step("Next artifact");
          while (!readerTitle().includes(${JSON.stringify(ARTIFACT_LOG)})) await step("Previous artifact");
          if (steps < 2) throw new Error("stepping visited too few artifacts at " + where + ": " + steps);
          await until(() => showAll());
        };
        // The switcher (spec §5.4) at the Inspector's current width: its bar and its popover's list
        // never scroll sideways, and the popover overlays the reader without moving it (0 px: the
        // reader's scrollTop and scroll extent are unchanged by opening and closing it).
        // inPopover runs while the popover is open.
        window.__checkSwitcher = async (where, inPopover) => {
          const bar = artifactSwitcher();
          if (!bar) throw new Error("no switcher bar at " + where);
          if (bar.scrollWidth > bar.clientWidth) throw new Error("the switcher bar overflows sideways at " + where + ": scrollWidth " + bar.scrollWidth + " > clientWidth " + bar.clientWidth);
          const r = reader();
          r.scrollTop = Math.min(600, r.scrollHeight - r.clientHeight);
          await quiet(r, 200);
          if (r.scrollTop <= 0) throw new Error("the reader does not scroll at " + where);
          await window.__checkCloseInPlace(where);
          const at = () => ({ top: r.scrollTop, height: r.scrollHeight });
          const before = at();
          const same = (label) => {
            const now = at();
            const moved = Math.max(Math.abs(now.top - before.top), Math.abs(now.height - before.height));
            window.__drift.readerMax = Math.max(window.__drift.readerMax ?? 0, moved);
            if (moved > 0) throw new Error("the switcher's popover moved the reader on " + label + " at " + where + ": scrollTop " + before.top + " -> " + now.top + ", scrollHeight " + before.height + " -> " + now.height);
          };
          await window.__driftChange("popover-open", openSwitcher);
          same("open");
          assertNoListOverflow(where + ", in the switcher's popover");
          // Lined up with the bar's row (trigger, steppers and Close: the popover's anchor), inside the panel (not pushed past the
          // Inspector's edge, the viewport's, and back by the collision padding).
          const box = switcherPopover().getBoundingClientRect(); const rowBox = artifactSwitcher().firstElementChild.getBoundingClientRect();
          if (Math.abs(box.left - rowBox.left) > 1 || Math.abs(box.right - rowBox.right) > 1) throw new Error("the switcher's popover is not lined up with its bar at " + where + ": popover " + box.left + "-" + box.right + ", bar " + rowBox.left + "-" + rowBox.right);
          if (inPopover) await inPopover();
          same("its use");
          await window.__driftChange("popover-close", closeSwitcher);
          same("close");
          window.__checkCard(where);
          await window.__checkStepping(where);
        };
        // The full list (no artifact open) at the Inspector's current width: Close the reader so the
        // list shows, check it never scrolls sideways (inFull runs while it shows), then reopen the
        // log as it was.
        window.__checkFullList = async (where, inFull) => {
          await window.__driftChange("reader-close", async () => {
            const close = closeButton();
            if (!close) throw new Error("no Close artifact button at " + where);
            close.click();
            await until(() => artifactList() && !artifactSwitcher() && !reader());
          });
          assertNoListOverflow(where + ", the full list");
          if (inFull) await inFull();
          await window.__driftChange("reader-reopen", () => openArtifact(${JSON.stringify(ARTIFACT_LOG)}, () => showAll()));
        };`);
      const handle = () =>
        page(String.raw`
          const r = document.querySelector('[data-resize-handle="inspector"]').getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };`);
      /** A real drag of the Inspector's handle by `dx`, in steps, then a settle measured in-page. */
      const drag = async (label, dx) => {
        await page(String.raw`window.__driftBefore = window.__driftAt();`);
        const { x, y } = await handle();
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button: "left",
          clickCount: 1,
        });
        for (let i = 1; i <= 10; i++) {
          await send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: x + Math.round((dx * i) / 10),
            y,
            button: "left",
            buttons: 1,
          });
          await new Promise((r) => setTimeout(r, 16));
        }
        await send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: x + dx,
          y,
          button: "left",
          clickCount: 1,
        });
        await page(String.raw`
          await quiet(pane(), 300);
          const drift = Math.abs(window.__driftAt() - window.__driftBefore);
          window.__drift.max = Math.max(window.__drift.max, drift);
          window.__drift.steps.push(${JSON.stringify(label)} + ":" + drift.toFixed(2));`);
      };
      for (let round = 0; round < 2; round++) {
        await page(String.raw`
          const toggle = () => document.getElementById("insp-toggle");
          await window.__driftChange("open", async () => { toggle().click(); await until(() => artifactsTab()); });
          await window.__driftChange("tab", () => openArtifactsTab());
          await window.__driftChange("reader", () => openArtifact(${JSON.stringify(ARTIFACT_LOG)}, () => showAll()));
          const defaultWidth = "the default Inspector width (" + document.querySelector("aside[data-inspector]").getBoundingClientRect().width + "px)";
          await window.__checkSwitcher(defaultWidth);
          await window.__checkFullList(defaultWidth);`);
        const before = await page(
          String.raw`return document.querySelector("aside[data-inspector]").getBoundingClientRect().width;`,
        );
        await drag("widen", -160);
        const widened = await page(
          String.raw`return document.querySelector("aside[data-inspector]").getBoundingClientRect().width;`,
        );
        if (widened < before + 100)
          throw new Error(`the drag did not resize the Inspector: ${before} -> ${widened}`);
        await drag("narrow", 80);
        // To the Inspector's minimum width, where the list's filter row is tightest, with the
        // longest author picked: the widest the author trigger gets.
        await drag("narrowest", 400);
        await page(String.raw`
          const width = document.querySelector("aside[data-inspector]").getBoundingClientRect().width;
          if (width > ${INSPECTOR_MIN_PX} + 1) throw new Error("the narrowest drag left the Inspector at " + width + "px, above its ${INSPECTOR_MIN_PX}px minimum");
          // The filter row with the longest author picked, in the popover's list and the full one.
          const longestPicked = async (place) => {
            await pickAuthor(longestAuthor);
            const where = "the narrowest Inspector (" + width + "px), " + place + ", with the author " + authorTrigger().textContent.trim();
            assertNoListOverflow(where);
            // The row can stick out into the list's padding before the list itself scrolls.
            const row = authorTrigger().parentElement;
            if (row.scrollWidth > row.clientWidth) throw new Error("the artifact filter row overflows at " + where + ": scrollWidth " + row.scrollWidth + " > clientWidth " + row.clientWidth);
            await pickAuthor(null);
          };
          await window.__checkSwitcher("the narrowest Inspector (" + width + "px)", async () => {
            await longestPicked("in the switcher's popover");
            if (!switcherPopover()) throw new Error("picking an author closed the switcher's popover");
          });
          await window.__checkFullList("the narrowest Inspector (" + width + "px)", () => longestPicked("the full list"));`);
        await page(String.raw`
          await window.__driftChange("reset", async () => { document.querySelector('[data-resize-handle="inspector"]').dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); await wait(100); });
          const toggle = () => document.getElementById("insp-toggle");
          // From the Artifacts tab the toggle returns to Conversation, then closes.
          await window.__driftChange("to-conversation", async () => { toggle().click(); await until(() => artifactsTab()?.getAttribute("aria-selected") === "false"); });
          await window.__driftChange("close", async () => { toggle().click(); await until(() => !document.querySelector("aside[data-inspector]")); });`);
      }
      const result = await page(String.raw`
        document.getElementById("insp-toggle").click();
        await until(() => document.querySelector("aside[data-inspector]"));
        return window.__drift;`);
      // readerDriftPx (unbudgeted; any non-zero value already threw): the reader's largest scrollTop
      // or scroll-extent change across the switcher popover's open and close, Close's largest move
      // while the reader scrolls, and the bar's or the reader's largest move as the steppers switch
      // artifacts.
      return { maxDriftPx: result.max, readerDriftPx: result.readerMax ?? 0 };
    },
  },
  {
    // Opening, resizing and closing the search panel docked below the diff (AGENTS.md §3.1): the
    // line being read must not move in any pane. Only the document's end may move it, as far as
    // the browser's own scroll limit does, and the hold gives that back. Every change is measured
    // against where the lines were when the case began, in frames the browser painted; the resizes
    // are real pointer drags of the handle.
    name: "search-dock-drift",
    hash: hashFor({ file: BIG_FILE }),
    run: async ({ send, evaluate }) => {
      const page = (body) => evaluate(`(async () => { ${HELPERS}\n${body}\n})()`);
      await page(String.raw`
        await until(() => pane());
        // Earlier scenarios may leave the Inspector or a split open. The cases below start from one
        // pane, wide enough that wrapped lines fit the room they are given.
        if (document.querySelector("aside[data-inspector]")) {
          for (let i = 0; i < 2 && document.querySelector("aside[data-inspector]"); i++) { document.getElementById("insp-toggle").click(); await wait(300); }
          await until(() => !document.querySelector("aside[data-inspector]"));
        }
        for (let open = document.querySelectorAll("[data-diff-root]").length; open > 1; open--) {
          [...document.querySelectorAll("[data-dock-tab-close]")].at(-1).click();
          await until(() => document.querySelectorAll("[data-diff-root]").length === open - 1);
        }
        await loadAllInView();
        await setContext("3 lines");
        await until(() => rows() > 0);
        const dock = { max: 0, steps: [], held: [] };
        window.__dock = dock;
        dock.panel = () => document.querySelector("[data-search-panel]");
        dock.handle = () => document.querySelector('[role="separator"][aria-label="Resize search"]');
        dock.panes = () => [...document.querySelectorAll("[data-diff-root]")].filter((el) => el.clientHeight > 0 && el.clientWidth > 0);
        dock.settle = async () => { for (const sc of dock.panes()) await quiet(sc, 300); await painted(); };
        dock.open = async () => { if (dock.panel()) return; document.querySelector('button[aria-label="Search"][aria-pressed]').click(); await until(() => dock.panel()); await dock.settle(); };
        dock.close = async () => { if (!dock.panel()) return; document.querySelector('button[aria-label="Close search"]').click(); await until(() => !dock.panel()); await dock.settle(); };
        dock.reset = async () => { dock.handle().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); await dock.settle(); };
        const keyOf = (tr) => tr.dataset.rightKey;
        const rowsOf = (sc) => [...sc.querySelectorAll("tr[data-right-key]")];
        /** The pane's height with its fraction, which clientHeight rounds away. */
        const heightOf = (sc) => sc.getBoundingClientRect().height;
        const offsetOf = (sc, tr) => tr.getBoundingClientRect().top - sc.getBoundingClientRect().top;
        const inPane = (sc, tr) => { const box = tr.getBoundingClientRect(); const view = sc.getBoundingClientRect(); return box.height > 0 && box.top >= view.top && box.bottom <= view.bottom; };
        /**
         * Starts a case: scrolls every pane with place(sc), clicks the line nearest the
         * offset lineAt in the last one, and remembers a line and its offset in each. Every line
         * is in its pane when the case begins, and the clicked one has the focus.
         */
        dock.begin = async (place, lineAt) => {
          for (const sc of dock.panes()) { await heightSettled(sc, 1000); place(sc); }
          // Past any hold's window, so the scroll is the reader's and the place is captured from it.
          await wait(1000);
          for (const sc of dock.panes()) place(sc);
          await wait(1000);
          dock.held = dock.panes().map((sc, index, all) => {
            const near = (tr) => Math.abs(offsetOf(sc, tr) - lineAt);
            const row = rowsOf(sc).filter((tr) => inPane(sc, tr)).reduce((a, b) => (a !== null && near(a) <= near(b) ? a : b), null);
            // Wrapped lines start far apart; any near one will do, its own offset is what is held.
            if (row === null || near(row) > 120) throw new Error("no line near " + lineAt + "px in the pane");
            if (index === all.length - 1) {
              const cell = row.querySelector('td.num[data-side="RIGHT"]') ?? row.querySelector("td.num");
              cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); cell.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 })); cell.click();
            }
            return { sc, key: keyOf(row), section: row.closest("[data-section-path]")?.dataset.sectionPath ?? null, focused: index === all.length - 1 };
          });
          await wait(400);
          for (const line of dock.held) {
            line.offset = offsetOf(line.sc, dock.rowOf(line));
            const row = dock.rowOf(line);
            if (!inPane(line.sc, row)) throw new Error("the held line is not in its pane");
            if (line.focused && !row.classList.contains("focus") && !row.querySelector(".focus")) throw new Error("the clicked line did not take the focus");
            line.height = heightOf(line.sc);
            line.room = line.sc.scrollHeight - line.sc.clientHeight - line.sc.scrollTop;
          }
        };
        /** Throws unless the open panel covers the focused line. */
        dock.checkCovered = () => {
          const line = dock.held.find((l) => l.focused);
          if (offsetOf(line.sc, dock.rowOf(line)) < heightOf(line.sc)) throw new Error("the panel does not cover the focused line");
        };
        /** At the document's top, pushes its first row down to at with a block without rows, as an image diff would. */
        dock.addBlock = async (at) => {
          const sc = pane();
          sc.scrollTop = 0;
          await dock.settle();
          await until(() => rowsOf(sc).length > 0);
          const row = rowsOf(sc)[0];
          const height = at - offsetOf(sc, row);
          if (height < 200) throw new Error("the first row is already " + offsetOf(sc, row) + "px down");
          const block = document.createElement("div");
          block.style.height = height + "px"; block.style.flex = "none";
          row.closest("table").before(block);
          dock.block = block;
          await dock.settle();
        };
        dock.rowOf = ({ sc, key, section }) => {
          const row = rowsOf(sc).find((tr) => keyOf(tr) === key && (section === null || tr.closest("[data-section-path]")?.dataset.sectionPath === section));
          if (!row) throw new Error("a held line left the document");
          return row;
        };
        /** Folds in how far each held line is from its place, beyond what the document's end forces. */
        dock.measure = (label) => {
          let clamp = 0;
          dock.held.forEach((line, index) => {
            const past = heightOf(line.sc) - line.height - line.room;
            const forced = Math.max(0, past);
            const off = Math.abs(offsetOf(line.sc, dock.rowOf(line)) - line.offset - forced);
            // At the end the room left was read in whole pixels (scrollHeight and clientHeight
            // round), so where the clamp starts is known to a pixel. Elsewhere nothing is allowed.
            const drift = past > -1 && off <= 1 ? 0 : off;
            clamp = Math.max(clamp, forced);
            dock.max = Math.max(dock.max, drift);
            if (drift > 0) dock.steps.push(label + "[" + index + "]:" + drift.toFixed(2));
          });
          return clamp;
        };`);
      /** Drags the handle through the offsets `stops` (up is negative) in one gesture; answers the largest forced clamp. */
      const drag = async (label, stops) => {
        const { x, y } = await page(String.raw`
          const r = window.__dock.handle().getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };`);
        const mouse = (type, dy, extra) =>
          send("Input.dispatchMouseEvent", { type, x, y: y + dy, ...extra });
        await mouse("mouseMoved", 0, {});
        await mouse("mousePressed", 0, { button: "left", clickCount: 1 });
        let from = 0;
        let clamp = 0;
        for (const to of stops) {
          for (let i = 1; i <= 10; i++) {
            await mouse("mouseMoved", from + Math.round(((to - from) * i) / 10), {
              button: "left",
              buttons: 1,
            });
            clamp = Math.max(
              clamp,
              await page(
                `await painted(); await painted(); return window.__dock.measure(${JSON.stringify(label)});`,
              ),
            );
          }
          from = to;
        }
        await mouse("mouseReleased", from, { button: "left", clickCount: 1 });
        await page(
          `await window.__dock.settle(); window.__dock.measure(${JSON.stringify(`${label}-released`)});`,
        );
        return clamp;
      };
      const change = (label, act) =>
        page(
          `await window.__dock.${act}(); return window.__dock.measure(${JSON.stringify(label)});`,
        );
      /** Open, drag taller and shorter, reset, close: none of it may move a held line. */
      const openResizeClose = async (label, { covers = false } = {}) => {
        await change(`${label}-open`, "open");
        if (covers) await page("window.__dock.checkCovered();");
        const height = () => page("return window.__dock.panel().getBoundingClientRect().height;");
        const before = await height();
        await drag(`${label}-taller`, [-120]);
        if ((await height()) < before + 100)
          throw new Error(`${label}: the drag did not resize the panel`);
        await drag(`${label}-shorter`, [200]);
        await change(`${label}-reset`, "reset");
        await change(`${label}-close`, "close");
      };
      const middle = "(sc) => { sc.scrollTop = Math.round(sc.scrollHeight * 0.4); }";
      const nearEnd =
        "(sc) => { sc.scrollTop = sc.scrollHeight; sc.scrollTop = sc.scrollHeight - sc.clientHeight - 200; }";
      const begin = (place, lineAt) => page(`await window.__dock.begin(${place}, ${lineAt});`);

      // The panel's height is remembered: every run starts from the default, closed.
      await page(
        "await window.__dock.open(); await window.__dock.reset(); await window.__dock.close();",
      );

      await begin(middle, 150);
      await openResizeClose("file");
      // The panel covers the focused line: the text stays where it is all the same.
      await begin(middle, 600);
      await openResizeClose("covered", { covers: true });
      // The same with nothing but a tall block without rows above it: no line of the place is left
      // showing. The file's first row takes the focus.
      const underBlock = async (label) => {
        await page("await window.__dock.addBlock(620);");
        await begin("(sc) => { sc.scrollTop = 0; }", 620);
        await openResizeClose(label, { covers: true });
        await page("window.__dock.block.remove(); await window.__dock.settle();");
      };
      await underBlock("block");
      await begin(nearEnd, 150);
      await openResizeClose("end");

      // Reading 200px above the end with a tall panel: a shorter one clamps the pane, and the
      // same gesture back, or closing and opening again, gives the place back.
      await page("await window.__dock.open();");
      await drag("end-prepare", [-160]);
      await begin(nearEnd, 100);
      const dragClamp = await drag("end-there-and-back", [320, 0]);
      const closeClamp = await change("end-clamped-close", "close");
      if (!(dragClamp > 0) || !(closeClamp > 0))
        throw new Error(`the document's end never clamped: ${dragClamp}, ${closeClamp}`);
      await change("end-clamped-open", "open");
      await page("await window.__dock.reset(); await window.__dock.close();");

      await page(String.raw`
        document.querySelector('button[aria-label="Split panel"]').click();
        await until(() => window.__dock.panes().length === 2 && window.__dock.panes().every((sc) => sc.querySelector("tr[data-right-key]")));`);
      await begin(middle, 150);
      await openResizeClose("split");
      await page(String.raw`
        const tabs = document.querySelectorAll("[data-dock-tab-close]");
        tabs[tabs.length - 1].click();
        await until(() => window.__dock.panes().length === 1);`);

      await page(String.raw`
        location.hash = ${JSON.stringify(hashFor({ file: `${APP_DIR}/mod-00.ts`, dir: "/" }))};
        await until(() => pane()?.querySelectorAll("[data-section-path]").length > 1 && rows() > 0);
        await loadAllInView();`);
      await begin(middle, 150);
      await openResizeClose("folder");
      await underBlock("folder-block");

      const { max, steps } = await page(
        "return { max: window.__dock.max, steps: window.__dock.steps };",
      );
      if (steps.length > 0) console.error(`search-dock-drift: ${steps.join(" ")}`);
      return { maxDriftPx: max };
    },
  },
  /**
   * The Conversation pane holds the reader's line when content above it changes height: a part
   * of the conversation growing and shrinking (as the artifacts card arriving or a description
   * image loading does). In Chrome this is the browser's own scroll anchoring (the pane's place
   * keeper watches only on engines without it), so the scenario guards that nothing turns it off
   * or corrects a change twice. The reader's line is a spacer
   * appended below the conversation and scrolled to just above the pane's top, so every part of
   * the conversation is wholly above the reader whatever the fixture's conversation holds. (The
   * Inspector remounts the pane on a tab switch; its scroll restore is
   * ConversationPane.placeKeeper.test.tsx's.)
   *
   * Then the pane's width: its real handle is dragged wider, narrower and back, with the reader
   * at several places in added prose. The browser's anchoring holds an element's edge, not a line
   * inside a paragraph that re-wraps, so this is the pane's width hold (lib/widthHold.ts). The
   * character expected to stay is found here, from the text's own boxes, before the drag, and is
   * read in the first painted frame of every step. Growth above the reader is mixed in: inside
   * the comment being read (the browser's anchoring), in a paused drag, and just after release.
   */
  {
    name: "conversation-drift",
    hash: ARTIFACT_HASH,
    run: async ({ evaluate }) => {
      const result = await evaluate(
        `(async () => { ${HELPERS}\n${String.raw`
        await restoreInspector();
        await until(() => document.querySelector("[data-conversation-pane] [data-conversation-block]"));
        const sc = document.querySelector("[data-conversation-pane]");
        await heightSettled(sc, 1000);
        const parts = () => [...sc.querySelectorAll("[data-conversation-block]")];
        const spacer = document.createElement("div");
        spacer.style.height = "3000px";
        spacer.style.flex = "none"; // the pane is a flex column
        sc.append(spacer);
        const paneTop = () => sc.getBoundingClientRect().top;
        sc.scrollTop += spacer.getBoundingClientRect().top - paneTop() + 20;
        await quiet(sc, 300);
        if (parts().some((part) => part.getBoundingClientRect().bottom > paneTop())) throw new Error("a part of the conversation is not wholly above the reader: " + JSON.stringify({ scrollTop: sc.scrollTop, scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight }));
        const readerLine = () => spacer.getBoundingClientRect().top - paneTop();
        const drift = { max: 0, steps: [] };
        const change = async (label, act) => {
          const before = readerLine();
          await act();
          await quiet(sc, 300);
          const moved = Math.abs(readerLine() - before);
          drift.max = Math.max(drift.max, moved);
          drift.steps.push(label + ":" + moved.toFixed(2));
        };
        // Content growing inside a part, as an image loading or the card arriving does (a block's
        // own padding would not be a content change).
        const grown = (part, height) => { const extra = document.createElement("div"); extra.style.height = height + "px"; part.append(extra); return extra; };
        const [description, card] = parts();
        let extra = null;
        await change("description-grow", async () => { extra = grown(description, 150); await wait(100); });
        await change("description-shrink", async () => { extra.remove(); await wait(100); });
        await change("card-grow", async () => { extra = grown(card, 120); await wait(100); });
        await change("card-shrink", async () => { extra.remove(); await wait(100); });
        spacer.remove();

        const { framePainted, settledRead, stop } = paintedReads(sc);
        const words = "the reviewer reads this sentence while the pane is dragged and every line wraps again at another width".split(" ");
        const prose = (count, seed) => Array.from({ length: count }, (_, i) => words[(i * 7 + seed) % words.length]).join(" ");
        const paragraph = (html) => { const p = document.createElement("p"); p.style.margin = "0 0 12px"; p.innerHTML = html; return p; };
        const last = parts().at(-1);
        for (let i = 0; i < 6; i++) description.append(paragraph(prose(90, i)));
        description.lastElementChild.style.margin = "0"; // what is grown below it adds only its own height
        const before = paragraph(prose(120, 11));
        const long = paragraph(prose(700, 3));
        const after = paragraph(prose(120, 5));
        const inline = paragraph("<code>inlineCode</code> " + prose(30, 2) + " <a href='#'>a link</a> " + prose(120, 8));
        last.append(before, long, after, inline, ...Array.from({ length: 8 }, (_, i) => paragraph(prose(90, i + 20))));
        await heightSettled(sc, 500);

        // The first character, in document order, whose box starts at or below the pane's top.
        const topOf = (node, offset) => { const range = document.createRange(); range.setStart(node, offset); range.setEnd(node, offset + 1); return range.getBoundingClientRect().top - paneTop(); };
        const expected = (paragraphs) => {
          for (const p of paragraphs) {
            const texts = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
            for (let node = texts.nextNode(); node; node = texts.nextNode()) {
              for (let offset = 0; offset < node.data.length; offset++) {
                if (/\S/.test(node.data[offset]) && topOf(node, offset) >= -1) return { node, offset };
              }
            }
          }
          throw new Error("no line at the pane's top");
        };
        const handle = document.querySelector('[data-resize-handle="inspector"]');
        handle.setPointerCapture = () => {}; // the pointer below is synthetic
        const pointer = (type, x) => new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, clientX: x, clientY: 400 });
        // Scrolls target's top to at px from the pane's top, then drags; paused runs mid-drag, released after the pointer is up.
        const drag = async (label, target, at, { paused, released } = {}) => {
          sc.scrollTop += target.getBoundingClientRect().top - paneTop() - at;
          await wait(700); // past any earlier hold
          const { node, offset } = expected([target, target.nextElementSibling]);
          const start = topOf(node, offset);
          let moved = 0;
          const read = async () => { await framePainted(); await settledRead(); moved = Math.max(moved, Math.abs(topOf(node, offset) - start)); };
          const width = sc.clientWidth;
          let widest = width; let narrowest = width;
          const box = handle.getBoundingClientRect();
          const x = box.left + box.width; // the Inspector's own left edge, so the drag starts at its width
          handle.dispatchEvent(pointer("pointerdown", x));
          const to = async (dx) => { document.dispatchEvent(pointer("pointermove", x - dx)); await read(); widest = Math.max(widest, sc.clientWidth); narrowest = Math.min(narrowest, sc.clientWidth); };
          for (let dx = 8; dx <= 160; dx += 8) await to(dx);
          if (paused) { await wait(300); const undo = paused(); for (let i = 0; i < 5; i++) await read(); undo(); for (let i = 0; i < 5; i++) await read(); }
          for (let dx = 152; dx >= -40; dx -= 8) await to(dx);
          for (let dx = -32; dx <= 0; dx += 8) await to(dx);
          document.dispatchEvent(pointer("pointerup", x));
          await read();
          if (released) { await wait(200); const undo = released(); for (let i = 0; i < 5; i++) await read(); undo(); for (let i = 0; i < 5; i++) await read(); }
          if (widest < width + 100 || narrowest > width - 20) throw new Error(label + ": the drag did not change the width both ways: " + JSON.stringify({ width, widest, narrowest }));
          drift.max = Math.max(drift.max, moved);
          drift.steps.push(label + ":" + moved.toFixed(2));
        };
        const growAbove = () => { const added = grown(description, 150); return () => added.remove(); };
        await drag("drag-inside-paragraph", long, -Math.round(long.offsetHeight / 2));
        await drag("drag-paragraph-start", after, 4);
        await drag("drag-line-cut", after, -7);
        await drag("drag-paragraph-gap", after, 10);
        await drag("drag-inline-code", inline, 3);
        await drag("drag-paused-growth", long, -Math.round(long.offsetHeight / 2), { paused: growAbove });
        await drag("drag-released-growth", long, -Math.round(long.offsetHeight / 2), { released: growAbove });

        // Growth inside the comment being read, outside any drag: the browser's own anchoring.
        sc.scrollTop += long.getBoundingClientRect().top - paneTop() + Math.round(long.offsetHeight / 2);
        await wait(700);
        const line = expected([long]);
        const lineBefore = topOf(line.node, line.offset);
        const inside = document.createElement("div"); inside.style.height = "150px"; before.after(inside);
        await framePainted(); await settledRead(); await quiet(sc, 300);
        const insideMoved = Math.abs(topOf(line.node, line.offset) - lineBefore);
        drift.max = Math.max(drift.max, insideMoved);
        drift.steps.push("grow-inside-comment:" + insideMoved.toFixed(2));
        stop();
        return drift;
      `}\n})()`,
      );
      return { maxDriftPx: result.max };
    },
  },
  // It throws on any movement at all, so once is enough.
  { name: "removals-drift", maxRuns: 1, run: removalsDrift },
  {
    // A large file that a push took 300 single lines and one block of 3,000 from, after its review:
    // scrolled with every removal folded, then with the block open.
    name: "removals-scroll",
    hash: removalsHash({ view: "split" }),
    heap: true,
    body: String.raw`
      ${REMOVALS_HELPERS}
      if (!(await removalsReady("Full"))) return {};
      const sc = pane();
      const folded = await scrollProbe(100, 600);
      const height = sc.scrollHeight;
      toggleOf(await scrollToSpot(${JSON.stringify(BLOCK_TEXT)})).click();
      await until(() => sc.scrollHeight > height + ${REMOVED_BLOCK_LINES} * 20 - 100);
      await heightSettled(sc, 1000);
      const open = await scrollProbe(100, 600, sc.scrollTop);
      const worse = (metric) => Math.max(folded[metric], open[metric]);
      return {
        scrolledPx: folded.scrolledPx + open.scrolledPx,
        maxFrameMs: worse("maxFrameMs"),
        p95FrameMs: worse("p95FrameMs"),
        longFrames: worse("longFrames"),
        maxMountedRows: worse("maxMountedRows"),
      };`,
  },
];
