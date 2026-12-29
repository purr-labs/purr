#!/usr/bin/env bun
/**
 * .smoke/shots.mjs — Screenshot and behavior driver for purr.
 *
 * Drives headless Chrome over raw DevTools CDP with ZERO external dependencies
 * (built-in WebSocket, child_process, fs, net, crypto).
 * Compares PNGs using ImageMagick `compare` (-metric AE -fuzz 0%) and logs
 * behavior JSON (surfaces, activeElement, focusVisible, styles).
 *
 * USAGE:
 *   # Capture screenshots and behavior logs for all or matching scenarios:
 *   bun .smoke/shots.mjs capture --out .smoke-shots/before [--only <glob>] [--matrix core|full] [--variants <regex>]
 *
 *   # Compare two capture directories:
 *   bun .smoke/shots.mjs compare .smoke-shots/before .smoke-shots/after [--out .smoke-shots/diff] [--fuzz 0%]
 *
 *   # Full A/B run: capture base git ref in a temporary worktree, capture HEAD, and compare:
 *   bun .smoke/shots.mjs ab --base <sha-or-branch> [--out .smoke-shots] [--only <glob>] [--matrix core|full]
 *
 * SELECTOR RULE (enforced by driver):
 *   Only `role`, `aria-*`, `data-*`, `id`, or HTML tag names are allowed in scenarios.
 *   Class selectors (.class) are strictly rejected because CSS Modules rename classes.
 */

import cp from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ChromeClient, getFreePort } from "./cdp.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(import.meta.url), "../..");

const KILL_MOTION_CSS = `
  *,*::before,*::after {
    animation: none !important;
    transition: none !important;
    caret-color: transparent !important;
    scroll-behavior: auto !important;
  }
  html, body, * {
    scrollbar-width: none !important;
  }
  *::-webkit-scrollbar {
    display: none !important;
    width: 0 !important;
    height: 0 !important;
  }
`;

const RESOLVE_SELECTOR_JS = `
  function resolveSelector(sel) {
    const textMatch = sel.match(/^(.*):text\\((.*?)\\)$/);
    return textMatch
      ? [...document.querySelectorAll(textMatch[1] || "*")].find(
          (candidate) => candidate.textContent?.trim() === textMatch[2],
        ) ?? null
      : document.querySelector(sel);
  }
`;

// Keys `["key", name]` presses with no text: menus and lists move by them.
const NAMED_KEYS = {
  ArrowDown: { code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowUp: { code: "ArrowUp", windowsVirtualKeyCode: 38 },
  Home: { code: "Home", windowsVirtualKeyCode: 36 },
  End: { code: "End", windowsVirtualKeyCode: 35 },
};

// ------------------------------------------------------------------- Utilities

/** Safely read JSON from disk with an optional validation guard. */
export function readJson(filePath, guard = () => true) {
  const content = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(content);
  if (!guard(parsed)) {
    throw new Error(`Invalid JSON schema in ${filePath}`);
  }
  return parsed;
}

/** Check that web/dist/index.html is newer than all files in web/src. */
function checkStaleBuild(rootDir) {
  const distHtml = path.join(rootDir, "web", "dist", "index.html");
  if (!fs.existsSync(distHtml)) {
    console.error("Error: web/dist/index.html does not exist. Run 'bun run build:web' first.");
    process.exit(1);
  }
  const distMtime = fs.statSync(distHtml).mtimeMs;

  let newestSrcMtime = 0;
  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else {
        const m = fs.statSync(full).mtimeMs;
        if (m > newestSrcMtime) newestSrcMtime = m;
      }
    }
  }
  walk(path.join(rootDir, "web", "src"));

  if (distMtime < newestSrcMtime) {
    console.error("Error: web/dist is stale (older than web/src). Run 'bun run build:web' first.");
    process.exit(1);
  }
}

const compareText = (a, b) => a.localeCompare(b);

/** Enforce the RFC selector rule: only role, aria-*, data-*, id, tag. No .class. */
function validateSelector(sel) {
  if (typeof sel !== "string") return;
  // Strip out attribute brackets [ ... ] before testing for class dots
  const stripped = sel.replace(/\[[^\]]*\]/g, "");
  if (/\.[a-zA-Z_-]/.test(stripped)) {
    throw new Error(
      `Selector rule violation: class selectors are forbidden in scenarios: "${sel}". Use role, aria-*, data-*, id, or tag name.`,
    );
  }
}

