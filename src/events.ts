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
  AiChangedEvent,
  AuthChangedEvent,
  CheckAnnotationsUpdatedEvent,
  FormattingUpdatedEvent,
  HostsChangedEvent,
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

import { locator, type PrKeyRef } from "./providers/github/prKeys.ts";
import { wireMergeOp } from "./providers/github/wireKeys.ts";
import type { ChangeRef } from "./providers/dispatch.ts";
import type { MergeOperationRead } from "./mergeOps.ts";

/** This server process's id: each event stream opens with it (`hello`), each snapshot has it. */
export const BOOT_ID = randomUUID();

/**
 * A PR event as the server publishes it: the PR's owner, repo and number in place of the locator
 * the wire names it by (the broker adds it, `toWire`).
 */
export type PrEventOf<T extends { locator: string }> = Omit<T, "locator"> & PrKeyRef;

/** Every event as the server publishes it. */
export type PurrEventPayloadMap = {
  /** With the host its `prKey` is on, for its locator: the wire names the locator alone. */
  "merge-operation": MergeOperationRead & { host: string };
  /** Number 0: a commit's index, which belongs to the repo rather than a PR. */
  "move-index-updated": Omit<MoveIndexUpdatedEvent, "host" | "locator" | "repoPath"> & PrKeyRef;
  /** Number 0: a commit's scope, which belongs to the repo rather than a PR. */
  "formatting-updated": Omit<FormattingUpdatedEvent, "host" | "locator" | "repoPath"> & PrKeyRef;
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
  /** Names its change by its locator already, as the files of its conversations do. */
  "ai-changed": AiChangedEvent;
  "auth-changed": AuthChangedEvent;
  "hosts-changed": HostsChangedEvent;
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
  "ai-changed": AiChangedEvent;
  "auth-changed": AuthChangedEvent;
  "hosts-changed": HostsChangedEvent;
};

/** The events about one change: each names it by its locator (`changeNaming`). */
export type ChangeEventName =
  | "move-index-updated"
  | "formatting-updated"
  | "check-annotations-updated"
  | "review-records-updated"
  | "scope-baseline-changed"
  | "last-review-changed"
  | "review-published"
  | "review-changed"
  | "status-changed"
  | "snapshot-changed"
  | "pr-acting";

/** What an event about a change says beside naming it: the broker names the change. */
export type ChangeEventBody<K extends ChangeEventName> = Omit<
  PurrEventPayloadMap[K],
  "owner" | "repo" | "number"
>;

/** The owner, repo and number `change` shows: GitHub's PR, or a local change's display. */
export const changeDisplay = (change: ChangeRef): { owner: string; repo: string; number: number } =>
  change.kind === "github"
    ? { owner: change.ref.owner, repo: change.ref.repo, number: change.ref.number }
    : { owner: change.display.owner, repo: change.display.repo, number: change.number };

/**
 * How the wire names `change` in event `name`: its locator (a local change's own, never
 * re-located as GitHub's), and for a move index or formatting its `repoPath` and its server beside
 * it. A GitHub number 0 is a commit's scope, which belongs to the repo: no locator. Undefined for
 * a change no locator names, whose event is not sent.
 */
const changeNaming = (
  name: ChangeEventName,
  change: ChangeRef,
): { host?: string; locator: string | null; repoPath?: string } | undefined => {
  const { owner, repo, number } = changeDisplay(change);
  const located =
    change.kind === "local"
      ? change.locator
      : number === 0
        ? null
        : locator(change.host, change.ref);
  if (located === undefined) return undefined;
  if (name === "move-index-updated" || name === "formatting-updated") {
    return {
      ...(change.kind === "github" ? { host: change.host } : {}),
      locator: located,
      repoPath: `${owner.toLowerCase()}/${repo.toLowerCase()}`,
    };
  }
  return located === null ? undefined : { locator: located };
};

/**
 * `data` as the wire carries event `name`: a merge operation names its PR by locator
 * (`wireMergeOp`); every other event without a change is the same on both sides. An event for a
 * PR no locator names is not sent: undefined.
 */
const toWire = <K extends Exclude<PurrEventName, ChangeEventName>>(
  name: K,
  data: PurrEventPayloadMap[K],
): WireEventPayloadMap[K] | undefined => {
  if (name === "merge-operation") {
    // oxlint-disable-next-line no-unsafe-type-assertion -- narrowed by the event name above
    const { host, ...view } = data as PurrEventPayloadMap["merge-operation"];
    // oxlint-disable-next-line no-unsafe-type-assertion -- narrowed by the event name above
    return wireMergeOp(host, view) as WireEventPayloadMap[K] | undefined;
  }
  // oxlint-disable-next-line no-unsafe-type-assertion -- an event without a change is the same on both sides
  return data as unknown as WireEventPayloadMap[K];
};

