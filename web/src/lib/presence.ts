// This window's presence (review-revision spec §2.5): the PRs it shows a tab
// for, sent to the server, which never releases a PR a window leases. The
// event stream (`?window=`) holds the leases while it is open and a minute
// after; each update, and a resend every 30 seconds, renews them while the
// stream cannot connect. Once the window has a choice of identity it also
// names its tabs' identities, so the server reads restored tabs in the
// background as the identity each remembers.

import type { PresenceBody } from "@purr/api-types";
import { send as sendJson } from "../api.ts";
import { actingKey, type ActingAnswer } from "../queries/acting.ts";
import { keyArea, prKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { heldHosts } from "./hostRevisions.ts";

import type { PrTab } from "./prRef.ts";
/** This window's id, stable for the page's lifetime. */
export const windowId: string = crypto.randomUUID();

const RESEND_MS = 30_000;

const keysOf = (tabs: readonly PrTab[]): string[] =>
  [...new Set(tabs.map((t) => t.locator))].toSorted();

const answerOf = (tab: PrTab): ActingAnswer | undefined =>
  queryClient.getQueryData<ActingAnswer>(actingKey(tab));

/**
 * The tab identities this window names, or undefined while the window has
 * no choice of identity (always with one identity): the servers' accounts,
 * two or more over all of them, open it, whatever their status (the server
 * counts a hint only while the identity it names can act), and so does an
 * open tab whose cached answer has choices. Named: each tab whose answer
 * has choices and no unanswered notice, by that answer's identityKey; each tab
 * with no answer, by its `tabActing` entry. Both are read under the tab's
 * own spelling (`prKey`, where `adoptActing` stores them); the body names
 * each tab by its lowercase key, as `prs` does, and of two tabs with one key
 * the later one. The gate is decided before any record is built: with one
 * identity it stays shut, on every send, and nothing more is done.
 */
export const presenceActingOf = (
  tabs: readonly PrTab[],
  tabActing: Readonly<Record<string, string>>,
): Record<string, string> | undefined => {
  // The gate: two or more stored identities (the server decides which hint can act), or an
  // open tab whose answer offers a choice, over the tabs the record would name: the later tab
  // of each key.
  let chosen = false;
  const seen = new Set<string>();
  for (let index = tabs.length - 1; index >= 0; index--) {
    const tab = tabs[index]!;
    if (tab.needsAccount === false) continue;
    const key = tab.locator;
    if (seen.has(key)) continue;
    seen.add(key);
    chosen ||= (answerOf(tab)?.choices.length ?? 0) > 0;
  }
  // An answer without `identities` (an older or partial payload) counts as none.
  let stored = 0;
  for (const { auth } of heldHosts()?.hosts ?? []) {
    if (Array.isArray(auth?.identities)) stored += auth.identities.length;
  }
  if (!chosen && stored < 2) return undefined;
  const acting: Record<string, string> = {};
  const byKey = new Map(tabs.map((tab) => [tab.locator, tab] as const));
  for (const [key, tab] of [...byKey].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (tab.needsAccount === false) continue;
    const answer = answerOf(tab);
    const identityKey =
      answer === undefined
        ? tabActing[prKey(tab)]
        : answer.choices.length > 0 && !answer.notice && answer.identityKey;
    if (identityKey) acting[key] = identityKey;
  }
  return acting;
};

const defaultSend = async (body: PresenceBody): Promise<void> => {
  await sendJson("PUT", "/api/presence", body);
};

let resend: (() => void) | null = null;

/** Sends the window's presence again now (the event stream reconnected). */
export const resendPresence = (): void => resend?.();

/**
 * Sends the window's open PRs (and the tab identities it names) now, whenever
 * they change, and every 30 seconds; answers the stop. A tab's identity
 * changes with its remembered `tabActing` entry or its cached acting answer,
 * and the window's choice with those answers or the auth answer, so all are
 * watched; with one identity nothing is named, the key never changes, and
 * nothing extra is sent.
 */
export const startPresence = (send: (body: PresenceBody) => Promise<void> = defaultSend) => {
  let seq = 0;
  let last: string | null = null;
  const push = (force: boolean): void => {
    const { tabs, tabActing } = useUi.getState();
    const prs = keysOf(tabs);
    const acting = presenceActingOf(tabs, tabActing);
    // `prs` is sorted, so the entries follow its order.
    const key = acting ? `${prs.join(",")}|${Object.entries(acting).join(",")}` : prs.join(",");
    if (!force && key === last) return;
    last = key;
    seq += 1;
    send({ window: windowId, seq, prs, ...(acting ? { acting } : {}) }).catch(() => {
      // Sent again on the next change, reconnect or resend.
      last = null;
    });
  };
  push(true);
  const unsubscribe = useUi.subscribe((state, previous) => {
    // A tab's identity changing sends after a failed send no more than a
    // landed answer does (below).
    if (state.tabs !== previous.tabs) push(false);
    else if (state.tabActing !== previous.tabActing && last !== null) push(false);
  });
  const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
    // Only a landed answer (a fetch or `setQueryData`): fetches, failures
    // and invalidations change no data. After a failed send an answer sends
    // nothing either: the next tab change, reconnect or resend does, as it
    // did before tab identities.
    if (event.type !== "updated" || event.action.type !== "success" || last === null) return;
    const area = keyArea(event.query.queryKey);
    if (area === "acting" || area === "hosts") push(false);
  });
  const timer = setInterval(() => push(true), RESEND_MS);
  resend = () => push(true);
  return (): void => {
    unsubscribe();
    unsubscribeCache();
    clearInterval(timer);
    resend = null;
  };
};