/** Calculate SHA-256 hash of font families for metadata matching. */
function getFcListHash() {
  try {
    const out = cp.execSync("fc-list : family", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return crypto.createHash("sha256").update(out).digest("hex");
  } catch {
    return "unknown";
  }
}

// ---------------------------------------------------------------- Server Boot

async function bootServer(rootDir, port, fixture) {
  const fixtureJson = JSON.stringify(fixture ?? {});
  let stderr = "";
  const proc = cp.spawn(
    "bash",
    [path.join(rootDir, ".smoke", "run.sh"), String(port), fixtureJson],
    {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  proc.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  const start = Date.now();
  const url = `http://127.0.0.1:${port}/`;
  let ok = false;
  while (Date.now() - start < 20000) {
    if (proc.exitCode !== null) {
      throw new Error(`Server exited prematurely with code ${proc.exitCode}: ${stderr}`);
    }
    try {
      const res = await fetch(url);
      if (res.status === 200) {
        ok = true;
        break;
      }
    } catch {
      // connecting
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ok) {
    proc.kill("SIGTERM");
    throw new Error(`Server failed to respond on ${url} within 20s: ${stderr}`);
  }
  return proc;
}

// -------------------------------------------------------------- Chrome & CDP

class TargetSession {
  constructor(client, targetId, sessionId, viewport) {
    this.client = client;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.viewport = viewport;
    this.inFlightRequests = 0;
    this.motionKillStyleSheetId = null;

    this.eventListener = (msg) => {
      if (msg.sessionId !== this.sessionId) return;
      if (msg.method === "Network.requestWillBeSent") {
        if (msg.params?.type === "EventSource" || msg.params?.request?.url?.includes("/api/events"))
          return;
        this.inFlightRequests++;
      } else if (
        msg.method === "Network.loadingFinished" ||
        msg.method === "Network.loadingFailed"
      ) {
        if (this.inFlightRequests > 0) this.inFlightRequests--;
      }
    };
    this.client.eventListeners.add(this.eventListener);
  }

  send(method, params = {}) {
    return this.client.send(method, params, this.sessionId);
  }

  async evaluate(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      // The thrown error's own message (`text` alone is just "Uncaught").
      const thrown = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text;
      throw new Error(`Evaluation failed: ${thrown} (${expression})`);
    }
    return res.result?.value;
  }

  async initialize(themeConfig, port, scenarioPath = "") {
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("Network.enable");
    await this.send("DOM.enable");
    await this.send("CSS.enable");

    await this.send("Emulation.setDeviceMetricsOverride", {
      width: this.viewport.width,
      height: this.viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await this.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
    await this.send("Emulation.setLocaleOverride", { locale: "en-US" });

    try {
      await this.send("Page.setFontFamilies", {
        fontFamilies: {
          standard: "DejaVu Sans",
          sansSerif: "DejaVu Sans",
          monospace: "DejaVu Sans Mono",
        },
      });
    } catch {}

    await this.send("Network.setBlockedURLs", {
      urls: ["*github.com/*.png", "*githubusercontent.com/*"],
    });

    const initScript = `
      (() => {
        const FIXED_TIME = 1788436800000; // 2026-09-03T12:00:00Z
        const OrigDate = Date;
        class FrozenDate extends OrigDate {
          constructor(...args) {
            if (args.length === 0) super(FIXED_TIME);
            else super(...args);
          }
          static now() { return FIXED_TIME; }
        }
        FrozenDate.UTC = OrigDate.UTC;
        FrozenDate.parse = OrigDate.parse;
        globalThis.Date = FrozenDate;

        try {
          localStorage.setItem("purr.theme", ${JSON.stringify(themeConfig.theme)});
          localStorage.setItem("purr.lightTheme", ${JSON.stringify(themeConfig.lightTheme)});
          localStorage.setItem("purr.darkTheme", ${JSON.stringify(themeConfig.darkTheme)});
          localStorage.setItem("purr.colorVision", ${JSON.stringify(themeConfig.colorVision ?? "full")});
        } catch {}
      })();
    `;
    await this.send("Page.addScriptToEvaluateOnNewDocument", { source: initScript });

    // Navigate to server
    const targetUrl = `http://127.0.0.1:${port}/${scenarioPath}`;
    const loadPromise = new Promise((resolve) => {
      const handler = (msg) => {
        if (msg.sessionId === this.sessionId && msg.method === "Page.loadEventFired") {
          this.client.eventListeners.delete(handler);
          resolve();
        }
      };
      this.client.eventListeners.add(handler);
    });

    await this.send("Page.navigate", { url: targetUrl });
    await loadPromise;

    // Wait for React to mount App inside #root and initial diff to render
    await this.evaluate(`
      new Promise((resolve) => {
        const isReady = () => {
          const hasContent = Boolean(document.querySelector("[data-ui-gallery], .diff-table, .empty, .file-tree, [data-file-tree], .pr-browser, [data-pr-browser]"));
          const hasLoading = Boolean(document.querySelector(".loading-line, [data-loading-line], [aria-busy='true']:not(button)"));
          return hasContent && !hasLoading;
        };
        if (isReady()) return resolve();
        const obs = new MutationObserver(() => {
          if (isReady()) {
            obs.disconnect();
            resolve();
          }
        });
        obs.observe(document.documentElement, { childList: true, subtree: true });
        setTimeout(resolve, 8000);
      })
    `);

    // Inject motion-kill stylesheet
    const { frameTree } = await this.send("Page.getFrameTree");
    const frameId = frameTree.frame.id;
    const { styleSheetId } = await this.send("CSS.createStyleSheet", { frameId });
    this.motionKillStyleSheetId = styleSheetId;
    await this.send("CSS.setStyleSheetText", { styleSheetId, text: KILL_MOTION_CSS });

    await this.settle();
  }

  async settle({ inFlight = false } = {}) {
    await this.evaluate("document.fonts.ready");

    if (!inFlight) {
      let lastActivity = Date.now();
      const start = Date.now();
      while (Date.now() - start < 10000) {
        if (this.inFlightRequests > 0) {
          lastActivity = Date.now();
          await new Promise((r) => setTimeout(r, 50));
        } else {
          if (Date.now() - lastActivity >= 250) {
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
      }

      const busyStart = Date.now();
      while (Date.now() - busyStart < 5000) {
        const busy = await this.evaluate(`
          Boolean(document.querySelector('[aria-busy="true"], [role="progressbar"], .loading-line, [data-loading-line]'))
        `);
        if (!busy) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    }

    await this.evaluate(`
      new Promise((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(resolve);
        });
      })
    `);
  }

  async getElementRect(selector) {
    validateSelector(selector);
    const rect = await this.evaluate(`
      (() => {
        ${RESOLVE_SELECTOR_JS}
        const el = resolveSelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      })()
    `);
    if (!rect) throw new Error(`Element not found for selector: ${selector}`);
    return rect;
  }

  async click(selector, settle = true) {
    const rect = await this.getElementRect(selector);
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    if (settle) {
      await this.settle();
    }
  }

  async hover(selector) {
    const rect = await this.getElementRect(selector);
    const outsideX = Math.max(0, rect.left - 8);
    const outsideY = Math.max(0, rect.top - 8);
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: outsideX, y: outsideY });
    await new Promise((r) => setTimeout(r, 20));
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: centerX, y: centerY });
    await this.settle();
  }

  async park() {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
    await this.settle();
  }

  async tabTo(selector) {
    validateSelector(selector);
    let matched = false;
    for (let attempt = 0; attempt < 25; attempt++) {
      const isMatch = await this.evaluate(
        `Boolean(document.activeElement && document.activeElement.matches(${JSON.stringify(selector)}))`,
      );
      if (isMatch) {
        matched = true;
        break;
      }
      await this.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Tab",
        code: "Tab",
        windowsVirtualKeyCode: 9,
      });
      await this.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Tab",
        code: "Tab",
        windowsVirtualKeyCode: 9,
      });
      await this.settle();
    }
    if (!matched) {
      throw new Error(`tabTo failed to match selector "${selector}" after 25 Tab presses`);
    }
  }

  async key(keyString) {
    if (keyString === "Escape") {
      await this.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
      });
      await this.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
      });
    } else if (keyString === "Enter") {
      await this.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      });
      await this.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      });
    } else if (keyString === "Tab") {
      await this.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Tab",
        code: "Tab",
        windowsVirtualKeyCode: 9,
      });
      await this.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Tab",
        code: "Tab",
        windowsVirtualKeyCode: 9,
      });
    } else if (keyString === "?") {
      await this.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "?",
        code: "Slash",
        text: "?",
        unmodifiedText: "/",
        windowsVirtualKeyCode: 191,
        modifiers: 8, // Shift
      });
      await this.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "?",
        code: "Slash",
        windowsVirtualKeyCode: 191,
        modifiers: 8,
      });
    } else if (keyString === "Ctrl+Enter" || keyString === "Cmd+Enter") {
      await this.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        modifiers: 2, // Control
      });
      await this.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        modifiers: 2,
      });
    } else if (keyString === "Ctrl+," || keyString === "Cmd+,") {
      await this.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: ",",
        code: "Comma",
        windowsVirtualKeyCode: 188,
        modifiers: 2, // Control
      });
      await this.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: ",",
        code: "Comma",
        windowsVirtualKeyCode: 188,
        modifiers: 2,
      });
    } else if (keyString === "Ctrl+K" || keyString === "Cmd+K") {
      await this.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "k",
        code: "KeyK",
        text: "k",
        windowsVirtualKeyCode: 75,
        modifiers: 2, // Control
      });
      await this.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "k",
        code: "KeyK",
        windowsVirtualKeyCode: 75,
        modifiers: 2,
      });
    } else if (/^Shift\+[A-Z]$/.test(keyString)) {
      // A capital letter as a person types it: with Shift held.
      const letter = keyString.slice(-1);
      const event = {
        key: letter,
        code: `Key${letter}`,
        windowsVirtualKeyCode: letter.charCodeAt(0),
        modifiers: 8,
      };
      await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...event, text: letter });
      await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
    } else if (Object.hasOwn(NAMED_KEYS, keyString)) {
      const { code, windowsVirtualKeyCode } = NAMED_KEYS[keyString];
      const event = { key: keyString, code, windowsVirtualKeyCode };
      await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...event });
      await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
    } else {
      // Single character
      await this.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: keyString,
        text: keyString,
      });
      await this.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: keyString,
      });
    }
    await this.settle({ inFlight: true });
  }

  async type(text) {
    for (const char of text) {
      await this.send("Input.dispatchKeyEvent", { type: "keyDown", key: char, text: char });
      await this.send("Input.dispatchKeyEvent", { type: "keyUp", key: char });
    }
    await this.settle();
  }

  /**
   * Answers the page's requests to each URL prefix in `routes` here, before they leave Chrome:
   * `"hang"` never answers (an image still loading), `"fail"` fails it as a network error, and
   * `{ svg }` answers that SVG. Every other request goes on as before.
   */
  async routeRequests(routes) {
    const prefixes = Object.keys(routes);
    this.client.eventListeners.add((msg) => {
      if (msg.sessionId !== this.sessionId || msg.method !== "Fetch.requestPaused") return;
      const { requestId, request } = msg.params;
      const route = routes[prefixes.find((prefix) => request.url.startsWith(prefix)) ?? ""];
      if (route === "hang") return;
      if (route === "fail") {
        void this.send("Fetch.failRequest", { requestId, errorReason: "ConnectionRefused" });
      } else if (route?.svg !== undefined) {
        void this.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "image/svg+xml" }],
          body: Buffer.from(route.svg).toString("base64"),
        });
      } else {
        void this.send("Fetch.continueRequest", { requestId });
      }
    });
    await this.send("Fetch.enable", {
      patterns: prefixes.map((prefix) => ({ urlPattern: `${prefix}*` })),
    });
  }

  async assertOpen(selector, timeoutMs = 3000) {
    validateSelector(selector);
    const start = Date.now();
    let isOpen = false;
    while (Date.now() - start < timeoutMs) {
      isOpen = await this.evaluate(`
        (() => {
          ${RESOLVE_SELECTOR_JS}
          const el = resolveSelector(${JSON.stringify(selector)});
          if (!el) return false;
          const r = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        })()
      `);
      if (isOpen) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!isOpen) throw new Error(`assertOpen failed for selector: "${selector}"`);
  }

  async assertClosed(selector, timeoutMs = 3000) {
    validateSelector(selector);
    const start = Date.now();
    let isClosed = false;
    while (Date.now() - start < timeoutMs) {
      isClosed = await this.evaluate(`
        (() => {
          ${RESOLVE_SELECTOR_JS}
          const el = resolveSelector(${JSON.stringify(selector)});
          if (!el) return true;
          const r = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return r.width === 0 || r.height === 0 || style.display === 'none' || style.visibility === 'hidden';
        })()
      `);
      if (isClosed) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!isClosed) throw new Error(`assertClosed failed for selector: "${selector}"`);
  }

  async assertReviewed(timeoutMs = 3000) {
    const start = Date.now();
    let isReviewed = false;
    while (Date.now() - start < timeoutMs) {
      isReviewed = await this.evaluate(`
        (() => {
          const input = document.querySelector('input[type="checkbox"][aria-label*="reviewed" i]')
            || [...document.querySelectorAll('input[type="checkbox"]')].find(cb => cb.closest('label')?.textContent?.includes('Reviewed'));
          return Boolean(input && input.checked);
        })()
      `);
      if (isReviewed) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!isReviewed) throw new Error("assertReviewed failed: file is not marked reviewed");
  }

  async captureScreenshot() {
    const { data } = await this.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: false,
      clip: { x: 0, y: 0, width: this.viewport.width, height: this.viewport.height, scale: 1 },
    });
    return Buffer.from(data, "base64");
  }

  async getStyleSnapshot() {
    return await this.evaluate(`
      (() => {
        const PROPS = [
          "display",
          "fontSize",
          "fontWeight",
          "lineHeight",
          "paddingTop",
          "paddingRight",
          "paddingBottom",
          "paddingLeft",
          "gap",
          "borderRadius",
          "borderTopWidth",
          "borderTopColor",
          "color",
          "backgroundColor",
          "boxShadow",
          "opacity",
        ];
        const els = [...document.querySelectorAll(
          "button, input, textarea, kbd, [role], [data-surface], [data-gallery-btn], [data-gallery-surface]"
        )].filter((el) => {
          const r = el.getBoundingClientRect();
          const cs = window.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden";
        });
        const seen = new Map();
        const out = {};
        for (const el of els.slice(0, 120)) {
          const tag = el.tagName.toLowerCase();
          const role = el.getAttribute("role");
          const label =
            el.getAttribute("data-gallery-btn") ||
            el.getAttribute("data-gallery-surface") ||
            el.getAttribute("aria-label") ||
            el.textContent?.trim().slice(0, 32) ||
            "";
          const baseKey = [tag, role, label].filter(Boolean).join(":");
          const n = (seen.get(baseKey) ?? 0) + 1;
          seen.set(baseKey, n);
          const key = n === 1 ? baseKey : baseKey + "#" + n;
          const r = el.getBoundingClientRect();
          const cs = window.getComputedStyle(el);
          const entry = {
            rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)].join(","),
          };
          for (const p of PROPS) entry[p] = cs[p];
          out[key] = entry;
        }
        return out;
      })()
    `);
  }

  async getBehaviorRecord(stepIndex, stepInfo) {
    // Read computed styles with motion sheet momentarily emptied
    if (this.motionKillStyleSheetId) {
      await this.send("CSS.setStyleSheetText", {
        styleSheetId: this.motionKillStyleSheetId,
        text: "",
      });
    }

    const res = await this.evaluate(`
      (() => {
        const surfaceEls = [...document.querySelectorAll(
          '[data-surface],[role=dialog],[role=alertdialog],[role=tooltip],[role=menu],[role=listbox]'
        )].filter(el => {
          const r = el.getBoundingClientRect();
          const cs = window.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
        });

        const surfaces = surfaceEls.map(el => {
          const r = el.getBoundingClientRect();
          const role = el.getAttribute('role');
          const label = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || null;
          const surface = el.getAttribute('data-surface');
          const inPortal = !document.getElementById('root')?.contains(el);
          return {
            role,
            label,
            surface,
            rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
            inPortal
          };
        });

        const activeEl = document.activeElement;
        const active = activeEl && activeEl !== document.body ? {
          tag: activeEl.tagName.toLowerCase(),
          role: activeEl.getAttribute('role'),
          label: activeEl.getAttribute('aria-label') || activeEl.getAttribute('aria-labelledby') || null,
          surface: activeEl.closest('[data-surface]')?.getAttribute('data-surface') ?? null,
          focusVisible: activeEl.matches(':focus-visible')
        } : null;

        const styles = {};
        for (const el of surfaceEls) {
          const cs = window.getComputedStyle(el);
          const key = (el.getAttribute('data-surface') || el.getAttribute('role') || 'surface') + ':' + (el.getAttribute('aria-label') || '');
          styles[key] = {
            transition: cs.transition || "none",
            animationName: cs.animationName || "none"
          };
        }

        const textarea = document.querySelector('textarea');
        const composer = textarea ? {
          value: textarea.value,
          readOnly: textarea.readOnly,
        } : null;
        const toastEl = document.querySelector('[data-toast],[role="status"]');
        const toast = toastEl ? toastEl.textContent?.trim() : null;
        const reviewedInput = document.querySelector('input[type="checkbox"][aria-label*="reviewed" i]')
          || [...document.querySelectorAll('input[type="checkbox"]')].find(cb => cb.closest('label')?.textContent?.includes('Reviewed'));
        const fileReviewed = reviewedInput ? reviewedInput.checked : null;

        return { surfaces, active, styles, composer, toast, fileReviewed };
      })()
    `);

    // Restore motion kill sheet
    if (this.motionKillStyleSheetId) {
      await this.send("CSS.setStyleSheetText", {
        styleSheetId: this.motionKillStyleSheetId,
        text: KILL_MOTION_CSS,
      });
    }

    return {
      i: stepIndex,
      step: stepInfo,
      surfaces: res.surfaces,
      active: res.active,
      styles: res.styles,
      composer: res.composer,
      toast: res.toast,
      fileReviewed: res.fileReviewed,
    };
  }

  async close() {
    this.client.eventListeners.delete(this.eventListener);
    await this.send("Target.closeTarget", { targetId: this.targetId });
  }
}

