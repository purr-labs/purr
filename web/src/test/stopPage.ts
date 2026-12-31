// A headless Chrome on a page with purr's styles and the real parts of a stop's page
// (`components/WalkStop.browserEntry.tsx`), for tests that need a layout. A test file that opens it
// belongs in `NEEDS_FULL_WORKER` (web/vite.config.ts).
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import react from "@vitejs/plugin-react";
import { build, type Rollup } from "vite";

import { ChromeClient } from "../../../.smoke/cdp.mjs";
import { generatePandaCss } from "./pandaCss.ts";

/** The web package; the suite runs from the repository root (`bun run test:web`). */
const WEB = resolvePath("web");

export interface StopPage {
  /** Asks Chrome itself, by the names of its DevTools protocol. */
  send: <T = unknown>(method: string, params: Record<string, unknown>) => Promise<T>;
  /** A fresh document, with nothing on it yet. */
  load: () => Promise<void>;
  /** Calls an export of the entry in the page. */
  call: <T>(name: string, ...args: unknown[]) => Promise<T>;
  resize: (width: number, height: number) => Promise<unknown>;
  close: () => Promise<void>;
}

export const openStopPage = async (): Promise<StopPage> => {
  const built = await build({
    configFile: false,
    root: WEB,
    publicDir: false,
    logLevel: "silent",
    plugins: [
      react(),
      {
        name: "scm-as-text",
        enforce: "pre",
        load: (id) =>
          id.endsWith(".scm") ? `export default ${JSON.stringify(readFileSync(id, "utf8"))}` : null,
      },
    ],
    resolve: {
      alias: {
        "styled-system": join(WEB, "styled-system"),
        "@/ui": join(WEB, "src/ui/index.ts"),
      },
    },
    define: {
      "process.env.NODE_ENV": '"development"',
      __PURR_PERF__: "false",
      __PURR_VERSION__: '"test"',
    },
    build: {
      write: false,
      minify: false,
      lib: {
        entry: join(WEB, "src/components/WalkStop.browserEntry.tsx"),
        formats: ["iife"],
        name: "purrStopTest",
        fileName: () => "entry.js",
      },
      rollupOptions: { output: { codeSplitting: false } },
    },
  });
  const result = Array.isArray(built) ? built[0] : built;
  if (!result || !("output" in result)) throw new Error("Expected a RollupOutput");
  const { code: script } = result.output.find(
    (item): item is Rollup.OutputChunk => item.type === "chunk",
  )!;

  const sheet = (name: string, layer: string): string =>
    `@layer ${layer} { ${readFileSync(join(WEB, "src/styles", name), "utf8")} }`;
  // As web/src/styles/panda.css layers them.
  const css = [
    "@layer reset, base, tokens, recipes, utilities;",
    sheet("reset.css", "reset"),
    sheet("tokens.css", "tokens"),
    sheet("families.css", "tokens"),
    sheet("diff-canvas.css", "base"),
    (await generatePandaCss()).css,
  ].join("\n");
  const html = `<!doctype html><html data-theme="light"><head><meta charset="utf-8"><style>${css}</style></head><body></body></html>`;
  // Served from loopback, a secure context as purr's own page is.
  const server = createServer((_, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("The page has no port");
  const url = `http://127.0.0.1:${String(address.port)}/`;

  const scratchRoot = process.env.PURR_TEST_SCRATCH ?? tmpdir();
  mkdirSync(scratchRoot, { recursive: true });
  const profile = mkdtempSync(join(scratchRoot, "purr-walk-stop-"));
  const chrome = await ChromeClient.launch(profile);
  const { sessionId } = await chrome.createTarget();
  const send: StopPage["send"] = (method, params) => chrome.send(method, params, sessionId);
  await send("Page.enable", {});
  await send("Runtime.enable", {});

  const evaluate = async <T>(expression: string): Promise<T> => {
    const res = await send<{
      result?: { value?: T };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the expression's own value
    return res.result?.value as T;
  };

  return {
    send,
    call: (name, ...args) =>
      evaluate(`purrStopTest.${name}(${args.map((arg) => JSON.stringify(arg)).join(", ")})`),
    load: async () => {
      await send("Page.navigate", { url });
      const start = Date.now();
      while ((await evaluate<string>("location.href + document.readyState")) !== `${url}complete`) {
        if (Date.now() - start > 15_000) throw new Error(`${url} did not load`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await evaluate(`${script}\n;globalThis.purrStopTest = purrStopTest; 0`);
    },
    resize: (width, height) =>
      send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      }),
    close: async () => {
      await chrome.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(profile, { recursive: true, force: true });
    },
  };
};
