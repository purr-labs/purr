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

import { send } from "../api.ts";
import { failureToast } from "../actions.ts";
import { relativeTime } from "../lib/time.ts";
import { usageQuery, useUsage } from "../queries/usage.ts";
import { LoadingLine } from "./Spinner.tsx";
import styles from "./SettingsModal.module.css";
import { cx } from "../lib/cx.ts";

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
      <section className={styles["settings-section"]}>
        <h3>Privacy</h3>
        <LoadingLine
          text="Loading…"
          className={cx(styles["settings-hint"], "loading-line-inline")}
        />
      </section>
    );
  }

  const sending = !data.effective.off;
  return (
    <section className={styles["settings-section"]}>
      <h3>Privacy</h3>
      <div className={styles["settings-toggle-row"]}>
        <div className="tree-toggle" role="group" aria-label="Usage data">
          <button
            type="button"
            className="tree-toggle-btn btn-toggle"
            aria-pressed={sending}
            onClick={() => setOptOut(false)}
          >
            Send
          </button>
          <button
            type="button"
            className="tree-toggle-btn btn-toggle"
            aria-pressed={!sending}
            onClick={() => setOptOut(true)}
          >
            Don't send
          </button>
        </div>
      </div>
      <p className={styles["settings-hint"]}>
        {/* The reason matters: a GUI launch inherits no shell environment, so
            without it someone fights a toggle that cannot beat DO_NOT_TRACK. */}
        {data.effective.reason ?? "Usage data is being sent."}
      </p>
      <p className={styles["settings-hint"]}>
        {data.endpoint === ""
          ? "No usage endpoint is configured, so nothing is being sent."
          : "Sent once a day, and when you sign in or switch accounts. Never repo names, PR contents, diffs or file paths."}{" "}
        <a href={data.privacyUrl} target="_blank" rel="noreferrer">
          What this means
        </a>
      </p>
      <p className={styles["settings-hint"]}>
        Install ID: <code>{data.installId ?? "not assigned yet"}</code>
        {" · "}
        {/* "attempted", never "sent": the stamp is written before the request. */}
        last attempted: {data.lastAttemptAt ? relativeTime(data.lastAttemptAt) : "never"}
      </p>
      <pre className={styles["settings-hint"]}>{JSON.stringify(data.payload, null, 2)}</pre>
    </section>
  );
};
