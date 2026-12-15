// A scoped read's answer is held to the binding incarnation the read was admitted under: checked
// as its headers go out (its bytes, a `304`, a stream's start) and again before every later
// write, so no answer, nor any part of a stream, outlives the binding it was read under.
//
// Only delivery is held, not the requests behind it: a read that races an account switch may
// still ask GitHub as the account that serves now (its leases are not pinned to the admission),
// as the global routes do. Its reply never reaches the tab; the accounts are one person's, so
// what crosses between them in the server is not exposed by that.
//
// The check sits on the response itself, not in the server's response writers, because a scoped
// read answers through many of them: JSON and byte answers (`sendJson`, `sendUntrustedBytes`),
// the line-history stream (`lineHistoryRoute.ts`, its own module), the static fallback for a
// tail no read serves, and the request entry's error answers. Each would need the guard passed
// in, and a writer added later would deliver unchecked until it was; held here, every write to
// the response is checked, whichever code makes it.

import type { ServerResponse } from "node:http";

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