export interface EventConnection {
  req: IncomingMessage;
  res: ServerResponse;
  heartbeatTimer: NodeJS.Timeout | null;
  cleanup: () => void;
}

export interface EventBrokerOptions {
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
  private closed = false;

  constructor(options: EventBrokerOptions = {}) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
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

  broadcast<K extends Exclude<PurrEventName, ChangeEventName>>(
    eventName: K,
    data: PurrEventPayloadMap[K],
  ): void {
    const wire = toWire(eventName, data);
    if (wire !== undefined) this.write(eventName, wire);
  }

  /** Broadcasts `body` about `change`, named by its locator (`changeNaming`). */
  broadcastAbout<K extends ChangeEventName>(
    eventName: K,
    change: ChangeRef,
    body: ChangeEventBody<K>,
  ): void {
    const naming = changeNaming(eventName, change);
    if (naming !== undefined) this.write(eventName, { ...naming, ...body });
  }

  private write(eventName: PurrEventName, data: object): void {
    if (this.closed || this.connections.size === 0) return;
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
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

  publishMoveIndexUpdated(change: ChangeRef, event: ChangeEventBody<"move-index-updated">): void {
    this.broadcastAbout("move-index-updated", change, event);
  }

  publishFormattingUpdated(change: ChangeRef, event: ChangeEventBody<"formatting-updated">): void {
    this.broadcastAbout("formatting-updated", change, event);
  }

  publishCheckAnnotationsUpdated(
    change: ChangeRef,
    event: ChangeEventBody<"check-annotations-updated">,
  ): void {
    this.broadcastAbout("check-annotations-updated", change, event);
  }

  publishReviewRecordsUpdated(change: ChangeRef): void {
    this.broadcastAbout("review-records-updated", change, {});
  }

  publishScopeBaselineChanged(
    change: ChangeRef,
    event: ChangeEventBody<"scope-baseline-changed">,
  ): void {
    this.broadcastAbout("scope-baseline-changed", change, event);
  }

  publishLastReviewChanged(change: ChangeRef, event: ChangeEventBody<"last-review-changed">): void {
    this.broadcastAbout("last-review-changed", change, event);
  }

  publishReviewPublished(change: ChangeRef, event: ChangeEventBody<"review-published">): void {
    this.broadcastAbout("review-published", change, event);
  }

  publishWhitespaceModeChanged(event: WhitespaceModeChangedEvent): void {
    this.broadcast("whitespace-mode", event);
  }
  publishReviewChanged(change: ChangeRef): void {
    this.broadcastAbout("review-changed", change, {});
  }

  publishStatusChanged(change: ChangeRef): void {
    this.broadcastAbout("status-changed", change, {});
  }

  publishSnapshotChanged(change: ChangeRef, event: ChangeEventBody<"snapshot-changed">): void {
    this.broadcastAbout("snapshot-changed", change, event);
  }

  publishPrActing(change: ChangeRef): void {
    this.broadcastAbout("pr-acting", change, {});
  }

  publishAiChanged(event: AiChangedEvent): void {
    this.broadcast("ai-changed", event);
  }

  publishAuthChanged(host: string): void {
    this.broadcast("auth-changed", { host });
  }

  publishHostsChanged(): void {
    this.broadcast("hosts-changed", {});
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

export function broadcastEvent<K extends Exclude<PurrEventName, ChangeEventName>>(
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
 * Called by MoveService with the change its scope belongs to.
 */
export function publishMoveIndexUpdated(
  change: ChangeRef,
  event: ChangeEventBody<"move-index-updated">,
): void {
  for (const broker of activeBrokers) broker.publishMoveIndexUpdated(change, event);
}

/**
 * Publish a `formatting-updated` event to all active SSE streams across all running brokers.
 */
export function publishFormattingUpdated(
  change: ChangeRef,
  event: ChangeEventBody<"formatting-updated">,
): void {
  for (const broker of activeBrokers) broker.publishFormattingUpdated(change, event);
}

/**
 * Publish a `check-annotations-updated` event to all active SSE streams across all running brokers.
 */
export function publishCheckAnnotationsUpdated(
  change: ChangeRef,
  event: ChangeEventBody<"check-annotations-updated">,
): void {
  for (const broker of activeBrokers) broker.publishCheckAnnotationsUpdated(change, event);
}

/**
 * Publish a `review-records-updated` event to all active SSE streams across all running brokers.
 */
export function publishReviewRecordsUpdated(change: ChangeRef): void {
  for (const broker of activeBrokers) broker.publishReviewRecordsUpdated(change);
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
export function publishSnapshotChanged(
  change: ChangeRef,
  event: ChangeEventBody<"snapshot-changed">,
): void {
  for (const broker of activeBrokers) broker.publishSnapshotChanged(change, event);
}

export const resetForTests = (): void => {
  for (const broker of Array.from(activeBrokers)) {
    broker.close();
  }
  activeBrokers.clear();
};
