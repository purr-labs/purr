import http from "node:http";

export interface SseClient {
  events: { name: string; data: unknown }[];
  /** Settles once the server ended the stream, with every event it sent in `events`. */
  ended: Promise<void>;
  close: () => void;
}

/** `window`: the id the stream holds that window's leases under, as the web client names itself. */
export const openEvents = async (
  baseUrl: string,
  { window }: { window?: string } = {},
): Promise<SseClient> => {
  const events: { name: string; data: unknown }[] = [];
  let buffer = "";
  const { promise: connected, resolve: markConnected } = Promise.withResolvers<void>();
  const { promise: ended, resolve: markEnded } = Promise.withResolvers<void>();

  const query = window === undefined ? "" : `?window=${encodeURIComponent(window)}`;
  const req = http.get(`${baseUrl}/api/events${query}`, (res) => {
    res.setEncoding("utf8");
    res.on("end", markEnded);
    res.on("data", (chunk: string) => {
      buffer += chunk;
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const lines = block.split("\n");
        let eventName = "message";
        let dataStr = "";
        for (const line of lines) {
          if (line.startsWith("event: ")) {
            eventName = line.slice(7).trim();
          } else if (line.startsWith("data: ")) {
            dataStr = line.slice(6).trim();
          }
        }
        if (eventName === "hello") {
          markConnected();
        }
        if (dataStr) {
          try {
            events.push({ name: eventName, data: JSON.parse(dataStr) });
          } catch {
            events.push({ name: eventName, data: dataStr });
          }
        }
      }
    });
  });

  await connected;
  return {
    events,
    ended,
    close: () => req.destroy(),
  };
};

export const waitForEvent = async (
  events: { name: string; data: unknown }[],
  name: string,
  timeoutMs = 10_000,
  consume = true,
): Promise<{ name: string; data: unknown }> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const idx = events.findIndex((e) => e.name === name);
    if (idx >= 0) {
      if (consume) {
        const [found] = events.splice(idx, 1);
        return found!;
      }
      return events[idx]!;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for event ${name}`);
};
