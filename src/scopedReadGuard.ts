// A scoped read is held to the binding incarnation it was admitted under, twice over:
// - every lease taken while it is served is pinned to that admission (`pinLeases`), so no
//   request goes out as an identity the binding no longer serves;
// - its answer is checked as its headers go out and before every later write
//   (`guardScopedRead`), so no answer, nor any part of a stream, outlives that binding.

import { AsyncLocalStorage } from "node:async_hooks";
import type { ServerResponse } from "node:http";
import type { Lease } from "./account/account.ts";

/**
 * A scoped read found no live binding of its PR, or the binding it started under ended before it
 * answered: refused, and no binding is created for it. The tab reads its binding again.
 */
export class BindingGoneError extends Error {
  constructor(message = "This tab's identity is no longer bound to the PR") {
    super(message);
    this.name = "BindingGoneError";
  }
}

/** What a scoped read's leases are held to, from its admission until it has answered. */
export interface LeasePin {
  /** Whether `lease` serves the admitted binding: its account, generation and user. */
  admits(lease: Lease): boolean;
  /** Whether the pin still applies: until the read it was taken for has answered. */
  active(): boolean;
}

/**
 * The pin of the scoped read being served, if any. Carried by the request's own async context
 * (Node's `AsyncLocalStorage`) rather than passed down: a scoped read reaches GitHub through
 * shared machinery (opening its session, its scopes, profile and asset reads, a history
 * download), and the pin must hold for every lease any of it takes, with no path left that
 * reaches an unpinned lease. The account checks it where a lease is issued and where its token
 * is used (`requirePinnedLease`).
 */
const leasePins = new AsyncLocalStorage<LeasePin | null>();

/** Runs `serve` (one request) in its own async context, pinned to nothing until it pins. */
export const servePinnable = <T>(serve: () => T): T => leasePins.run(null, serve);

/**
 * Pins every lease taken from here on, in the calling request's async context (opened by
 * `servePinnable`, so the pin never reaches another request), to `pin`.
 */
export const pinLeases = (pin: LeasePin): void => {
  leasePins.enterWith(pin);
};

/**
 * `lease`, unless a scoped read being served is pinned to another account, generation or user:
 * then `BindingGoneError`, before any request is sent with it.
 */
export const requirePinnedLease = (lease: Lease): Lease => {
  const pin = leasePins.getStore();
  if (pin && pin.active() && !pin.admits(lease)) throw new BindingGoneError();
  return lease;
};

export interface ScopedReadGuard {
  /**
   * What a failed scoped read answers: `BindingGoneError` once its binding has ended, whatever
   * its route failed with; else `error`. The answer that follows is not checked again.
   */
  settle(error: unknown): unknown;
}

/**
 * Guards `res` with `standing` (whether the read's binding incarnation still stands). Before
 * its headers, an ended binding throws `BindingGoneError` (the route's caller answers it,
 * through `settle`); once they are out, it ends the answer there: the response is destroyed,
 * so the client never takes a cut-off stream for a whole one, and nothing more is written.
 */
export const guardScopedRead = (res: ServerResponse, standing: () => boolean): ScopedReadGuard => {
  let settled = false;
  const writeHead = res.writeHead.bind(res);
  const write = res.write.bind(res);
  const end = res.end.bind(res);
  /** Whether the answer goes on: false once a sent answer's binding has ended (it is cut). */
  const goesOn = (): boolean => {
    if (res.destroyed) return false;
    if (settled || !res.headersSent || standing()) return true;
    res.destroy();
    return false;
  };
  // oxlint-disable-next-line typescript/no-explicit-any
  res.writeHead = function (this: ServerResponse, ...args: any[]) {
    if (!settled && !res.headersSent && !standing()) throw new BindingGoneError();
    return Reflect.apply(writeHead, this, args);
  } as typeof res.writeHead;
  // oxlint-disable-next-line typescript/no-explicit-any
  res.write = function (this: ServerResponse, ...args: any[]) {
    if (!goesOn()) return false;
    return Reflect.apply(write, this, args);
  } as typeof res.write;
  // oxlint-disable-next-line typescript/no-explicit-any
  res.end = function (this: ServerResponse, ...args: any[]) {
    if (!goesOn()) return res;
    return Reflect.apply(end, this, args);
  } as typeof res.end;
  return {
    settle(error) {
      if (settled || res.headersSent) return error;
      settled = true;
      return standing() ? error : new BindingGoneError();
    },
  };
};
