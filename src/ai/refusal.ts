// Why a request about a conversation is refused: its code for the page, its status and its words.
import type { AiRefusalCode } from "@purr/api-types";

const REFUSALS: Readonly<Record<AiRefusalCode, { status: number; message: string }>> = {
  "ai-unknown-page": {
    status: 403,
    message: "To use AI, open purr from the app, or at the link it shows in the terminal",
  },
  "ai-not-set-up": { status: 409, message: "No AI provider is set up" },
  "ai-unknown-feature": { status: 404, message: "purr has no such AI feature" },
  "ai-view-changed": { status: 409, message: "The change moved on; look at it again and retry" },
  "ai-conversation-gone": { status: 404, message: "This conversation has ended" },
  "ai-interrupted": {
    status: 409,
    message: "This was interrupted, so nothing new was asked. Try again.",
  },
  "ai-conversation-over": { status: 409, message: "This conversation takes no more replies" },
  "ai-version-gone": {
    status: 409,
    message:
      "This version of the code is no longer in purr's copy of the repository, so the conversation ended.",
  },
  "ai-turn-running": { status: 409, message: "The last question is still being answered" },
  "ai-turn-limit": { status: 409, message: "This conversation is as long as it can get" },
  "ai-lines-moved": {
    status: 409,
    message: "The code changed since these lines were selected. Select them again.",
  },
  "ai-commits-unread": {
    status: 409,
    message: "Not all commits of this change could be read. Refresh to read them again.",
  },
  "ai-question-too-long": { status: 413, message: "This question is too long" },
  "ai-busy": { status: 429, message: "Too many AI answers are in progress" },
  "ai-start-reused": { status: 409, message: "This start id was used for another question" },
  "ai-not-saved": {
    status: 507,
    message:
      "purr could not save this question, so it was not asked. Check that the disk has room, then try again.",
  },
  "ai-keychain": {
    status: 503,
    message: "The system's keychain did not let purr use the API key. Unlock it and try again",
  },
  "ai-settings-newer": {
    status: 409,
    message: "A newer purr wrote the AI settings. Update purr to change them",
  },
  "ai-unknown-position": { status: 409, message: "The answer has no such position" },
};

export class AiRefusedError extends Error {
  readonly code: AiRefusalCode;
  readonly status: number;
  /** `message`: words of its own, where the reason is known better than its code says. */
  constructor(code: AiRefusalCode, message: string = REFUSALS[code].message) {
    super(message);
    this.name = "AiRefusedError";
    this.code = code;
    this.status = REFUSALS[code].status;
  }
}