// ----------------------------------------------------------- Driver Commands

async function runCapture(options) {
  const rootDir = options.rootDir ?? ROOT_DIR;
  checkStaleBuild(rootDir);

  const outDir = path.resolve(process.cwd(), options.out);
  fs.mkdirSync(outDir, { recursive: true });

  const { scenarios } = await import("./scenarios.mjs");
  const pattern = options.only ?? "*";
  const regex = new RegExp(`^${pattern.replace(/\*/g, ".*")}$`);
  const filtered = scenarios.filter((s) => regex.test(s.name));

  if (filtered.length === 0) {
    console.log(`No scenarios matched filter: "${pattern}"`);
    return;
  }

  const chromeProfile = path.join(rootDir, ".smoke", "run", "chrome");
  const chrome = await ChromeClient.launch(chromeProfile);

  const meta = {
    chromeVersion: chrome.versionData["Browser"],
    chromeFlags: chrome.args,
    fcListHash: getFcListHash(),
    viewport: { width: 1440, height: 900 },
    timestamp: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(outDir, "meta.json"), JSON.stringify(meta, null, 2));

  try {
    for (const scenario of filtered) {
      console.log(`Running scenario: ${scenario.name}`);
      const themes = options.matrix === "full" ? scenario.themes : ["github-light", "github-dark"];
      // A scenario may list explicit `variants` (theme family, mode, colour
      // vision, viewport width) for its full matrix; the others map each theme
      // name as before, at 1440 px.
      const variants =
        options.matrix === "full" && Array.isArray(scenario.variants)
          ? scenario.variants
          : themes.map((themeName) => {
              const isDark = themeName === "github-dark" || themeName === "ink";
              return {
                name: themeName,
                theme: isDark ? "dark" : "light",
                lightTheme: themeName === "latte" ? "latte" : "github-light",
                darkTheme: themeName === "ink" ? "ink" : "github-dark",
                colorVision: "full",
                width: 1440,
              };
            });

      // `--variants <regex>` recaptures only the matching variants.
      const variantFilter = options.variants ? new RegExp(`^(?:${options.variants})$`) : null;
      for (const variant of variants) {
        const themeName = variant.name;
        if (variantFilter && !variantFilter.test(themeName)) continue;
        console.log(`  theme: ${themeName}`);
        const themeConfig = {
          theme: variant.theme,
          lightTheme: variant.lightTheme,
          darkTheme: variant.darkTheme,
          colorVision: variant.colorVision ?? "full",
        };

        const port = await getFreePort();
        const server = await bootServer(rootDir, port, scenario.fixture);
        const { targetId, sessionId } = await chrome.createTarget();
        const session = new TargetSession(chrome, targetId, sessionId, {
          width: variant.width ?? 1440,
          height: 900,
        });

        const scenarioOutDir = path.join(outDir, scenario.name, themeName);
        fs.mkdirSync(scenarioOutDir, { recursive: true });

        const behaviorLog = [];
        const styleSnapshots = {};
        let shotIndex = 1;

        try {
          if (scenario.routes) await session.routeRequests(scenario.routes);
          // `matchColorScheme`: the system's colour scheme is the theme's mode, as on a machine
          // whose appearance matches purr's (`<picture>` sources follow the system's).
          if (scenario.matchColorScheme) {
            await session.send("Emulation.setEmulatedMedia", {
              features: [{ name: "prefers-color-scheme", value: variant.theme }],
            });
          }
          await session.initialize(themeConfig, port, scenario.path ?? "");

          // One step: its op with its arguments; a `record` step's value to add to the behavior log.
          const runOp = async (op, args) => {
            let extraRecord = null;
            if (op === "click") {
              await session.click(args[0]);
            } else if (op === "clickNoSettle") {
              await session.click(args[0], false);
            } else if (op === "hover") {
              await session.hover(args[0]);
            } else if (op === "park") {
              await session.park();
            } else if (op === "key") {
              await session.key(args[0]);
            } else if (op === "type") {
              await session.type(args[0]);
            } else if (op === "tabTo") {
              await session.tabTo(args[0]);
            } else if (op === "wait") {
              await new Promise((r) => setTimeout(r, args[0]));
            } else if (op === "settle") {
              await session.settle();
            } else if (op === "assertOpen") {
              await session.assertOpen(args[0], args[1]);
            } else if (op === "assertClosed") {
              await session.assertClosed(args[0]);
            } else if (op === "assertReviewed") {
              await session.assertReviewed();
            } else if (op === "eval") {
              await session.evaluate(args[0]);
            } else if (op === "fakeState") {
              // Changes the fake GitHub's state mid-scenario (run.sh writes it
              // per run; the fake reads it on every request). `keychain:
              // "refuse" | "allow"` instead creates or removes the flag file
              // the smoke keychain (perf/serve.ts) refuses an app identity's
              // credential by.
              const { keychain, ...rest } = args[0];
              if (keychain !== undefined) {
                const flag = path.join(rootDir, ".smoke", "run", "keychain-refused");
                if (keychain === "refuse") fs.writeFileSync(flag, "");
                else fs.rmSync(flag, { force: true });
              }
              if (Object.keys(rest).length > 0) {
                const statePath = path.join(rootDir, ".smoke", "run", "state.json");
                const current = JSON.parse(fs.readFileSync(statePath, "utf8"));
                fs.writeFileSync(statePath, JSON.stringify({ ...current, ...rest }));
              }
            } else if (op === "resetLog") {
              // Empties a log under `.smoke/run`, so the next assertLog sees only what follows.
              fs.writeFileSync(path.join(rootDir, ".smoke", "run", args[0]), "");
            } else if (op === "assertLog") {
              // A log the smoke server writes beside its state (`.smoke/run`),
              // e.g. `keychain-reads.log`: its lines must be exactly these.
              // `{ prefix, unordered }` keeps the lines starting so and compares them as a set.
              const [name, expected, opts = {}] = args;
              if (typeof name !== "string") throw new Error("assertLog: name a log file");
              const file = path.join(rootDir, ".smoke", "run", name);
              let lines = fs.existsSync(file)
                ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
                : [];
              if (opts.prefix !== undefined) lines = lines.filter((l) => l.startsWith(opts.prefix));
              const want = opts.unordered ? expected.toSorted(compareText) : expected;
              if (opts.unordered) lines = lines.toSorted(compareText);
              if (JSON.stringify(lines) !== JSON.stringify(want)) {
                throw new Error(
                  `${name}: ${JSON.stringify(lines)}, expected ${JSON.stringify(want)}`,
                );
              }
            } else if (op === "until") {
              // ["until", done, steps, rounds, report]: runs `steps` until the page's `done`
              // expression holds, at most `rounds` times (required, small); then fails with the
              // page's `report` expression.
              const [done, body, rounds, report = "document.title"] = args;
              if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) {
                throw new Error(`until: name a bound of 1 to 10 rounds, not ${rounds}`);
              }
              for (let round = 0; !(await session.evaluate(done)); round++) {
                if (round === rounds) {
                  const shows = await session.evaluate(report);
                  throw new Error(
                    `until: ${done} still fails after ${rounds} rounds; the page shows ${shows}`,
                  );
                }
                for (const [subOp, ...subArgs] of body) {
                  console.log(`      ${subOp} ${JSON.stringify(subArgs)}`);
                  await runOp(subOp, subArgs);
                }
              }
            } else if (op === "record") {
              const value = await session.evaluate(args[1]);
              extraRecord = { [args[0]]: value };
            } else if (op === "shot" || op === "shotNoSettle") {
              const opts = typeof args[1] === "object" && args[1] !== null ? args[1] : {};
              if (op === "shot" && opts.settle !== false) await session.settle(opts);
              const label = args[0];
              const pngBuf = await session.captureScreenshot();
              const labelStr = typeof label === "string" ? label : JSON.stringify(label);
              const filename = `${String(shotIndex++).padStart(2, "0")}-${labelStr}.png`;
              fs.writeFileSync(path.join(scenarioOutDir, filename), pngBuf);
              if (options["style-snapshots"]) {
                styleSnapshots[filename] = await session.getStyleSnapshot();
              }
            }
            return extraRecord;
          };

          for (let stepIdx = 0; stepIdx < scenario.steps.length; stepIdx++) {
            const step = scenario.steps[stepIdx];
            const [op, ...args] = step;
            const opStr = typeof op === "string" ? op : JSON.stringify(op);
            console.log(`    step ${stepIdx}: ${opStr} ${JSON.stringify(args)}`);

            const extraRecord = await runOp(op, args);

            const record = await session.getBehaviorRecord(stepIdx, { op, args });
            if (extraRecord !== null) Object.assign(record, extraRecord);
            behaviorLog.push(record);
          }

          fs.writeFileSync(
            path.join(scenarioOutDir, "behavior.json"),
            JSON.stringify(behaviorLog, null, 2),
          );
          if (options["style-snapshots"]) {
            fs.writeFileSync(
              path.join(scenarioOutDir, "style-snapshots.json"),
              JSON.stringify(styleSnapshots, null, 2),
            );
          }
        } finally {
          await session.close();
          server.kill("SIGTERM");
        }
      }
    }
  } finally {
    await chrome.close();
  }
}

