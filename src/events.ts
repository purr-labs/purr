// Server-sent events broker and channel for live notifications.
//
// The stream is general, with typed event names. Moves detection is the first consumer.
// Events notify; they never carry state. A client receiving an event refetches through
// the ordinary endpoint, preserving a single read path and ensuring idempotent delivery.
//
// Broadcasting is honest and cheap: Purr is a local single-user review tool serving a
// handful of browser tabs. All active clients receive broadcast notifications; clients
// filter by the PR reference they currently have open.

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  CheckAnnotationsUpdatedEvent,
  FormattingUpdatedEvent,
  MoveIndexUpdatedEvent,
  PurrEventName,
  ReviewChangedEvent,
  StatusChangedEvent,
  ReviewPublishedEvent,
  ReviewRecordsUpdatedEvent,
  ScopeBaselineChangedEvent,
  LastReviewChangedEvent,
  MergeOperationEvent,
  PrActingEvent,
  SnapshotChangedEvent,
  WhitespaceModeChangedEvent,
} from "@purr/api-types";

import { locatedRef } from "./providers/github/wireKeys.ts";

/** This server process's id, sent as each event stream opens (`hello`). */
export const BOOT_ID = randomUUID();

export type PurrEventPayloadMap = {
  "merge-operation": MergeOperationEvent;
  "move-index-updated": MoveIndexUpdatedEvent;
  "formatting-updated": FormattingUpdatedEvent;
  "check-annotations-updated": CheckAnnotationsUpdatedEvent;
  "review-records-updated": ReviewRecordsUpdatedEvent;
  "scope-baseline-changed": ScopeBaselineChangedEvent;
  "last-review-changed": LastReviewChangedEvent;
  "review-published": ReviewPublishedEvent;
  "whitespace-mode": WhitespaceModeChangedEvent;
  "review-changed": ReviewChangedEvent;
  "status-changed": StatusChangedEvent;
  "snapshot-changed": SnapshotChangedEvent;
  "pr-acting": PrActingEvent;
  /** The auth answer (identities, the "you" set) changed server-side; no payload. */
  "auth-changed": Record<string, never>;
};

export interface EventConnection {
  req: IncomingMessage;
  res: ServerResponse;
  heartbeatTimer: NodeJS.Timeout | null;
  cleanup: () => void;
}

export interface EventBrokerOptions {
  /**
   * The served host, as `HostProfile.host`: every event that names a PR (owner, repo, number)
   * goes out with that PR's `locator` on it too.
   */
  host: string;
  /**
   * Heartbeat interval in milliseconds.
   * Sends SSE comment line `: heartbeat\n\n` to keep connection alive and detect dead peers.
   * Default: 15_000 (15s).
   */
  heartbeatIntervalMs?: number;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;

// oxlint-disable-next-line purr/no-adhoc-state -- registry: active SSE brokers
const activeBrokers = new Set<EventBroker>();

export class EventBroker {
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: active SSE connections
  private connections = new Set<EventConnection>();
  private heartbeatIntervalMs: number;
  private host: string;
  private closed = false;

  constructor(options: EventBrokerOptions) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.host = options.host;
    activeBrokers.add(this);
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  get heartbeatCount(): number {
    let count = 0;
    for (const conn of this.connections) {
      if (conn.heartbeatTimer !== null) count++;
    }
    return count;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Streams events to one client; `onClose` runs once when its stream ends. */
  handleConnection(req: IncomingMessage, res: ServerResponse, onClose?: () => void): void {
    if (this.closed) {
      res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "server is shutting down" }));
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.flushHeaders?.();
    res.write(": connected\n\n");
    // Which server process this is: a client that sees it change on a
    // reconnect knows every resolution behind its cached views was lost.
    res.write(`event: hello\ndata: ${JSON.stringify({ bootId: BOOT_ID })}\n\n`);

    let heartbeatTimer: NodeJS.Timeout | null = null;
    let cleanedUp = false;

    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      onClose?.();
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      this.connections.delete(connection);
      try {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      } catch {
        // Socket errors during client disconnect teardown are ignored
      }
    };

    heartbeatTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(": heartbeat\n\n", (err) => {
          if (err) cleanup();
        });
      } catch {
        cleanup();
      }
    }, this.heartbeatIntervalMs);
    heartbeatTimer.unref();

    const connection: EventConnection = {
      req,
      res,
      get heartbeatTimer() {
        return heartbeatTimer;
      },
      cleanup,
    };

    req.on("close", cleanup);
    res.on("close", cleanup);
    req.on("error", cleanup);
    res.on("error", cleanup);

    this.connections.add(connection);
  }

  broadcast<K extends PurrEventName>(eventName: K, data: PurrEventPayloadMap[K]): void {
    if (this.closed || this.connections.size === 0) return;
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(this.located(data))}\n\n`;
    for (const conn of Array.from(this.connections)) {
      if (conn.res.writableEnded || conn.res.destroyed) {
        conn.cleanup();
        continue;
      }
      try {
        conn.res.write(chunk, (err) => {
          if (err) conn.cleanup();
        });
      } catch {
        conn.cleanup();
      }
    }
  }

  /** `data` with its PR's locator added, when it names a PR (owner, repo and number). */
  private located(data: object): object {
    if (
      !("owner" in data && typeof data.owner === "string") ||
      !("repo" in data && typeof data.repo === "string") ||
      !("number" in data && typeof data.number === "number")
    ) {
      return data;
    }
    return locatedRef(this.host, {
      ...data,
      owner: data.owner,
      repo: data.repo,
      number: data.number,
    });
  }

  publishMoveIndexUpdated(event: MoveIndexUpdatedEvent): void {
    this.broadcast("move-index-updated", event);
  }

  publishFormattingUpdated(event: FormattingUpdatedEvent): void {
    this.broadcast("formatting-updated", event);
  }

  publishCheckAnnotationsUpdated(event: CheckAnnotationsUpdatedEvent): void {
    this.broadcast("check-annotations-updated", event);
  }

  publishReviewRecordsUpdated(event: ReviewRecordsUpdatedEvent): void {
    this.broadcast("review-records-updated", event);
  }

  publishScopeBaselineChanged(event: ScopeBaselineChangedEvent): void {
    this.broadcast("scope-baseline-changed", event);
  }

  publishLastReviewChanged(event: LastReviewChangedEvent): void {
    this.broadcast("last-review-changed", event);
  }

  publishReviewPublished(event: ReviewPublishedEvent): void {
    this.broadcast("review-published", event);
  }

  publishWhitespaceModeChanged(event: WhitespaceModeChangedEvent): void {
    this.broadcast("whitespace-mode", event);
  }
  publishReviewChanged(event: ReviewChangedEvent): void {
    this.broadcast("review-changed", event);
  }

  publishStatusChanged(event: StatusChangedEvent): void {
    this.broadcast("status-changed", event);
  }

  publishSnapshotChanged(event: SnapshotChangedEvent): void {
    this.broadcast("snapshot-changed", event);
  }

  publishPrActing(event: PrActingEvent): void {
    this.broadcast("pr-acting", event);
  }

  publishAuthChanged(): void {
    this.broadcast("auth-changed", {});
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    activeBrokers.delete(this);
    for (const conn of Array.from(this.connections)) {
      conn.cleanup();
    }
    this.connections.clear();
  }
}

export const getActiveBrokers = (): ReadonlySet<EventBroker> => activeBrokers;

export function broadcastEvent<K extends PurrEventName>(
  name: K,
  data: PurrEventPayloadMap[K],
): void {
  for (const broker of activeBrokers) {
    broker.broadcast(name, data);
  }
}

/**
 * Publish a `move-index-updated` event to all active SSE streams across all running brokers.
 *
 * Exact signature called by MoveService:
 * `publishMoveIndexUpdated(event: MoveIndexUpdatedEvent): void`
 */
export function publishMoveIndexUpdated(event: MoveIndexUpdatedEvent): void {
  broadcastEvent("move-index-updated", event);
}

/**
 * Publish a `formatting-updated` event to all active SSE streams across all running brokers.
 */
export function publishFormattingUpdated(event: FormattingUpdatedEvent): void {
  broadcastEvent("formatting-updated", event);
}

/**
 * Publish a `check-annotations-updated` event to all active SSE streams across all running brokers.
 */
export function publishCheckAnnotationsUpdated(event: CheckAnnotationsUpdatedEvent): void {
  broadcastEvent("check-annotations-updated", event);
}

/**
 * Publish a `review-records-updated` event to all active SSE streams across all running brokers.
 */
export function publishReviewRecordsUpdated(event: ReviewRecordsUpdatedEvent): void {
  broadcastEvent("review-records-updated", event);
}

/**
 * Publish a `whitespace-mode` event to all active SSE streams across all running brokers.
 */
export function publishWhitespaceModeChanged(event: WhitespaceModeChangedEvent): void {
  broadcastEvent("whitespace-mode", event);
}

/**
 * Publish a `snapshot-changed` event to all active SSE streams across all running brokers.
 */
export function publishSnapshotChanged(event: SnapshotChangedEvent): void {
  broadcastEvent("snapshot-changed", event);
}

export const resetForTests = (): void => {
  for (const broker of Array.from(activeBrokers)) {
    broker.close();
  }
  activeBrokers.clear();
};
