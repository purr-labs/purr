// .smoke/cdp.mjs — headless Chrome over raw CDP, shared by the smoke driver
// (shots.mjs) and the performance benchmark (perf/perf.mjs). Zero dependencies.
import cp from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

/** Get a free port on localhost. */
export async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

// A cold start on a loaded 2-vCPU CI runner can take more than 10 s. Tests that launch
// Chrome need a longer timeout than this.
const LAUNCH_TIMEOUT_MS = 30_000;

/** Chrome ended, or dropped the connection, while it was being driven. */
export class ChromeGoneError extends Error {
  constructor() {
    super("Chrome went away");
    this.name = "ChromeGoneError";
  }
}

export class ChromeClient {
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
    args.push(...(options.extraArgs ?? []));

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
    while (Date.now() - start < LAUNCH_TIMEOUT_MS) {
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
      throw new Error(
        `Failed to connect to Chrome DevToolsActivePort within ${LAUNCH_TIMEOUT_MS / 1000}s`,
      );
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
    this.gone = false;

    // Without this a command Chrome never answers, having crashed, waits forever.
    this.ws.addEventListener("close", () => {
      this.gone = true;
      for (const { reject } of this.pending.values()) reject(new ChromeGoneError());
      this.pending.clear();
    });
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
      if (this.gone) {
        reject(new ChromeGoneError());
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  async createTarget() {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    return { targetId, sessionId };
  }

  async close() {
    this.ws.close();
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      const exited = new Promise((resolve) => this.proc.once("exit", resolve));
      this.proc.kill("SIGTERM");
      await exited;
    }
    try {
      fs.rmSync(this.profileDir, { recursive: true, force: true });
    } catch {}
  }
}
