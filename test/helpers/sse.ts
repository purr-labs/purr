import http from "node:http";

export interface TestSseClient {
  chunks: string[];
  ended: boolean;
  req: http.ClientRequest;
  res: http.IncomingMessage;
  close: () => void;
  waitFor: (predicate: (chunks: string[]) => boolean, timeoutMs?: number) => Promise<string>;
}

export const connectSse = async (
  baseUrl: string,
  options?: { headers?: http.OutgoingHttpHeaders },
): Promise<TestSseClient> => {
  return new Promise((resolve) => {
    const chunks: string[] = [];
    let ended = false;
    const req = http.get(
      `${baseUrl}/api/events`,
      { headers: { origin: baseUrl, ...options?.headers } },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          ended = true;
        });
        const client: TestSseClient = {
          chunks,
          get ended() {
            return ended;
          },
          req,
          res,
          close: () => {
            req.destroy();
          },
          waitFor: async (predicate, timeoutMs = 3_000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
              if (predicate(chunks)) return chunks.join("");
              await new Promise((r) => setTimeout(r, 15));
            }
            throw new Error(`Timeout waiting for chunks. Got: ${JSON.stringify(chunks)}`);
          },
        };
        resolve(client);
      },
    );
    req.on("error", () => {
      // Socket errors on destroy are expected
    });
  });
};
