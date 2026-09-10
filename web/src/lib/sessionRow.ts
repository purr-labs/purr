import type { PrActivityPayload, PrRefPayload } from "@purr/api-types";

import { prTabKey } from "../store.ts";
import { tabActivity, type LastSeenMark, type TabActivity } from "./activity.ts";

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
