// purr's side of the Mermaid render frame (spec §6, rev 6): one hidden, sandboxed, laid-out frame
// per page, made on first use; a port taken only from that frame's first `ready`; replies read
// only in their exact shape and only for a render still waiting. A frame that loads again (it
// navigated), never says ready, or takes too long is dropped, and the next render makes a new one.

import { afterEach, describe, expect, it, vi } from "vitest";
import { MERMAID_FRAME_PATH } from "@purr/mermaid-frame";
import type { FrameRequest } from "./mermaidFrameProtocol.ts";

// `test/setup.ts` stands a mock in for this module everywhere else.
vi.unmock("./mermaidFrame.ts");

import { disposeMermaidFrame, renderInFrame } from "./mermaidFrame.ts";

const THEME = { darkMode: false };
const opened: MessagePort[] = [];

afterEach(() => {
  disposeMermaidFrame();
  for (const port of opened.splice(0)) port.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const frames = (): HTMLIFrameElement[] => [...document.querySelectorAll("iframe")];

/** The frame's side: says ready, takes the port purr transfers, and answers requests on it. */
const frameSide = (iframe: HTMLIFrameElement) => {
  const win = iframe.contentWindow!;
  const transfers: MessagePort[][] = [];
  vi.spyOn(win, "postMessage").mockImplementation(
    (_message: unknown, _origin?: unknown, transfer?: unknown) => {
      const given: unknown[] = Array.isArray(transfer) ? transfer : [];
      transfers.push(given.filter((item): item is MessagePort => item instanceof MessagePort));
    },
  );
  const requests: FrameRequest[] = [];
  let notify = (): void => {};
  const ready = (source: MessageEventSource | null = win): void => {
    window.dispatchEvent(
      new MessageEvent("message", { data: { type: "purr-mermaid-ready" }, source }),
    );
  };
  /** The port purr gave the frame (its first transfer), listening for requests. */
  const port = (): MessagePort => {
    const given = transfers[0]?.[0];
    if (!given) throw new Error("no port was transferred");
    opened.push(given);
    given.addEventListener("message", (event: MessageEvent<FrameRequest>) => {
      requests.push(event.data);
      notify();
    });
    given.start();
    return given;
  };
  const requested = async (count: number): Promise<FrameRequest[]> => {
    while (requests.length < count) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
    return requests;
  };
  return { win, transfers, ready, port, requested };
};

/** Lets queued port messages and promise reactions run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Starts a render and connects the frame it made; answers the frame's side. */
const connected = async (source = "flowchart LR\n A") => {
  const rendering = renderInFrame(source, THEME);
  const [iframe] = frames();
  const side = frameSide(iframe!);
  side.ready();
  const port = side.port();
  const [request] = await side.requested(1);
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
  const reply = (data: unknown): void => port.postMessage(data);
  return { rendering, iframe: iframe!, side, port, request: request!, reply };
};

describe("the render frame", () => {
  it("is made once, on first use: sandboxed, hidden, laid out offscreen", async () => {
    expect(frames()).toHaveLength(0);
    const { iframe, request, reply, rendering } = await connected();
    expect(frames()).toEqual([iframe]);
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("src")).toBe(MERMAID_FRAME_PATH);
    expect(iframe.getAttribute("aria-hidden")).toBe("true");
    expect(iframe.tabIndex).toBe(-1);
    expect(iframe.style.visibility).toBe("hidden");
    expect(iframe.style.position).toBe("fixed");
    expect(iframe.style.display).not.toBe("none");
    reply({ type: "purr-mermaid-result", id: request.id, svg: "<svg/>" });
    await rendering;
    // A second render uses the same frame.
    const again = renderInFrame("flowchart LR\n B", THEME);
    await settle();
    expect(frames()).toEqual([iframe]);
    disposeMermaidFrame();
    await expect(again).rejects.toThrow();
  });

  it("refuses a render asked of a ready frame dropped before the render was sent", async () => {
    const { request, reply, rendering } = await connected();
    reply({ type: "purr-mermaid-result", id: request.id, svg: "<svg/>" });
    await rendering;
    // Dropped in the same turn: before the render's continuation after `ready` runs.
    const again = renderInFrame("flowchart LR\n B", THEME);
    disposeMermaidFrame();
    let outcome = "pending";
    again.then(
      () => (outcome = "resolved"),
      (error: Error) => (outcome = error.message),
    );
    await settle();
    expect(outcome).toBe("Diagram renderer closed");
  });

  it("sends the render over the port once the frame is ready, and answers its SVG", async () => {
    const { request, reply, rendering } = await connected("graph TD\n X");
    expect(request).toEqual({
      type: "purr-mermaid-render",
      id: request.id,
      source: "graph TD\n X",
      themeVariables: THEME,
    });
    reply({ type: "purr-mermaid-result", id: request.id, svg: "<svg id=x/>" });
    await expect(rendering).resolves.toBe("<svg id=x/>");
  });

  it("rejects with the frame's error", async () => {
    const { request, reply, rendering } = await connected();
    reply({ type: "purr-mermaid-result", id: request.id, error: "Parse error on line 1" });
    await expect(rendering).rejects.toThrow("Parse error on line 1");
  });

  it("takes a port only from its own frame's ready, and only once", async () => {
    const rendering = renderInFrame("flowchart LR\n A", THEME);
    const side = frameSide(frames()[0]!);
    side.ready(window);
    side.ready(null);
    await settle();
    expect(side.transfers).toHaveLength(0);
    side.ready();
    side.ready();
    await settle();
    expect(side.transfers).toHaveLength(1);
    const port = side.port();
    const [request] = await side.requested(1);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage({ type: "purr-mermaid-result", id: request!.id, svg: "<svg/>" });
    await expect(rendering).resolves.toBe("<svg/>");
  });

  it("takes no ready once its frame has left the page and has no window", async () => {
    void renderInFrame("flowchart LR\n A", THEME).catch(() => {});
    const iframe = frames()[0]!;
    const side = frameSide(iframe);
    // A browser's detached frame has no window (jsdom keeps a dead one).
    Object.defineProperty(iframe, "contentWindow", { get: () => null });
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent): void => {
      errors.push(event.error);
      event.preventDefault();
    };
    window.addEventListener("error", onError);
    try {
      side.ready(null);
      await settle();
    } finally {
      window.removeEventListener("error", onError);
    }
    expect(errors).toEqual([]);
    expect(side.transfers).toHaveLength(0);
  });

  it("ignores a malformed reply and one for a render not waiting", async () => {
    const { request, reply, rendering } = await connected();
    let done = false;
    void rendering.then(() => (done = true));
    reply({ type: "purr-mermaid-result", id: request.id + 1, svg: "<svg id=other/>" });
    reply({ type: "purr-mermaid-result", id: request.id, svg: "<svg/>", error: "both" });
    reply({ type: "purr-mermaid-result", id: request.id, svg: 1 });
    await settle();
    expect(done).toBe(false);
    reply({ type: "purr-mermaid-result", id: request.id, svg: "<svg id=mine/>" });
    await expect(rendering).resolves.toBe("<svg id=mine/>");
    // A late duplicate for a finished render is ignored too.
    reply({ type: "purr-mermaid-result", id: request.id, svg: "<svg id=late/>" });
    await settle();
  });

  it("shares one frame and one handshake between renders asked at once", async () => {
    const first = renderInFrame("flowchart LR\n A", THEME);
    const second = renderInFrame("flowchart LR\n B", THEME);
    expect(frames()).toHaveLength(1);
    const side = frameSide(frames()[0]!);
    side.ready();
    const port = side.port();
    const requests = await side.requested(2);
    expect(side.transfers).toHaveLength(1);
    for (const request of requests) {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
      port.postMessage({ type: "purr-mermaid-result", id: request.id, svg: request.source });
    }
    await expect(first).resolves.toBe("flowchart LR\n A");
    await expect(second).resolves.toBe("flowchart LR\n B");
  });

  it("gives up on a frame that isn't ready within 15 s, and the next render makes a new one", async () => {
    vi.useFakeTimers();
    const rendering = renderInFrame("flowchart LR\n A", THEME);
    const outcome = rendering.then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    const [stale] = frames();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toBe("Diagram renderer unavailable");
    expect(frames()).toHaveLength(0);
    void renderInFrame("flowchart LR\n B", THEME).catch(() => {});
    expect(frames()).toHaveLength(1);
    expect(frames()[0]).not.toBe(stale);
  });

  it("drops a frame whose render takes over 15 s", async () => {
    // Only the timers: the port's messages stay real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { rendering, iframe } = await connected();
    const outcome = rendering.then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toBe("Diagram took too long to render");
    expect(iframe.isConnected).toBe(false);
  });

  it("drops a frame that loads again (it navigated), rejecting what was waiting", async () => {
    const { rendering, iframe, request, reply } = await connected();
    // The frame's first load is its own document; a second one is a navigation.
    iframe.dispatchEvent(new Event("load"));
    iframe.dispatchEvent(new Event("load"));
    await expect(rendering).rejects.toThrow();
    expect(iframe.isConnected).toBe(false);
    // Its port is closed: a reply now reaches nothing, and the next render makes a new frame.
    reply({ type: "purr-mermaid-result", id: request.id, svg: "<svg/>" });
    void renderInFrame("flowchart LR\n B", THEME).catch(() => {});
    expect(frames()).toHaveLength(1);
    expect(frames()[0]).not.toBe(iframe);
  });
});