/** Normalize behavior log to remove dynamic react IDs and surface migration differences. */
function normalizeBehavior(obj) {
  if (Array.isArray(obj)) {
    return obj.map(normalizeBehavior);
  }
  if (obj && typeof obj === "object") {
    const res = {};
    for (const [k, v] of Object.entries(obj)) {
      let normK = k;
      if (normK.startsWith("dialog:") || normK.startsWith("sheet:")) {
        normK = "surface:" + normK.slice(normK.indexOf(":") + 1);
      }
      if (k === "surface" && (v === "sheet" || v === null)) {
        res[normK] = null;
      } else {
        res[normK] = normalizeBehavior(v);
      }
    }
    return res;
  }
  if (typeof obj === "string") {
    return obj.replace(/:r[0-9a-zA-Z_-]+:/g, ":id:");
  }
  return obj;
}

async function runCompare(beforeDir, afterDir, options = {}) {
  const diffDir = options.out ?? path.join(path.dirname(beforeDir), "diff");
  fs.mkdirSync(diffDir, { recursive: true });

  const beforeMeta = readJson(path.join(beforeDir, "meta.json"));
  const afterMeta = readJson(path.join(afterDir, "meta.json"));

  if (beforeMeta.fcListHash !== afterMeta.fcListHash) {
    console.error("Warning: fcListHash differs between before and after runs.");
  }

  // Discover all pngs in beforeDir
  const onlyPattern = options.only ? new RegExp("^" + options.only.replace(/\*/g, ".*")) : null;
  const shots = [];
  function walk(dir, rel = "") {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const relPath = path.join(rel, ent.name);
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(fullPath, relPath);
      } else if (ent.name.endsWith(".png")) {
        if (!onlyPattern || onlyPattern.test(relPath)) {
          shots.push(relPath);
        }
      }
    }
  }
  walk(beforeDir);

  const results = [];
  let allZero = true;

  for (const shot of shots) {
    const beforePng = path.join(beforeDir, shot);
    const afterPng = path.join(afterDir, shot);
    const outDiffPng = path.join(diffDir, shot);
    fs.mkdirSync(path.dirname(outDiffPng), { recursive: true });

    if (!fs.existsSync(afterPng)) {
      results.push({ shot, pixels: -1, error: "Missing after shot" });
      allZero = false;
      continue;
    }

    try {
      const cmd = `compare -metric AE -fuzz ${options.fuzz ?? "0%"} "${beforePng}" "${afterPng}" "${outDiffPng}"`;
      const out = cp.execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      const pixels = parseInt(out.trim() || "0", 10);
      results.push({ shot, pixels, ok: pixels === 0 });
      if (pixels !== 0) allZero = false;
    } catch (err) {
      // ImageMagick compare outputs pixel count to stderr and returns exit code 1 when differing
      const stderr = err.stderr ? err.stderr.toString().trim() : "";
      const pixels = parseInt(stderr || "0", 10);
      results.push({ shot, pixels, ok: pixels === 0 });
      if (pixels !== 0) allZero = false;
    }
  }

  // Compare behavior logs
  const behaviorDiffs = [];
  function walkBehavior(dir, rel = "") {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const relPath = path.join(rel, ent.name);
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkBehavior(fullPath, relPath);
      } else if (ent.name === "behavior.json") {
        if (onlyPattern && !onlyPattern.test(relPath)) continue;
        const afterLogPath = path.join(afterDir, relPath);
        if (fs.existsSync(afterLogPath)) {
          const bLog = normalizeBehavior(readJson(fullPath));
          const aLog = normalizeBehavior(readJson(afterLogPath));
          const bStr = JSON.stringify(bLog);
          const aStr = JSON.stringify(aLog);
          if (bStr !== aStr) {
            behaviorDiffs.push(relPath);
            allZero = false;
          }
        }
      }
    }
  }
  walkBehavior(beforeDir);

  // Generate report.md
  let report = `# Visual & Behavior Comparison Report\n\n`;
  report += `**Total Shots:** ${results.length}\n`;
  report += `**Zero-pixel matches:** ${results.filter((r) => r.pixels === 0).length}\n`;
  report += `**Mismatches:** ${results.filter((r) => r.pixels !== 0).length}\n`;
  report += `**Behavior Log Diffs:** ${behaviorDiffs.length}\n\n`;

  report += `## Detailed Results\n\n| Shot | Pixel Diff | Status |\n|---|---|---|\n`;
  for (const r of results) {
    report += `| \`${r.shot}\` | ${r.pixels} | ${r.pixels === 0 ? "PASSED" : "FAILED"} |\n`;
  }
  const failedShots = results.filter((r) => r.pixels > 0);
  if (failedShots.length > 0) {
    const styleDeltas = [];
    for (const f of failedShots) {
      const shotFile = path.basename(f.shot);
      const bSnapPath = path.join(
        path.dirname(path.join(beforeDir, f.shot)),
        "style-snapshots.json",
      );
      const aSnapPath = path.join(
        path.dirname(path.join(afterDir, f.shot)),
        "style-snapshots.json",
      );
      if (!fs.existsSync(bSnapPath) || !fs.existsSync(aSnapPath)) continue;
      const bSnap = readJson(bSnapPath)[shotFile] ?? {};
      const aSnap = readJson(aSnapPath)[shotFile] ?? {};
      for (const [elKey, bStyles] of Object.entries(bSnap)) {
        const aStyles = aSnap[elKey];
        if (!aStyles) continue;
        for (const [prop, bVal] of Object.entries(bStyles)) {
          if (aStyles[prop] !== bVal) {
            styleDeltas.push(
              `- \`${f.shot}\` → \`${elKey}\` **${prop}**: \`${bVal}\` → \`${aStyles[prop]}\``,
            );
          }
        }
      }
    }
    if (styleDeltas.length > 0) {
      report += `\n## Computed Style Deltas\n\n${styleDeltas.slice(0, 60).join("\n")}\n`;
    }
  }
  if (behaviorDiffs.length > 0) {
    report += `\n## Behavior Log Diffs\n\n`;
    for (const bd of behaviorDiffs) {
      report += `- \`${bd}\` differed between before and after.\n`;
    }
  }

  const reportPath = path.join(diffDir, "report.md");
  fs.writeFileSync(reportPath, report);
  console.log(report);
  console.log(`Report written to ${reportPath}`);

  if (!allZero && !options.isAb) {
    process.exit(1);
  }
}

