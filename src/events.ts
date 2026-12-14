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

import type { PrKeyRef } from "./providers/github/prKeys.ts";
import { locator } from "./providers/github/prKeys.ts";
import { wireMergeOp } from "./providers/github/wireKeys.ts";
import type { MergeOperationRead } from "./mergeOps.ts";

/** This server process's id, sent as each event stream opens (`hello`). */
export const BOOT_ID = randomUUID();

/**
 * A PR event as the server publishes it: the PR's owner, repo and number in place of the locator
 * the wire names it by (the broker adds it, `toWire`).
 */
export type PrEventOf<T extends { locator: string }> = Omit<T, "locator"> & PrKeyRef;

/** Every event as the server publishes it. */
export type PurrEventPayloadMap = {
  "merge-operation": MergeOperationRead;
  /** Number 0: a commit's index, which belongs to the repo rather than a PR. */
  "move-index-updated": Omit<MoveIndexUpdatedEvent, "locator" | "repoPath"> & PrKeyRef;
  /** Number 0: a commit's scope, which belongs to the repo rather than a PR. */
  "formatting-updated": Omit<FormattingUpdatedEvent, "locator" | "repoPath"> & PrKeyRef;
  "check-annotations-updated": PrEventOf<CheckAnnotationsUpdatedEvent>;
  "review-records-updated": PrEventOf<ReviewRecordsUpdatedEvent>;
  "scope-baseline-changed": PrEventOf<ScopeBaselineChangedEvent>;
  "last-review-changed": PrEventOf<LastReviewChangedEvent>;
  "review-published": PrEventOf<ReviewPublishedEvent>;
  "whitespace-mode": WhitespaceModeChangedEvent;
  "review-changed": PrEventOf<ReviewChangedEvent>;
  "status-changed": PrEventOf<StatusChangedEvent>;
  "snapshot-changed": PrEventOf<SnapshotChangedEvent>;
  "pr-acting": PrEventOf<PrActingEvent>;
  /** The auth answer (identities, the "you" set) changed server-side; no payload. */
  "auth-changed": Record<string, never>;
};

/** Every event as the wire carries it (`@purr/api-types`). */
type WireEventPayloadMap = {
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
  "auth-changed": Record<string, never>;
};

const isPrKeyed = (data: object): data is PrKeyRef =>
  "owner" in data &&
  typeof data.owner === "string" &&
  "repo" in data &&
  typeof data.repo === "string" &&
  "number" in data &&
  typeof data.number === "number";

/**
 * `data` as the wire carries event `name` on `host`: a PR's owner, repo and number become its
 * locator (and, for a move index or formatting, `repoPath` beside it; a commit's has no
 * locator). An event for a PR no locator names is not sent: undefined.
 */
export const toWire = <K extends PurrEventName>(
  host: string,
  name: K,
  data: PurrEventPayloadMap[K],
): WireEventPayloadMap[K] | undefined => {
  if (name === "merge-operation") {
    // oxlint-disable-next-line no-unsafe-type-assertion -- narrowed by the event name above
    return wireMergeOp(host, data as MergeOperationRead) as WireEventPayloadMap[K] | undefined;
  }
  if (!isPrKeyed(data)) {
    // oxlint-disable-next-line no-unsafe-type-assertion -- an event without a PR is the same on both sides
    return data as unknown as WireEventPayloadMap[K];
  }
  const { owner, repo, number, ...rest } = data;
  const located = locator(host, { owner, repo, number });
  if (name === "move-index-updated" || name === "formatting-updated") {
    if (number !== 0 && located === undefined) return undefined;
    // oxlint-disable-next-line no-unsafe-type-assertion -- built to the repo-scoped event shape
    return {
      locator: number === 0 ? null : located,
      repoPath: `${owner.toLowerCase()}/${repo.toLowerCase()}`,
      ...rest,
    } as unknown as WireEventPayloadMap[K];
  }
  if (located === undefined) return undefined;
  // oxlint-disable-next-line no-unsafe-type-assertion -- every other PR event: the locator in place of the ref
  return { locator: located, ...rest } as unknown as WireEventPayloadMap[K];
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
    const wire = toWire(this.host, eventName, data);
    if (wire === undefined) return;
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(wire)}\n\n`;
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

  publishMoveIndexUpdated(event: PurrEventPayloadMap["move-index-updated"]): void {
    this.broadcast("move-index-updated", event);
  }

  publishFormattingUpdated(event: PurrEventPayloadMap["formatting-updated"]): void {
    this.broadcast("formatting-updated", event);
  }

  publishCheckAnnotationsUpdated(event: PurrEventPayloadMap["check-annotations-updated"]): void {
    this.broadcast("check-annotations-updated", event);
  }

  publishReviewRecordsUpdated(event: PurrEventPayloadMap["review-records-updated"]): void {
    this.broadcast("review-records-updated", event);
  }

  publishScopeBaselineChanged(event: PurrEventPayloadMap["scope-baseline-changed"]): void {
    this.broadcast("scope-baseline-changed", event);
  }

  publishLastReviewChanged(event: PurrEventPayloadMap["last-review-changed"]): void {
    this.broadcast("last-review-changed", event);
  }

  publishReviewPublished(event: PurrEventPayloadMap["review-published"]): void {
    this.broadcast("review-published", event);
  }

  publishWhitespaceModeChanged(event: WhitespaceModeChangedEvent): void {
    this.broadcast("whitespace-mode", event);
  }
  publishReviewChanged(event: PurrEventPayloadMap["review-changed"]): void {
    this.broadcast("review-changed", event);
  }

  publishStatusChanged(event: PurrEventPayloadMap["status-changed"]): void {
    this.broadcast("status-changed", event);
  }

  publishSnapshotChanged(event: PurrEventPayloadMap["snapshot-changed"]): void {
    this.broadcast("snapshot-changed", event);
  }

  publishPrActing(event: PurrEventPayloadMap["pr-acting"]): void {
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
export function publishMoveIndexUpdated(event: PurrEventPayloadMap["move-index-updated"]): void {
  broadcastEvent("move-index-updated", event);
}

/**
 * Publish a `formatting-updated` event to all active SSE streams across all running brokers.
 */
export function publishFormattingUpdated(event: PurrEventPayloadMap["formatting-updated"]): void {
  broadcastEvent("formatting-updated", event);
}

/**
 * Publish a `check-annotations-updated` event to all active SSE streams across all running brokers.
 */
export function publishCheckAnnotationsUpdated(
  event: PurrEventPayloadMap["check-annotations-updated"],
): void {
  broadcastEvent("check-annotations-updated", event);
}

/**
 * Publish a `review-records-updated` event to all active SSE streams across all running brokers.
 */
export function publishReviewRecordsUpdated(
  event: PurrEventPayloadMap["review-records-updated"],
): void {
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
export function publishSnapshotChanged(event: PurrEventPayloadMap["snapshot-changed"]): void {
  broadcastEvent("snapshot-changed", event);
}

export const resetForTests = (): void => {
  for (const broker of Array.from(activeBrokers)) {
    broker.close();
  }
  activeBrokers.clear();
};
