// perf/scenarios.mjs — what the benchmark measures, in the page itself.
// Frame times are rAF intervals (every frame, not only long ones); long
// frames come from the Long Animation Frames API; mounted rows count real
// diff rows (placeholders excluded).
import { APP_DIR, BIG_FILE, LOCKFILE } from "./fixture.mjs";

const PR = "octo%2Fsmoke%2F42";
const hashFor = ({ file, dir }) =>
  `#pr=${PR}&file=${encodeURIComponent(file)}&view=split${dir === undefined ? "" : `&dir=${encodeURIComponent(dir)}`}`;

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
const scrollProbe = async (pxPerFrame, maxFrames) => {
  const sc = pane(); sc.scrollTop = 0; await wait(800);
  const loaf = []; const po = new PerformanceObserver((l) => loaf.push(...l.getEntries())); po.observe({ type: "long-animation-frame" });
  const intervals = []; let maxRows = rows(); let prev = await frame(); const startTop = sc.scrollTop;
  for (let i = 0; i < maxFrames && sc.scrollTop + sc.clientHeight < sc.scrollHeight - 2; i++) {
    sc.scrollTop += pxPerFrame; const now = await frame(); intervals.push(now - prev); prev = now; maxRows = Math.max(maxRows, rows());
  }
  await wait(300); po.disconnect();
  return { scrolledPx: sc.scrollTop - startTop, maxFrameMs: Math.max(0, ...intervals), p95FrameMs: pct(intervals, 0.95), longFrames: loaf.filter((f) => f.duration > 50).length, maxMountedRows: maxRows };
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
    name: "hold-next",
    hash: hashFor({ file: `${APP_DIR}/mod-00.ts`, dir: APP_DIR }),
    body: String.raw`
      await until(() => pane());
      // The context is a persisted preference an earlier scenario may have
      // left at Full: pin the default, so this measures navigation itself.
      await setContext("3 lines");
      await until(() => rows() > 0);
      await wait(800);
      const fileOf = () => new URLSearchParams(location.hash.slice(1)).get("file");
      const files = new Set([fileOf()]);
      const loaf = []; const po = new PerformanceObserver((l) => loaf.push(...l.getEntries())); po.observe({ type: "long-animation-frame" });
      const intervals = []; let prev = await frame();
      for (let i = 0; i < 40; i++) {
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true, repeat: i % 4 !== 0 }));
        const now = await frame(); intervals.push(now - prev); prev = now;
        files.add(fileOf());
      }
      for (let i = 0; i < 30; i++) { const now = await frame(); intervals.push(now - prev); prev = now; files.add(fileOf()); }
      po.disconnect();
      if (files.size < 3) throw new Error("n did not cross files: " + [...files].join(", "));
      return { maxFrameMs: Math.max(0, ...intervals), p95FrameMs: pct(intervals, 0.95), longFrames: loaf.filter((f) => f.duration > 50).length };`,
  },
];
