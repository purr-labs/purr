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

import { post } from "../api.ts";
import { failureToast } from "../actions.ts";
import { Button } from "../ui/Button/Button.tsx";
import { Sheet, SheetHead } from "../ui/Sheet/Sheet.tsx";
import styles from "./SettingsModal.module.css";
import { usageQuery, useUsage } from "../queries/usage.ts";
import { isUsagePayload } from "./SettingsPrivacy.tsx";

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
    >
      <SheetHead
        title={<h2 id={titleId}>Usage data</h2>}
        className={styles["settings-dialog-header"]}
      />
      <section className={styles["settings-section"]}>
        {/* The served text, not a copy: src/usage.ts owns the disclosure and
            its version, and the same words go to stderr for CLI users. Two
            copies of a legal notice is the one drift you cannot afford. */}
        <p>{data?.notice}</p>
        <p className={styles["settings-hint"]}>
          You can change this at any time in Settings → Privacy, or with{" "}
          <code>purr telemetry off</code>.{" "}
          <a href={data?.privacyUrl} target="_blank" rel="noreferrer">
            Details
          </a>
        </p>
      </section>
      <div className="btn-row">
        <Button ref={declineRef} onClick={() => answer(true)}>
          Don't send
        </Button>
        <Button variant="primary" onClick={() => answer(false)}>
          OK
        </Button>
      </div>
    </Sheet>
  );
};