async function runAb(options) {
  const baseRef = options.base;
  if (!baseRef) {
    console.error("Error: --base <sha> is required for ab command.");
    process.exit(1);
  }

  const tmpWorktree = path.join(ROOT_DIR, ".smoke-shots", `purr-ab-${Date.now()}`);
  fs.mkdirSync(path.join(ROOT_DIR, ".smoke-shots"), { recursive: true });
  console.log(`Creating worktree at ${tmpWorktree} for base ${baseRef}...`);
  cp.execSync(`git worktree add "${tmpWorktree}" "${baseRef}"`, { cwd: ROOT_DIR });

  // Symlink node_modules so vite build can run without a reinstall
  try {
    fs.symlinkSync(path.join(ROOT_DIR, "node_modules"), path.join(tmpWorktree, "node_modules"));
    fs.symlinkSync(
      path.join(ROOT_DIR, "web", "node_modules"),
      path.join(tmpWorktree, "web", "node_modules"),
    );
  } catch {}

  // Copy updated harness files so base uses the same test harness
  fs.copyFileSync(
    path.join(ROOT_DIR, ".smoke", "fakeGitHubFetch.ts"),
    path.join(tmpWorktree, ".smoke", "fakeGitHubFetch.ts"),
  );
  fs.copyFileSync(
    path.join(ROOT_DIR, ".smoke", "run.sh"),
    path.join(tmpWorktree, ".smoke", "run.sh"),
  );
  // The server's entry is written against its own checkout's `src/`: the base keeps the one it has.
  const baseServe = path.join(tmpWorktree, "perf", "serve.ts");
  if (!fs.existsSync(baseServe)) {
    fs.mkdirSync(path.dirname(baseServe), { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, "perf", "serve.ts"), baseServe);
  }

  const outBase = options.out ?? ".smoke-shots";
  const beforeDir = path.resolve(process.cwd(), outBase, "before");
  const afterDir = path.resolve(process.cwd(), outBase, "after");

  try {
    console.log("Building web on base worktree...");
    cp.execSync("./node_modules/.bin/vite build --config web/vite.config.ts", {
      cwd: tmpWorktree,
      stdio: "inherit",
    });
    console.log("Capturing base shots...");
    await runCapture({ ...options, out: beforeDir, rootDir: tmpWorktree });

    console.log("Capturing HEAD shots...");
    await runCapture({ ...options, out: afterDir, rootDir: ROOT_DIR });

    console.log("Comparing base vs HEAD...");
    await runCompare(beforeDir, afterDir, { ...options, isAb: true });
  } finally {
    console.log("Cleaning up base worktree...");
    try {
      cp.execSync(`git worktree remove --force "${tmpWorktree}"`, { cwd: ROOT_DIR });
    } catch {}
  }
}

