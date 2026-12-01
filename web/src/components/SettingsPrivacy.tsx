// Settings → Privacy: the consent surface for people who never open a
// terminal. `purr` with no arguments opens a browser and the desktop app
// shows no terminal at all, so the CLI's stderr notice would reach the wrong
// half of the audience.
//
// It renders the literal payload rather than describing it, for the same
// reason `purr telemetry` prints it: "go look" beats "trust me".
import { type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { UsagePayload } from "@purr/api-types";
import { css } from "styled-system/css";

import { Flex, Segmented, Stack, Text } from "@/ui";
import { send } from "../api.ts";
import { failureToast } from "../actions.ts";
import { relativeTime } from "../lib/time.ts";
import { usageQuery, useUsage } from "../queries/usage.ts";
import { LoadingLine } from "./Spinner.tsx";

const sectionTitleClass = css({
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text.muted",
});

const loadingCaptionClass = css({
  fontSize: "caption",
});

const linkClass = css({
  color: "accent",
});

const payloadPreClass = css({
  fontFamily: "mono",
  fontSize: "caption",
  color: "text.muted",
  whiteSpace: "pre",
});

/**
 * The desktop app self-updates, so a newer web bundle can briefly run against
 * an older sidecar that has no `/api/usage` at all. Treat anything that is
 * not recognisably a UsagePayload as "not available" rather than reaching
 * into it — a telemetry panel must never be the thing that breaks Settings.
 */
export const isUsagePayload = (value: unknown): value is UsagePayload => {
  if (typeof value !== "object" || value === null) return false;
  if (!("effective" in value) || !("payload" in value) || !("disclosureVersion" in value)) {
    return false;
  }
  const { effective } = value;
  return typeof effective === "object" && effective !== null && "off" in effective;
};

export const SettingsPrivacy = (): ReactNode => {
  const client = useQueryClient();
  const { data, isLoading } = useUsage();

  const setOptOut = (optOut: boolean): void => {
    // A plain Settings change never records a disclosure: this screen is
    // reachable without the first-run notice ever having been displayed.
    void send<UsagePayload>("PUT", "/api/usage", { optOut })
      .then(() => client.invalidateQueries({ queryKey: usageQuery().queryKey, exact: true }))
      .catch((error: unknown) => failureToast("Couldn't change the usage setting", error));
  };

  if (isLoading || !isUsagePayload(data)) {
    return (
      <Stack gap="4">
        <div role="heading" aria-level={3} className={sectionTitleClass}>
          Privacy
        </div>
        <LoadingLine text="Loading…" inline className={loadingCaptionClass} />
      </Stack>
    );
  }

  const sending = !data.effective.off;
  return (
    <Stack gap="4">
      <div role="heading" aria-level={3} className={sectionTitleClass}>
        Privacy
      </div>
      <Flex>
        <Segmented
          aria-label="Usage data"
          itemRole="button"
          value={sending ? "send" : "dont-send"}
          onValueChange={(value) => setOptOut(value === "dont-send")}
          options={[
            { value: "send", label: "Send" },
            { value: "dont-send", label: "Don't send" },
          ]}
        />
      </Flex>
      <Text as="div" size="caption" tone="muted">
        {/* The reason matters: a GUI launch inherits no shell environment, so
            without it someone fights a toggle that cannot beat DO_NOT_TRACK. */}
        {data.effective.reason ?? "Usage data is being sent."}
      </Text>
      <Text as="div" size="caption" tone="muted">
        {data.endpoint === ""
          ? "No usage endpoint is configured, so nothing is being sent."
          : "Sent once a day, and when you add an account or switch servers. Never repo names, PR contents, diffs or file paths."}{" "}
        <a href="/legal/PRIVACY.md" target="_blank" rel="noreferrer" className={linkClass}>
          What this means
        </a>
      </Text>
      <Text as="div" size="caption" tone="muted">
        Install ID:{" "}
        <Text as="code" size="caption" tone="muted" mono>
          {data.installId ?? "not assigned yet"}
        </Text>
        {" · "}
        {/* "attempted", never "sent": the stamp is written before the request. */}
        last attempted: {data.lastAttemptAt ? relativeTime(data.lastAttemptAt) : "never"}
      </Text>
      <div className={payloadPreClass}>{JSON.stringify(data.payload, null, 2)}</div>
    </Stack>
  );
};
