// The client never decides the whitespace mode: it adopts the server's
// (spec 2026-10-07 §3), from the event, a toggle's answer, or any payload
// tagged with a mode. Adoption is idempotent, so a stale window corrects
// itself on its next read and never loops.
import type { WhitespaceMode, WhitespaceModePayload } from "@purr/api-types";
import { api } from "../api.ts";
import { toast, useUi } from "../store.ts";

let currentModeGen = 0;

export const modeGen = (): number => currentModeGen;

export const bumpModeGen = (): number => {
  currentModeGen += 1;
  return currentModeGen;
};

export const resetModeGenForTests = (): void => {
  currentModeGen = 0;
};

export const modeOf = (state: { hideWhitespace: boolean }): WhitespaceMode =>
  state.hideWhitespace ? "hidden" : "shown";

export const adoptMode = (mode: WhitespaceMode, asOfGen?: number): boolean => {
  if (asOfGen !== undefined && asOfGen !== currentModeGen) return false;
  const hide = mode === "hidden";
  if (useUi.getState().hideWhitespace !== hide) useUi.setState({ hideWhitespace: hide });
  return true;
};

const failureMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "request failed";
};

export const setHideWhitespace = async (hideWhitespace: boolean): Promise<void> => {
  const atStart = modeGen();
  try {
    const answer = await api<WhitespaceModePayload>("/api/whitespace-mode", {
      method: "PUT",
      body: JSON.stringify({ mode: hideWhitespace ? "hidden" : "shown" }),
    });
    if (modeGen() === atStart) {
      bumpModeGen();
      adoptMode(answer.mode);
    }
  } catch (error) {
    toast(`Whitespace mode failed: ${failureMessage(error)}`);
  }
};
