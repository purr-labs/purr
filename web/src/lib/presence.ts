// This window's presence (review-revision spec §2.5): the PRs it shows a tab
// for, sent to the server, which never releases a PR a window leases. The
// event stream (`?window=`) holds the leases while it is open and a minute
// after; each update, and a resend every 30 seconds, renews them while the
// stream cannot connect.

import type { PresenceBody, PrRefPayload } from "@purr/api-types";
import { send as sendJson } from "../api.ts";
import { useUi } from "../store.ts";

/** This window's id, stable for the page's lifetime. */
export const windowId: string = crypto.randomUUID();

const RESEND_MS = 30_000;

const keysOf = (tabs: readonly PrRefPayload[]): string[] =>
  [...new Set(tabs.map((t) => `${t.owner}/${t.repo}#${t.number}`.toLowerCase()))].toSorted();

const defaultSend = async (body: PresenceBody): Promise<void> => {
  await sendJson("PUT", "/api/presence", body);
};

let resend: (() => void) | null = null;

/** Sends the window's presence again now (the event stream reconnected). */
export const resendPresence = (): void => resend?.();

/**
 * Sends the window's open PRs now, whenever the tab strip changes, and every
 * 30 seconds; answers the stop.
 */
export const startPresence = (send: (body: PresenceBody) => Promise<void> = defaultSend) => {
  let seq = 0;
  let last: string | null = null;
  const push = (force: boolean): void => {
    const prs = keysOf(useUi.getState().tabs);
    const key = prs.join(",");
    if (!force && key === last) return;
    last = key;
    seq += 1;
    send({ window: windowId, seq, prs }).catch(() => {
      // Sent again on the next change, reconnect or resend.
      last = null;
    });
  };
  push(true);
  const unsubscribe = useUi.subscribe((state, previous) => {
    if (state.tabs !== previous.tabs) push(false);
  });
  const timer = setInterval(() => push(true), RESEND_MS);
  resend = () => push(true);
  return (): void => {
    unsubscribe();
    clearInterval(timer);
    resend = null;
  };
};
