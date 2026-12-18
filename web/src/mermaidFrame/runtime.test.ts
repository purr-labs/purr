// The Mermaid render frame's runtime (spec §6, rev 6): it starts only when framed, takes one port
// from its parent, renders one request at a time with the strict config it owns, and cleans up
// after every render. Its decode fallback lets a diagram whose outside image the frame blocked
// render with a blank placeholder, or fail cleanly when even that has no size.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrameReply, FrameRequest } from "../lib/mermaidFrameProtocol.ts";
import { installDecodeFallback, startMermaidFrame, type MermaidApi } from "./runtime.ts";

const opened: MessagePort[] = [];
const frames: HTMLIFrameElement[] = [];

afterEach(() => {
  for (const port of opened.splice(0)) port.close();
  for (const frame of frames.splice(0)) frame.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A framed window: its parent is the test's window. */
const frameWindow = (): Window & typeof globalThis => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  frames.push(frame);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an attached iframe's window is a full global
  return frame.contentWindow as Window & typeof globalThis;
};

/** A fake Mermaid recording its calls; `render` answers through `answer`. */
const fakeMermaid = (answer: (id: string, text: string) => Promise<{ svg: string }>) => {
  const initialized: unknown[] = [];
  const rendered: string[] = [];
  const api: MermaidApi = {
    initialize: (config) => void initialized.push(config),
    render: async (id, text, container) => {
      rendered.push(text);
      expect(container?.isConnected).toBe(true);
      return await answer(id, text);
    },
  };
  return { api, initialized, rendered };
};

const THEME = { darkMode: false, fontSize: "13px" };
const request = (id: number, source = `flowchart LR\n A${id}`, themeVariables = THEME) =>
  ({ type: "purr-mermaid-render", id, source, themeVariables }) satisfies FrameRequest;

/** Starts the runtime in a framed window and hands it a port: the parent's end comes back. */
const connect = (win: Window, api: MermaidApi) => {
  const posted = vi.spyOn(window, "postMessage");
  startMermaidFrame(win, api);
  expect(posted).toHaveBeenCalledWith({ type: "purr-mermaid-ready" }, "*");
  const { port1, port2 } = new MessageChannel();
  opened.push(port1, port2);
  win.dispatchEvent(
    new MessageEvent("message", {
      data: { type: "purr-mermaid-port" },
      source: window,
      ports: [port2],
    }),
  );
  const replies: FrameReply[] = [];
  let notify = (): void => {};
  port1.addEventListener("message", (event: MessageEvent<FrameReply>) => {
    replies.push(event.data);
    notify();
  });
  port1.start();
  /** Waits until `count` replies have arrived. */
  const replied = async (count: number): Promise<FrameReply[]> => {
    while (replies.length < count) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
    return replies;
  };
  return { port: port1, replies, replied };
};

describe("the frame runtime", () => {
  it("doesn't start as a top-level page", () => {
    const posted = vi.spyOn(window, "postMessage");
    const { api } = fakeMermaid(async () => ({ svg: "<svg/>" }));
    startMermaidFrame(window, api);
    expect(posted).not.toHaveBeenCalled();
  });

  it("says ready, takes a port, and renders over it with the strict config it owns", async () => {
    const win = frameWindow();
    const { api, initialized } = fakeMermaid(async (id) => ({ svg: `<svg id="${id}"/>` }));
    const { port, replied } = connect(win, api);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request(7));
    expect(await replied(1)).toEqual([
      { type: "purr-mermaid-result", id: 7, svg: '<svg id="purr-mermaid-7"/>' },
    ]);
    expect(initialized).toEqual([
      {
        startOnLoad: false,
        securityLevel: "strict",
        suppressErrorRendering: true,
        theme: "base",
        themeVariables: THEME,
      },
    ]);
  });

  it("ignores a second port, and messages on the window itself", async () => {
    const win = frameWindow();
    const { api, rendered } = fakeMermaid(async () => ({ svg: "<svg/>" }));
    const { port, replied } = connect(win, api);
    const { port1: otherParent, port2: other } = new MessageChannel();
    opened.push(otherParent, other);
    win.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "purr-mermaid-port" },
        source: window,
        ports: [other],
      }),
    );
    let stolen = 0;
    otherParent.addEventListener("message", () => void (stolen += 1));
    otherParent.start();
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    otherParent.postMessage(request(1, "from the second port"));
    win.dispatchEvent(
      new MessageEvent("message", { data: request(2, "on the window"), source: window }),
    );
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request(3, "from the first port"));
    await replied(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rendered).toEqual(["from the first port"]);
    expect(stolen).toBe(0);
  });

  it("ignores a port from anyone but its parent, and an invalid request", async () => {
    const win = frameWindow();
    const { api, rendered } = fakeMermaid(async () => ({ svg: "<svg/>" }));
    startMermaidFrame(win, api);
    const { port1, port2 } = new MessageChannel();
    opened.push(port1, port2);
    win.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "purr-mermaid-port" },
        source: win,
        ports: [port2],
      }),
    );
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port1.postMessage(request(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rendered).toEqual([]);

    const linked = connect(frameWindow(), api);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    linked.port.postMessage({ ...request(2), extra: true });
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    linked.port.postMessage(request(3));
    expect(await linked.replied(1)).toEqual([
      { type: "purr-mermaid-result", id: 3, svg: "<svg/>" },
    ]);
  });

  it("replies with the render's error, cut to 500 characters before posting", async () => {
    const win = frameWindow();
    const { api } = fakeMermaid(async () => {
      throw new Error(`Parse error ${"x".repeat(900)}`);
    });
    const { port, replied } = connect(win, api);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request(1));
    const [reply] = await replied(1);
    expect(reply).toMatchObject({ type: "purr-mermaid-result", id: 1 });
    expect(reply && "error" in reply ? reply.error : null).toBe(
      `Parse error ${"x".repeat(900)}`.slice(0, 500),
    );
  });

  it("replies with an initialization failure, and renders the next request", async () => {
    const win = frameWindow();
    const { api, rendered } = fakeMermaid(async (id) => ({ svg: `<svg id="${id}"/>` }));
    let fail = true;
    api.initialize = () => {
      if (fail) {
        fail = false;
        throw new Error("Bad theme");
      }
    };
    const { port, replied } = connect(win, api);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request(1));
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request(2));
    const replies = await replied(2);
    expect(replies).toEqual([
      { type: "purr-mermaid-result", id: 1, error: "Bad theme" },
      { type: "purr-mermaid-result", id: 2, svg: '<svg id="purr-mermaid-2"/>' },
    ]);
    expect(rendered).toEqual(["flowchart LR\n A2"]);
  });

  it("renders one request at a time, in order", async () => {
    const win = frameWindow();
    const started: number[] = [];
    let releaseFirst = (): void => {};
    const { api } = fakeMermaid(async (id) => {
      started.push(Number(id.slice("purr-mermaid-".length)));
      if (id === "purr-mermaid-1") {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return { svg: id };
    });
    const { port, replied } = connect(win, api);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request(1));
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual([1]);
    releaseFirst();
    const replies = await replied(2);
    expect(replies.map((r) => r.id)).toEqual([1, 2]);
    expect(started).toEqual([1, 2]);
  });

  it("initializes once per distinct set of theme variables", async () => {
    const win = frameWindow();
    const { api, initialized } = fakeMermaid(async () => ({ svg: "<svg/>" }));
    const { port, replied } = connect(win, api);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request(1));
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request(2));
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request(3, "x", { darkMode: true, fontSize: "13px" }));
    await replied(3);
    expect(initialized).toHaveLength(2);
  });

  it("cleans up after a failed render, and the next one works", async () => {
    const win = frameWindow();
    const { api } = fakeMermaid(async (id, text) => {
      // What Mermaid can leave behind on a parse failure.
      for (const orphan of [id, `d${id}`]) {
        const el = win.document.createElement("div");
        el.id = orphan;
        win.document.body.append(el);
      }
      if (text === "bad") throw new Error("Parse error");
      return { svg: "<svg/>" };
    });
    const { port, replied } = connect(win, api);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request(1, "bad"));
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort's postMessage takes no target origin
    port.postMessage(request(2, "good"));
    const replies = await replied(2);
    expect(replies[1]).toEqual({ type: "purr-mermaid-result", id: 2, svg: "<svg/>" });
    expect(win.document.body.children).toHaveLength(0);
  });
});

