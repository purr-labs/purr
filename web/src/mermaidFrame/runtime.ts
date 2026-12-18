/**
 * The Mermaid render frame's runtime (external images spec §6, rev 6), run inside the sandboxed
 * frame `@purr/mermaid-frame` describes. It starts only when framed: it announces itself to its
 * parent, takes the one port the parent answers with, and renders the requests that come over it,
 * one at a time, with the strict config it owns. No import here has side effects: `boot.ts` is the
 * entry that installs the decode fallback and starts this with the real Mermaid.
 */

import {
  isFrameHello,
  MAX_FRAME_ERROR_CHARS,
  parseFrameRequest,
  type FrameReply,
  type FrameRequest,
  type FrameThemeVariables,
} from "../lib/mermaidFrameProtocol.ts";

/** The part of Mermaid's API the frame uses. */
export interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, text: string, container?: Element): Promise<{ svg: string }>;
}

/** Starts the runtime in `win` (the frame's window) with `mermaid`. */
export const startMermaidFrame = (win: Window, mermaid: MermaidApi): void => {
  // Opened directly (not framed): nothing to answer to.
  if (win.parent === win) return;
  let port: MessagePort | null = null;
  let configured: string | null = null;
  let queue: Promise<void> = Promise.resolve();

  /** Every failure (configuring, preparing or rendering) becomes this request's error reply. */
  const render = async ({ id, source, themeVariables }: FrameRequest): Promise<FrameReply> => {
    const domId = `purr-mermaid-${id}`;
    const doc = win.document;
    let scratch: HTMLDivElement | null = null;
    try {
      const config = JSON.stringify(themeVariables);
      if (configured !== config) {
        // Recorded only once it took, so a failed configuration is tried again next time.
        configured = null;
        mermaid.initialize(strictConfig(themeVariables));
        configured = config;
      }
      scratch = doc.createElement("div");
      doc.body.append(scratch);
      const { svg } = await mermaid.render(domId, source, scratch);
      return { type: "purr-mermaid-result", id, svg };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { type: "purr-mermaid-result", id, error: message.slice(0, MAX_FRAME_ERROR_CHARS) };
    } finally {
      scratch?.remove();
      // Mermaid can leave an element behind on a parse failure.
      doc.getElementById(domId)?.remove();
      doc.getElementById(`d${domId}`)?.remove();
    }
  };

  win.addEventListener("message", (event) => {
    if (port !== null || event.source !== win.parent) return;
    if (!isFrameHello(event.data, "purr-mermaid-port") || event.ports.length !== 1) return;
    const taken = event.ports[0]!;
    port = taken;
    taken.addEventListener("message", (message: MessageEvent<unknown>) => {
      const request = parseFrameRequest(message.data);
      if (request === null) return;
      queue = queue
        .then(async () => {
          const reply = await render(request);
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
          taken.postMessage(reply);
        })
        // Nothing may stop the queue: the parent times out this request, and the next one runs.
        .catch(() => {});
    });
    taken.start();
  });
  win.parent.postMessage({ type: "purr-mermaid-ready" }, "*");
};

/** The config the frame renders with: only the theme variables come from the parent. */
const strictConfig = (themeVariables: FrameThemeVariables): Record<string, unknown> => ({
  startOnLoad: false,
  securityLevel: "strict",
  suppressErrorRendering: true,
  theme: "base",
  themeVariables,
});

/** A 1×1 transparent GIF: the placeholder for an image the frame blocked. */
const BLANK_IMAGE =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
/** How long the placeholder may take to load. */
const BLANK_WAIT_MS = 1000;

/**
 * Mermaid awaits `decode()` on an image shape's image and sizes the node from its natural size.
 * The frame blocks every outside image, so that decode rejects and the diagram would fail. Here a
 * rejected decode swaps in a blank 1×1 image and resolves once it has loaded with a size; if it
 * can't (it errors, or has no size after a second), it rejects, and the diagram fails as a broken
 * one does. It never calls `decode` again: in Chrome that never settled.
 */
export const installDecodeFallback = (win: Window & typeof globalThis): void => {
  const proto = win.HTMLImageElement.prototype;
  // oxlint-disable-next-line typescript/unbound-method -- called on each image with `call` below
  const decode = proto.decode;
  proto.decode = function decodeOrBlank(this: HTMLImageElement): Promise<void> {
    return decode.call(this).catch(
      () =>
        new Promise<void>((resolve, reject) => {
          const settle = (): void => {
            win.clearTimeout(timer);
            this.removeEventListener("load", settle);
            this.removeEventListener("error", settle);
            if (this.naturalWidth > 0 && this.naturalHeight > 0) resolve();
            else reject(new Error("an image the diagram uses is unavailable"));
          };
          const timer = win.setTimeout(settle, BLANK_WAIT_MS);
          this.addEventListener("load", settle);
          this.addEventListener("error", settle);
          this.src = BLANK_IMAGE;
        }),
    );
  };
};
