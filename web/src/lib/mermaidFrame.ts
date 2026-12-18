/**
 * purr's side of the Mermaid render frame (external images spec §6, rev 6). Every diagram renders
 * in one hidden frame per page, sandboxed (`allow-scripts`: an opaque origin) under a policy that
 * allows no network (`@purr/mermaid-frame`), so no diagram can make the browser contact anyone
 * while it renders. Its SVG comes back untrusted: `mermaid.ts` sanitizes it as before.
 *
 * The frame is made on first use and laid out offscreen (never `display: none`: Mermaid measures
 * text, and a sequence diagram fails with no layout). Its first `ready` gets a `MessageChannel`
 * port, and everything after goes over that port. A frame that loads a second time (it navigated),
 * never says ready, or takes too long over a render is dropped with everything waiting on it; the
 * next render makes a new one. The timers cover work the frame leaves unanswered; nothing in the
 * parent can rescue a frame that blocks the browser's thread.
 */

import { MERMAID_FRAME_PATH } from "@purr/mermaid-frame";
import {
  isFrameHello,
  parseFrameReply,
  type FrameRequest,
  type FrameThemeVariables,
} from "./mermaidFrameProtocol.ts";

/** How long a new frame may take to say ready. */
const READY_TIMEOUT_MS = 15_000;
/** How long one render may take. */
const RENDER_TIMEOUT_MS = 15_000;

const FRAME_STYLE =
  "position: fixed; left: -100000px; top: 0; width: 1024px; height: 768px; " +
  "visibility: hidden; pointer-events: none; border: 0";

interface Waiting {
  readonly resolve: (svg: string) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface Frame {
  /** The port, once the frame has said ready. */
  readonly ready: Promise<MessagePort>;
  readonly waiting: Map<number, Waiting>;
  /** Drops the frame, rejecting everything waiting on it with `error`. */
  readonly drop: (error: Error) => void;
  /** Why the frame was dropped; null while it stands. */
  readonly dropped: () => Error | null;
}

/** The page's frame, while it stands. */
let current: Frame | null = null;
/** Render ids, unique for the page (they name each diagram's root element). */
let lastId = 0;

const makeFrame = (): Frame => {
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.setAttribute("aria-hidden", "true");
  iframe.setAttribute("title", "Diagram renderer");
  iframe.tabIndex = -1;
  iframe.style.cssText = FRAME_STYLE;
  iframe.src = MERMAID_FRAME_PATH;

  const waiting = new Map<number, Waiting>();
  let port: MessagePort | null = null;
  let loads = 0;
  let dropped: Error | null = null;
  let markReady = (_port: MessagePort): void => {};
  let failReady = (_error: Error): void => {};
  const ready = new Promise<MessagePort>((resolve, reject) => {
    markReady = resolve;
    failReady = reject;
  });
  // A render that never starts must not surface as an unhandled rejection.
  ready.catch(() => {});

  const onReply = (event: MessageEvent<unknown>): void => {
    const reply = parseFrameReply(event.data);
    if (reply === null) return;
    const entry = waiting.get(reply.id);
    if (entry === undefined) return;
    waiting.delete(reply.id);
    clearTimeout(entry.timer);
    if ("svg" in reply) entry.resolve(reply.svg);
    else entry.reject(new Error(reply.error));
  };

  const onMessage = (event: MessageEvent<unknown>): void => {
    const target = iframe.contentWindow;
    if (port !== null || target === null || event.source !== target) return;
    if (!isFrameHello(event.data, "purr-mermaid-ready")) return;
    const channel = new MessageChannel();
    port = channel.port1;
    port.addEventListener("message", onReply);
    port.start();
    // An opaque origin has no name to target: the frame is this element's own.
    target.postMessage({ type: "purr-mermaid-port" }, "*", [channel.port2]);
    clearTimeout(readyTimer);
    markReady(port);
  };

  const onLoad = (): void => {
    loads += 1;
    if (loads > 1) frame.drop(new Error("Diagram renderer reloaded"));
  };

  const frame: Frame = {
    ready,
    waiting,
    drop: (error) => {
      if (dropped) return;
      dropped = error;
      if (current === frame) current = null;
      clearTimeout(readyTimer);
      window.removeEventListener("message", onMessage);
      iframe.removeEventListener("load", onLoad);
      port?.close();
      iframe.remove();
      failReady(error);
      for (const entry of waiting.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      waiting.clear();
    },
    dropped: () => dropped,
  };
  const readyTimer = setTimeout(
    () => frame.drop(new Error("Diagram renderer unavailable")),
    READY_TIMEOUT_MS,
  );
  window.addEventListener("message", onMessage);
  iframe.addEventListener("load", onLoad);
  document.body.append(iframe);
  return frame;
};

/**
 * Renders `source` in the frame with `themeVariables`: Mermaid's SVG, unsanitized. Rejects with
 * the frame's error, or when the frame is unavailable, reloads, or takes too long.
 */
export const renderInFrame = async (
  source: string,
  themeVariables: FrameThemeVariables,
): Promise<string> => {
  const frame = current ?? (current = makeFrame());
  const port = await frame.ready;
  // Dropped between `ready` and now (the await yields), it would never answer or time out.
  const dropped = frame.dropped();
  if (dropped) throw dropped;
  const id = ++lastId;
  return await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => frame.drop(new Error("Diagram took too long to render")),
      RENDER_TIMEOUT_MS,
    );
    frame.waiting.set(id, { resolve, reject, timer });
    const request: FrameRequest = { type: "purr-mermaid-render", id, source, themeVariables };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request);
  });
};

/** Drops the page's frame, if any, rejecting what waits on it (a new one is made on next use). */
export const disposeMermaidFrame = (): void => {
  current?.drop(new Error("Diagram renderer closed"));
};
