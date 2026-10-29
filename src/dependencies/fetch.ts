import pkg from "../../package.json" with { type: "json" };
import { createCache, type Cache, type DisposerScope } from "../cache.ts";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type Fetched<T> = { kind: "ok"; value: T } | { kind: "not-found" } | { kind: "unavailable" };

export type FetchedHttp<T> =
  | { kind: "response"; status: number; headers: Headers; value: T | null }
  | { kind: "unavailable" };

export interface Outbound {
  /** GET (or POST with `body`) JSON with timeout, concurrency cap, negative cache. */
  json<T>(
    url: string,
    options?: { body?: unknown; fresh?: boolean; headers?: Record<string, string> },
  ): Promise<Fetched<T>>;

  /** Raw response with status and headers under the same timeout, queue and negative cache. */
  request<T>(
    url: string,
    options?: {
      method?: string;
      headers?: Record<string, string>;
      body?: unknown;
      fresh?: boolean;
    },
  ): Promise<FetchedHttp<T>>;
}

class ConcurrencyQueue {
  private max: number;
  private inFlight = 0;
  private queue: (() => void)[] = [];

  constructor(max: number) {
    this.max = max;
  }

  async acquire(): Promise<void> {
    if (this.inFlight < this.max) {
      this.inFlight++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.inFlight--;
    }
  }

  async run<R>(fn: () => Promise<R>): Promise<R> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

export const createOutbound = (deps: {
  fetch: FetchLike;
  now: () => number;
  timeoutMs?: number;
  maxInFlight?: number;
  scope: DisposerScope;
}): Outbound => {
  const timeoutMs = deps.timeoutMs ?? 8000;
  const maxInFlight = deps.maxInFlight ?? 6;
  const now = deps.now;
  const fetchFn = deps.fetch;

  const queue = new ConcurrencyQueue(maxInFlight);
  const negativeCache: Cache<string, null> = createCache<string, null>(
    {
      name: "dependencies-negative-cache",
      invalidation: {
        on: "never",
        why: "transient negative cache for outbound HTTP requests",
      },
      okTtlMs: 0,
      failureTtlMs: 60_000,
      maxEntries: 5000,
    },
    { scope: deps.scope, now: deps.now },
    (k) => k,
  );

  return {
    async request<T>(
      url: string,
      options?: {
        method?: string;
        headers?: Record<string, string>;
        body?: unknown;
        fresh?: boolean;
      },
    ): Promise<FetchedHttp<T>> {
      const cacheKey =
        options?.body !== undefined
          ? `${options.method ?? "POST"} ${url}\0${JSON.stringify(options.body)}`
          : `${options?.method ?? "GET"} ${url}`;

      if (!options?.fresh) {
        const cached = negativeCache.peek(cacheKey);
        if (cached !== undefined) {
          return { kind: "unavailable" };
        }
      }

      const headers: Record<string, string> = {
        ...options?.headers,
        "user-agent": `purr/${pkg.version}`,
      };

      let bodyStr: string | undefined;
      let method = options?.method ?? "GET";
      if (options?.body !== undefined) {
        method = options.method ?? "POST";
        if (!headers["content-type"]) {
          headers["content-type"] = "application/json";
        }
        bodyStr = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
      }

      return await queue.run(async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => {
          controller.abort();
        }, timeoutMs);

        try {
          let res: Response;
          try {
            res = await fetchFn(url, {
              method,
              headers,
              body: bodyStr,
              signal: controller.signal,
            });
          } catch {
            negativeCache.put(cacheKey, {
              kind: "failure",
              value: null,
              retryAt: now() + 60_000,
            });
            return { kind: "unavailable" };
          }

          if (res.status === 429) {
            try {
              await res.body?.cancel();
            } catch {
              // ignore
            }
            let retryAfterMs = 60_000;
            const retryHeader = res.headers.get("retry-after");
            if (retryHeader) {
              const trimmed = retryHeader.trim();
              if (/^\d+$/.test(trimmed)) {
                const sec = parseInt(trimmed, 10);
                retryAfterMs = Math.min(Math.max(sec, 1), 600) * 1000;
              } else {
                const parsedDate = Date.parse(trimmed);
                if (!Number.isNaN(parsedDate)) {
                  const diffSec = Math.ceil((parsedDate - now()) / 1000);
                  retryAfterMs = Math.min(Math.max(diffSec, 1), 600) * 1000;
                }
              }
            }
            negativeCache.put(cacheKey, {
              kind: "failure",
              value: null,
              retryAt: now() + retryAfterMs,
            });
            return { kind: "unavailable" };
          }

          let value: T | null = null;
          try {
            // oxlint-disable-next-line no-unsafe-type-assertion -- JSON response payload
            value = (await res.json()) as T;
          } catch {
            // ignore non-json
          }

          return { kind: "response", status: res.status, headers: res.headers, value };
        } finally {
          clearTimeout(timer);
        }
      });
    },

    async json<T>(
      url: string,
      options?: { body?: unknown; fresh?: boolean; headers?: Record<string, string> },
    ): Promise<Fetched<T>> {
      const resp = await this.request<T>(url, options);
      if (resp.kind === "unavailable") return { kind: "unavailable" };

      if (resp.status === 404) {
        return { kind: "not-found" };
      }

      if (resp.status < 200 || resp.status >= 300) {
        const cacheKey =
          options?.body !== undefined
            ? `POST ${url}\0${JSON.stringify(options.body)}`
            : `GET ${url}`;
        negativeCache.put(cacheKey, {
          kind: "failure",
          value: null,
          retryAt: now() + 60_000,
        });
        return { kind: "unavailable" };
      }

      if (resp.value === null) {
        const cacheKey =
          options?.body !== undefined
            ? `POST ${url}\0${JSON.stringify(options.body)}`
            : `GET ${url}`;
        negativeCache.put(cacheKey, {
          kind: "failure",
          value: null,
          retryAt: now() + 60_000,
        });
        return { kind: "unavailable" };
      }

      return { kind: "ok", value: resp.value };
    },
  };
};
