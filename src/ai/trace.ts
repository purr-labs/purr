import { terminalSafeLines } from "../terminalText.ts";

/**
 * An error for the log: its class, code and place. Not its words, which can hold what was sent
 * to a provider, or its answer: a stack starts with them, so only what follows them is read.
 */
export const traceOf = (error: unknown): string => {
  if (!(error instanceof Error)) return typeof error;
  const word = (value: string): string => (/^\w{1,50}$/.test(value) ? value : "");
  const code = "code" in error && typeof error.code === "string" ? word(error.code) : "";
  const { stack = "", message } = error;
  const after = stack.indexOf(message);
  const frames = (after === -1 ? "" : stack.slice(after + message.length))
    .split("\n")
    .filter((line) => /^ +at .*:\d+:\d+\)?$/.test(line));
  const named = `${word(error.name) || "Error"} ${code}`.trimEnd();
  return terminalSafeLines([named, ...frames].join("\n"));
};