const BLANK_PREFIX = "data:image/gif;base64,";

/** An image in a framed window whose original `decode` rejects (the frame blocked its source). */
const blockedImage = () => {
  const win = frameWindow();
  const proto = win.HTMLImageElement.prototype as HTMLImageElement & {
    decode: () => Promise<void>;
  };
  proto.decode = () => Promise.reject(new DOMException("The source image cannot be decoded."));
  installDecodeFallback(win);
  const img = win.document.createElement("img");
  img.src = "https://tracker.example/a.png";
  const size = (width: number, height: number): void => {
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: width });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: height });
  };
  return { img, size };
};

describe("the decode fallback", () => {
  it("swaps in a blank image and resolves once it has loaded with a size", async () => {
    const { img, size } = blockedImage();
    const decoded = img.decode();
    await Promise.resolve();
    await Promise.resolve();
    expect(img.getAttribute("src")?.startsWith(BLANK_PREFIX)).toBe(true);
    size(1, 1);
    img.dispatchEvent(new Event("load"));
    await expect(decoded).resolves.toBeUndefined();
  });

  it("rejects when the blank image fails too", async () => {
    const { img } = blockedImage();
    const decoded = img.decode();
    await Promise.resolve();
    await Promise.resolve();
    img.dispatchEvent(new Event("error"));
    await expect(decoded).rejects.toThrow();
  });

  it("rejects when nothing loads within a second and the image has no size", async () => {
    vi.useFakeTimers();
    const { img } = blockedImage();
    const decoded = img.decode();
    const outcome = decoded.then(
      () => "resolved",
      () => "rejected",
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toBe("rejected");
  });

  it("leaves an image that decodes alone", async () => {
    const win = frameWindow();
    const proto = win.HTMLImageElement.prototype as HTMLImageElement & {
      decode: () => Promise<void>;
    };
    proto.decode = () => Promise.resolve();
    installDecodeFallback(win);
    const img = win.document.createElement("img");
    img.src = "data:image/png;base64,AAAA";
    await expect(img.decode()).resolves.toBeUndefined();
    expect(img.getAttribute("src")).toBe("data:image/png;base64,AAAA");
  });
});