// ----------------------------------------------------------------------- CLI

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || ["-h", "--help", "help"].includes(command)) {
    console.log(`
Usage:
  bun .smoke/shots.mjs capture --out <dir> [--only <glob>] [--matrix core|full]
  bun .smoke/shots.mjs compare <before-dir> <after-dir> [--out <diff-dir>] [--fuzz <pct>]
  bun .smoke/shots.mjs ab --base <sha> [--out <dir>] [--only <glob>] [--matrix core|full]
    `);
    process.exit(0);
  }

  const parsedArgs = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      const key = args[i].slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        parsedArgs[key] = next;
        i++;
      } else {
        parsedArgs[key] = true;
      }
    } else if (!parsedArgs.positional) {
      parsedArgs.positional = [args[i]];
    } else {
      parsedArgs.positional.push(args[i]);
    }
  }

  if (command === "capture") {
    if (!parsedArgs.out) {
      console.error("Error: --out <dir> is required for capture.");
      process.exit(1);
    }
    await runCapture(parsedArgs);
  } else if (command === "compare") {
    const [beforeDir, afterDir] = parsedArgs.positional ?? [];
    if (!beforeDir || !afterDir) {
      console.error(
        "Usage: bun .smoke/shots.mjs compare <before-dir> <after-dir> [--out <diff-dir>]",
      );
      process.exit(1);
    }
    await runCompare(beforeDir, afterDir, parsedArgs);
  } else if (command === "ab") {
    await runAb(parsedArgs);
  } else {
    console.error(`Unknown command: ${command}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
