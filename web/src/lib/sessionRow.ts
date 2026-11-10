import type { PrActivityEvent, PrActivityPayload, PrRefPayload } from "@purr/api-types";

import { prTabKey } from "../store.ts";
import {
  dotKind,
  tabActivity,
  unseenEvents,
  type DotKind,
  type LastSeenMark,
  type TabActivity,
} from "./activity.ts";

export const sessionLabel = ({ repo, number }: PrRefPayload): string => `${repo}#${number}`;

export const sessionTitle = ({ owner, repo, number }: PrRefPayload): string =>
  `${owner}/${repo}#${number}`;

export const sessionAriaLabel = (
  ref: PrRefPayload,
  title: string | undefined,
  activity: Pick<TabActivity, "showDot" | "unseenCount">,
): string => {
  const named = title ? `${sessionTitle(ref)} — ${title}` : sessionTitle(ref);
  if (!activity.showDot) return named;
  return activity.unseenCount > 0 ? `${named} · ${activity.unseenCount} new` : `${named} · new`;
};

export const unseenSessionCount = (
  tabs: readonly PrRefPayload[],
  activity: Record<string, PrActivityPayload> | undefined | null,
  lastSeen: Record<string, LastSeenMark | undefined> | undefined | null,
  viewerLogin: string | null | undefined,
): number => {
  let count = 0;
  for (const tab of tabs) {
    const key = prTabKey(tab);
    const payload = activity?.[key];
    const mark = lastSeen?.[key];
    const act = tabActivity(payload, mark, viewerLogin);
    if (act.showDot) {
      count++;
    }
  }
  return count;
};

/**
 * The Open sessions row's "since you last looked" line: the single most
 * important unseen change, in a few words, plus how many more there are.
 * Built on `tabActivity`'s own unseen decision (same events, same priority
 * as the tab dot), so the row and the dot can never disagree; the full
 * list stays in `tabActivity(...).tooltipLines` for the row's tooltip.
 * Null when nothing is unseen.
 */
export interface SessionSince {
  kind: DotKind;
  text: string;
  /** Unseen events beyond the one `text` names. */
  more: number;
}

const stateText = (from: string, to: string): string => {
  if (to === "MERGED") return "merged";
  if (to === "CLOSED") return "closed";
  if (from === "CLOSED" && to === "OPEN") return "reopened";
  if (to === "ready") return "ready for review";
  if (to === "draft") return "back to draft";
  return "state changed";
};

const eventText = (event: PrActivityEvent, sameKind: number): string => {
  switch (event.type) {
    case "state":
      return stateText(event.from, event.to);
    case "review": {
      const actor = event.login ?? "someone";
      if (event.state === "CHANGES_REQUESTED") return `${actor} requested changes`;
      if (event.state === "APPROVED") return `${actor} approved`;
      if (event.state === "COMMENTED") return `${actor} commented`;
      return "review dismissed";
    }
    case "review_requested":
      return "review requested";
    case "checks":
      switch (event.to) {
        case "success":
          return "checks passing";
        case "failure":
          return "checks failing";
        case "running":
          return "checks running";
        case "none":
          return "no checks";
      }
    case "commits":
      return sameKind > 1 ? `${sameKind} pushes` : "new commits";
    default:
      return "updated";
  }
};

export const sessionSince = (
  payload: PrActivityPayload | undefined,
  mark: LastSeenMark | undefined,
  viewerLogin: string | null | undefined,
): SessionSince | null => {
  const act = tabActivity(payload, mark, viewerLogin ?? null);
  if (!act.showDot || act.kind === null || payload === undefined) return null;
  const unseen = unseenEvents(payload, mark);
  // The fallback (dot lit with no logged events, e.g. after a server restart)
  // has nothing more specific to say than that.
  if (unseen.length === 0) return { kind: act.kind, text: "updated", more: 0 };
  const lead = unseen.find((event) => dotKind([event], viewerLogin ?? null) === act.kind);
  if (lead === undefined) return { kind: act.kind, text: "updated", more: unseen.length - 1 };
  const sameKind =
    lead.type === "commits" ? unseen.filter((event) => event.type === "commits").length : 1;
  return { kind: act.kind, text: eventText(lead, sameKind), more: unseen.length - sameKind };
};
