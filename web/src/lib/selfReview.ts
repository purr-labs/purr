import type { SubmitEvent } from "@purr/api-types";
import { sameLogin } from "./author.ts";

/**
 * Why the given review event is unavailable, or null when allowed. GitHub answers
 * self-approval / self-request-changes with HTTP 422, so the UI can explain it
 * upfront and disable the button.
 *
 * This MUST stay the same rule as the server's eventBlockedReason (src/changeWrites.ts).
 * An unknown viewer (e.g. session built offline) leaves all events enabled.
 * A bot author is never the human viewer, so bot PRs are never blocked.
 */
export const eventBlockedReason = (
  viewerLogin: string | null | undefined,
  authorLogin: string | undefined,
  event: SubmitEvent,
  authorIsBot?: boolean,
): string | null => {
  if (event === "COMMENT") return null;
  if (authorIsBot) return null;
  if (!viewerLogin || !authorLogin) return null;
  if (sameLogin(viewerLogin, authorLogin)) {
    return `GitHub does not allow ${
      event === "APPROVE" ? "approving" : "requesting changes on"
    } your own pull request. Leave a comment review instead.`;
  }
  return null;
};
