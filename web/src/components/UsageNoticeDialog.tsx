// The first-run usage notice, for the browser and desktop app.
//
// Nothing is sent until this is dismissed: the server only records the
// disclosure on POST /api/usage/notice, and the heartbeat refuses to send
// while the recorded disclosure is older than the current one. That gate is
// why there is no cross-process "a dialog is open" lock anywhere — an
// undismissed dialog already blocks every sender.
import { useId, useRef, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { UsagePayload } from "@purr/api-types";
import { css } from "styled-system/css";

import { Button, Flex, Sheet, SheetHead, Stack, Text } from "@/ui";
import { post } from "../api.ts";
import { failureToast } from "../actions.ts";
import { usageQuery, useUsage } from "../queries/usage.ts";
import { isUsagePayload } from "./SettingsPrivacy.tsx";

const noticeSheetClass = css({
  "&[data-surface='sheet']": {
    paddingInline: "0",
  },
});

const noticeHeadClass = css({
  "[data-surface='sheet'] > &": {
    position: "sticky",
    top: "0",
    paddingInline: "6",
    background: "bg.raised",
    zIndex: "raised",
  },
});

const dialogTitleClass = css({
  fontSize: "body",
  fontWeight: "semibold",
});

const linkClass = css({
  color: "accent",
});

export const UsageNoticeDialog = (): ReactNode => {
  const client = useQueryClient();
  const { data } = useUsage();
  const titleId = useId();
  // Enter on first sight must never opt anyone in.
  const declineRef = useRef<HTMLButtonElement>(null);

  // The server decides; an older sidecar without the field never opens it.
  const due = isUsagePayload(data) && data.noticeDue;

  const answer = (optOut: boolean): void => {
    void post<UsagePayload>("/api/usage/notice", optOut ? { optOut: true } : {})
      .then(() => client.invalidateQueries({ queryKey: usageQuery().queryKey, exact: true }))
      .catch((error: unknown) => failureToast("Couldn't save your choice", error));
  };

  return (
    <Sheet
      open={due}
      // Deliberately inert: neither the backdrop nor Escape dismisses it.
      // The two buttons are the only ways out, because dismissing by
      // accident would record a disclosure the user never read.
      onOpenChange={() => {}}
      dismiss="none"
      trap="manual"
      backdrop
      variant="settings"
      aria-labelledby={titleId}
      aria-modal="true"
      initialFocus={declineRef}
      className={noticeSheetClass}
    >
      <SheetHead
        title={
          <div id={titleId} role="heading" aria-level={2} className={dialogTitleClass}>
            Usage data
          </div>
        }
        className={noticeHeadClass}
      />
      <Stack gap="6" css={{ paddingInline: "6" }}>
        <Stack gap="4">
          {/* The served text, not a copy: src/usage.ts owns the disclosure and
              its version, and the same words go to stderr for CLI users. Two
              copies of a legal notice is the one drift you cannot afford. */}
          <Text as="div">{data?.notice}</Text>
          <Text as="div" size="caption" tone="muted">
            You can change this at any time in Settings → Privacy, or with{" "}
            <Text as="code" size="caption" tone="muted" mono>
              purr telemetry off
            </Text>
            .{" "}
            <a href="/legal/PRIVACY.md" target="_blank" rel="noreferrer" className={linkClass}>
              Details
            </a>
          </Text>
          <Text as="div" size="caption" tone="muted">
            By using purr you agree to its{" "}
            <a href="/legal/EULA.md" target="_blank" rel="noreferrer" className={linkClass}>
              license agreement
            </a>
            .
          </Text>
        </Stack>
        <Flex align="center" justify="flex-end" wrap="wrap" css={{ gap: "4" }}>
          <Button ref={declineRef} onClick={() => answer(true)}>
            Don't send
          </Button>
          <Button variant="primary" onClick={() => answer(false)}>
            OK
          </Button>
        </Flex>
      </Stack>
    </Sheet>
  );
};
