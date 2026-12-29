// The servers purr is configured with, a slot each. A slot is there from the start, under its
// server's name and with what is known of it unasked (`HostDescriptor`); its engine fills it once
// the account has been read, or it says why none could. One server that is slow or fails keeps no
// other waiting. Which servers there are is decided by the slots, never by which are ready.

import type { ProviderCapabilities } from "@purr/api-types";

import { normalizeHost } from "./account/hostProfile.ts";
import { askGuarded, servedHosts, type HostAnswers } from "./hostAnswers.ts";
import { untilAborted } from "./untilAborted.ts";

/** What is known of a server before it is ready. */
export interface HostDescriptor {
  /** As `HostProfile.host`. */
  readonly host: string;
  /** The server's web origin, the only origin whose PR URLs name a PR of it. */
  readonly webOrigin: string | null;
  readonly capabilities: ProviderCapabilities;
}

/** What fills a slot: a host's answers, and what ends it when it comes too late (`Engine`). */
export interface SlotEngine extends HostAnswers {
  close(): void;
  detach(): void;
}

/** What fills one slot. A server's own is made of its `HostSource`. */
export interface SlotSource<T extends SlotEngine = SlotEngine> {
  readonly descriptor: HostDescriptor;
  /**
   * A fresh context and its engine, which closes the context with itself. A rejected `make` has
   * cleaned up. `signal` aborts when nobody waits for it any more: purr is closing.
   */
  make(signal: AbortSignal): Promise<T>;
}

export type HostPhase<T = HostAnswers> =
  | { readonly phase: "loading" }
  | { readonly phase: "ready"; readonly engine: T }
  | { readonly phase: "failed"; readonly error: string };

/** The servers this purr is configured with, by name. None is "the first" or a default. */
export interface HostSlots<T = HostAnswers> {
  /** The configured servers, in order. */
  names(): readonly string[];
  /**
   * The only server's name, for what names none: undefined with several, however many of them are
   * ready, and while another may still be found (`settled`).
   */
  only(): string | undefined;
  /** Resolves once no further server will be found by itself: at once, for none is looked for. */
  settled(): Promise<void>;
  serves(host: string): boolean;
  /** Throws, as each function below that takes a host, for one that is not served. */
  descriptor(host: string): HostDescriptor;
  phaseOf(host: string): HostPhase<T>;
  /**
   * The server's engine, once it is ready. Rejects with `HostFailedError` when it could not be
   * started, with `HostsClosedError` when purr closes first, and with `signal`'s reason.
   */
  whenReady(host: string, signal?: AbortSignal): Promise<T>;
  /** The engines ready now, in the servers' order. */
  ready(): readonly T[];
  /**
   * Tries a server that failed again, its failed attempt having been closed. Throws for a server
   * in any other phase.
   */
  retry(host: string): void;
  /**
   * Calls `listener` as a server changes phase, before whoever waits for it goes on, in the order
   * the listeners were added; answers the unsubscribe.
   */
  onChange(listener: (host: string) => void): () => void;
  /**
   * Nothing loads any more: who waits is rejected, and an engine made from now on is closed. The
   * engines that are ready stay, for their caller to end.
   */
  close(): void;
}

