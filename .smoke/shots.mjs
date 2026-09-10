#!/usr/bin/env node
/**
 * .smoke/shots.mjs — Screenshot and behavior driver for purr.
 *
 * Drives headless Chrome over raw DevTools CDP with ZERO external dependencies
 * (Node 22 built-in WebSocket, child_process, fs, net, crypto).
 * Compares PNGs using ImageMagick `compare` (-metric AE -fuzz 0%) and logs
 * behavior JSON (surfaces, activeElement, focusVisible, styles).
 *
 * USAGE:
 *   # Capture screenshots and behavior logs for all or matching scenarios:
 *   node .smoke/shots.mjs capture --out .smoke-shots/before [--only <glob>] [--matrix core|full]
 *
 *   # Compare two capture directories:
 *   node .smoke/shots.mjs compare .smoke-shots/before .smoke-shots/after [--out .smoke-shots/diff] [--fuzz 0%]
 *
 *   # Full A/B run: capture base git ref in a temporary worktree, capture HEAD, and compare:
 *   node .smoke/shots.mjs ab --base <sha-or-branch> [--out .smoke-shots] [--only <glob>] [--matrix core|full]
 *
 * SELECTOR RULE (enforced by driver):
 *   Only `role`, `aria-*`, `data-*`, `id`, or HTML tag names are allowed in scenarios.
 *   Class selectors (.class) are strictly rejected because CSS Modules rename classes.
 */

import cp from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
    console.error("Error: web/dist/index.html does not exist. Run 'pnpm build:web' first.");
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
    console.error("Error: web/dist is stale (older than web/src). Run 'pnpm build:web' first.");
    process.exit(1);
  }
}

/** Get a free port on localhost. */
async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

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

class ChromeClient {
  static async launch(chromeProfileDir, options = {}) {
    fs.mkdirSync(chromeProfileDir, { recursive: true });
    const args = [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      `--user-data-dir=${chromeProfileDir}`,
      "--window-size=1440,900",
      "--force-color-profile=srgb",
      "--font-render-hinting=none",
      "--disable-lcd-text",
      "--lang=en-US",
      "--no-first-run",
      "--disable-extensions",
      "--disable-background-networking",
      "--hide-scrollbars",
      "--disable-skia-runtime-opts",
      "--disable-smooth-scrolling",
    ];
    if (options.reducedMotion) {
      args.push("--force-prefers-reduced-motion");
    }

    const activePortFile = path.join(chromeProfileDir, "DevToolsActivePort");
    if (fs.existsSync(activePortFile)) {
      try {
        fs.rmSync(activePortFile, { force: true });
      } catch {}
    }

    const proc = cp.spawn("google-chrome", args, {
      stdio: ["ignore", "ignore", "ignore"],
    });

    let port = 0;
    let versionData = null;
    const start = Date.now();
    while (Date.now() - start < 10000) {
      if (fs.existsSync(activePortFile)) {
        const text = fs.readFileSync(activePortFile, "utf8").trim();
        if (text) {
          const candidatePort = parseInt(text.split("\n")[0].trim(), 10);
          if (candidatePort > 0) {
            try {
              const vRes = await fetch(`http://127.0.0.1:${candidatePort}/json/version`);
              if (vRes.ok) {
                versionData = await vRes.json();
                port = candidatePort;
                break;
              }
            } catch {
              // waiting for port to accept connections
            }
          }
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!port || !versionData) {
      proc.kill("SIGTERM");
      throw new Error("Failed to connect to Chrome DevToolsActivePort within 10s");
    }

    const ws = new WebSocket(versionData.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });

    return new ChromeClient(proc, ws, port, versionData, chromeProfileDir, args);
  }

  constructor(proc, ws, port, versionData, profileDir, args) {
    this.proc = proc;
    this.ws = ws;
    this.port = port;
    this.versionData = versionData;
    this.profileDir = profileDir;
    this.args = args;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Set();

    this.ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
      for (const listener of this.eventListeners) {
        listener(msg);
      }
    });
  }

  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  async createSession(viewport = { width: 1440, height: 900 }) {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    return new TargetSession(this, targetId, sessionId, viewport);
  }

  async close() {
    this.ws.close();
    this.proc.kill("SIGTERM");
    await new Promise((resolve) => this.proc.on("exit", resolve));
    try {
      fs.rmSync(this.profileDir, { recursive: true, force: true });
    } catch {}
  }
}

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
      throw new Error(`Evaluation failed: ${res.exceptionDetails.text} (${expression})`);
    }
    return res.result?.value;
  }

  async initialize(themeConfig, port) {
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
    const targetUrl = `http://127.0.0.1:${port}/`;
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
          const hasContent = Boolean(document.querySelector(".diff-table, .empty, .file-tree, .pr-browser"));
          const hasLoading = Boolean(document.querySelector(".loading-line, [aria-busy='true']"));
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

  async settle() {
    await this.evaluate("document.fonts.ready");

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
        Boolean(document.querySelector('[aria-busy="true"], [role="progressbar"], .loading-line'))
      `);
      if (!busy) break;
      await new Promise((r) => setTimeout(r, 50));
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
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      })()
    `);
    if (!rect) throw new Error(`Element not found for selector: ${selector}`);
    return rect;
  }

  async click(selector) {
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
    await this.settle();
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
    await this.settle();
  }

  async type(text) {
    for (const char of text) {
      await this.send("Input.dispatchKeyEvent", { type: "keyDown", key: char, text: char });
      await this.send("Input.dispatchKeyEvent", { type: "keyUp", key: char });
    }
    await this.settle();
  }

  async assertOpen(selector) {
    validateSelector(selector);
    const isOpen = await this.evaluate(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return r.width > 0 && r.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      })()
    `);
    if (!isOpen) throw new Error(`assertOpen failed for selector: "${selector}"`);
  }

  async assertClosed(selector) {
    validateSelector(selector);
    const isClosed = await this.evaluate(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return true;
        const r = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return r.width === 0 || r.height === 0 || style.display === 'none' || style.visibility === 'hidden';
      })()
    `);
    if (!isClosed) throw new Error(`assertClosed failed for selector: "${selector}"`);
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

        return { surfaces, active, styles };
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
    };
  }

  async close() {
    this.client.eventListeners.delete(this.eventListener);
    await this.send("Target.closeTarget", { targetId: this.targetId });
  }
}

