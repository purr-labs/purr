// A scoped read's answer, held to the binding incarnation the read was admitted under: checked as
// its headers go out (its bytes, a `304`, a stream's start), and again before every later write,
// so no answer, nor any part of a stream, outlives the binding it was read under.

import type { ServerResponse } from "node:http";
import { BindingGoneError } from "./identityContexts.ts";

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