/** The slots as the server that made them has them: only it says when they begin to load. */
export interface OwnedHostSlots<T = HostAnswers> extends HostSlots<T> {
  /** Begins to load every server. Nothing is made, and no server is asked anything, before. */
  load(): void;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A server could not be started (`cause`); a request that needs it is answered 503 with `code`. */
export class HostFailedError extends Error {
  readonly code = "host-failed";
  readonly host: string;
  constructor(host: string, cause: unknown) {
    super(`${host} could not be started: ${messageOf(cause)}`, { cause });
    this.host = host;
  }
}

/** purr is closing: a server still loading is not waited for any more. */
export class HostsClosedError extends Error {
  constructor() {
    super("purr is closing");
  }
}

/** One server, and its attempt under way or its last one. */
interface Slot<T extends SlotEngine> {
  readonly name: string;
  readonly source: SlotSource<T>;
  phase: HostPhase<T>;
  /** What the attempt comes to. Rejected for good by one that failed, until the next begins. */
  attempt: PromiseWithResolvers<T>;
}

/** A slot for each of `sources`. Two of one server are refused, in two spellings too. */
export const createHostSlots = <T extends SlotEngine>(
  sources: readonly SlotSource<T>[],
): OwnedHostSlots<T> => {
  servedHosts(sources.map(({ descriptor }) => descriptor.host));
  /** An attempt nobody waits for may fail too, which is no unhandled rejection. */
  const newAttempt = (): PromiseWithResolvers<T> => {
    const attempt = Promise.withResolvers<T>();
    attempt.promise.catch(() => {});
    return attempt;
  };
  const slots = sources.map((source): Slot<T> => ({
    name: normalizeHost(source.descriptor.host),
    source,
    phase: { phase: "loading" },
    attempt: newAttempt(),
  }));
  // oxlint-disable-next-line purr/no-adhoc-state -- constant: the slots, by their server's name
  const byName = new Map(slots.map((slot) => [slot.name, slot]));
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: who hears of a server's phase
  const listeners = new Set<(host: string) => void>();
  /** Aborts every attempt under way. */
  const closing = new AbortController();

  const slotNamed = (host: string): Slot<T> => {
    const slot = byName.get(normalizeHost(host));
    if (slot === undefined) throw new Error(`no host ${host} is served`);
    return slot;
  };
  const only = (): string | undefined => (slots.length === 1 ? slots[0]?.name : undefined);
  const enter = (slot: Slot<T>, phase: HostPhase<T>): void => {
    slot.phase = phase;
    for (const listener of listeners) {
      askGuarded(slot.name, "tell that its state changed", () => listener(slot.name));
    }
  };

  /** Never rejects: what the attempt came to is the slot's. */
  const begin = async (slot: Slot<T>): Promise<void> => {
    const { name, attempt, source } = slot;
    let engine: T;
    try {
      engine = await source.make(closing.signal);
    } catch (error) {
      if (closing.signal.aborted) return;
      // The only server's failure is told by whoever started purr.
      if (only() === undefined) console.error("purr: %s could not be started", name, error);
      attempt.reject(new HostFailedError(name, error));
      enter(slot, { phase: "failed", error: messageOf(error) });
      return;
    }
    if (closing.signal.aborted) {
      askGuarded(name, "close", () => engine.close());
      askGuarded(name, "let go of its clones", () => engine.detach());
      return;
    }
    attempt.resolve(engine);
    enter(slot, { phase: "ready", engine });
  };

  return {
    names: () => slots.map(({ name }) => name),
    only,
    settled: () => Promise.resolve(),
    serves: (host) => byName.has(normalizeHost(host)),
    descriptor: (host) => slotNamed(host).source.descriptor,
    phaseOf: (host) => slotNamed(host).phase,
    whenReady: async (host, signal) => await untilAborted(slotNamed(host).attempt.promise, signal),
    ready: () => slots.flatMap(({ phase }) => (phase.phase === "ready" ? [phase.engine] : [])),
    retry: (host) => {
      const slot = slotNamed(host);
      if (closing.signal.aborted) throw new HostsClosedError();
      if (slot.phase.phase !== "failed") {
        throw new Error(
          `${slot.name} is ${slot.phase.phase}: only a server that failed is retried`,
        );
      }
      slot.attempt = newAttempt();
      enter(slot, { phase: "loading" });
      void begin(slot);
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    load: () => {
      for (const slot of slots) void begin(slot);
    },
    close: () => {
      if (closing.signal.aborted) return;
      closing.abort(new HostsClosedError());
      for (const { attempt } of slots) attempt.reject(new HostsClosedError());
    },
  };
};