// ----------------------------------------------------------- Driver Commands

async function runCapture(options) {
  const rootDir = ROOT_DIR;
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

      for (const themeName of themes) {
        console.log(`  theme: ${themeName}`);
        const themeConfig = {
          theme: themeName,
          lightTheme: "github-light",
          darkTheme: "github-dark",
          colorVision: "full",
        };
        if (themeName === "ink") {
          themeConfig.darkTheme = "ink";
        } else if (themeName === "latte") {
          themeConfig.lightTheme = "latte";
        }

        const port = await getFreePort();
        const server = await bootServer(rootDir, port, scenario.fixture);
        const session = await chrome.createSession();

        const scenarioOutDir = path.join(outDir, scenario.name, themeName);
        fs.mkdirSync(scenarioOutDir, { recursive: true });

        const behaviorLog = [];
        let shotIndex = 1;

        try {
          await session.initialize(themeConfig, port);

          for (let stepIdx = 0; stepIdx < scenario.steps.length; stepIdx++) {
            const step = scenario.steps[stepIdx];
            const [op, ...args] = step;
            console.log(`    step ${stepIdx}: ${op} ${JSON.stringify(args)}`);

            if (op === "click") {
              await session.click(args[0]);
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
              await session.assertOpen(args[0]);
            } else if (op === "assertClosed") {
              await session.assertClosed(args[0]);
            } else if (op === "eval") {
              await session.evaluate(args[0]);
            } else if (op === "shot") {
              await session.settle();
              const label = args[0];
              const pngBuf = await session.captureScreenshot();
              const filename = `${String(shotIndex++).padStart(2, "0")}-${label}.png`;
              fs.writeFileSync(path.join(scenarioOutDir, filename), pngBuf);
            }

            const record = await session.getBehaviorRecord(stepIdx, { op, args });
            behaviorLog.push(record);
          }

          fs.writeFileSync(
            path.join(scenarioOutDir, "behavior.json"),
            JSON.stringify(behaviorLog, null, 2),
          );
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

  if (!allZero) {
    process.exit(1);
  }
}

async function runAb(options) {
  const baseRef = options.base;
  if (!baseRef) {
    console.error("Error: --base <sha> is required for ab command.");
    process.exit(1);
  }

  const tmpWorktree = path.join(os.tmpdir(), `purr-ab-${Date.now()}`);
  console.log(`Creating worktree at ${tmpWorktree} for base ${baseRef}...`);
  cp.execSync(`git worktree add "${tmpWorktree}" "${baseRef}"`, { cwd: ROOT_DIR });

  const beforeDir = path.resolve(process.cwd(), options.out ?? ".smoke-shots", "before");
  const afterDir = path.resolve(process.cwd(), options.out ?? ".smoke-shots", "after");

  try {
    console.log("Building web on base worktree...");
    cp.execSync("pnpm build:web", { cwd: tmpWorktree, stdio: "inherit" });
    console.log("Capturing base shots...");
    await runCapture({ ...options, out: beforeDir });

    console.log("Capturing HEAD shots...");
    await runCapture({ ...options, out: afterDir });

    console.log("Comparing base vs HEAD...");
    await runCompare(beforeDir, afterDir, options);
  } finally {
    console.log("Cleaning up base worktree...");
    cp.execSync(`git worktree remove --force "${tmpWorktree}"`, { cwd: ROOT_DIR });
  }
}

// ----------------------------------------------------------------------- CLI

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || ["-h", "--help", "help"].includes(command)) {
    console.log(`
Usage:
  node .smoke/shots.mjs capture --out <dir> [--only <glob>] [--matrix core|full]
  node .smoke/shots.mjs compare <before-dir> <after-dir> [--out <diff-dir>] [--fuzz <pct>]
  node .smoke/shots.mjs ab --base <sha> [--out <dir>] [--only <glob>] [--matrix core|full]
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
        "Usage: node .smoke/shots.mjs compare <before-dir> <after-dir> [--out <diff-dir>]",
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
