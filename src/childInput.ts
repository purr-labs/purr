// A child process's stdin, written once and closed.
import type { Writable } from "node:stream";

/**
 * Writes `input` to a child's stdin and closes it. A child that exits before
 * reading all of it (gh refusing a call up front, git rejecting its
 * arguments) fails the pending write with EPIPE. Its exit status already
 * reports why, so the write error is dropped here: unhandled, a stream
 * error crashes the whole server.
 */
export const endInput = (stdin: Writable | null | undefined, input: string | Uint8Array): void => {
  if (!stdin) return;
  stdin.on("error", () => {});
  stdin.end(input);
};
