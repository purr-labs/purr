// Where purr offers the demo: the changes the server's local providers advertise with a tour
// (`BootPayload.localChanges`), opened like any change, by the ref the server gave
// (`openTourChange`: one replaced since is followed to the change offered now, `useTourFollow`).

import type { ReactNode } from "react";
import type { LocalChangeOfferPayload } from "@purr/api-types";
import { FlaskConical, X } from "lucide-react";
import { css } from "styled-system/css";

import { Badge, Button, IconButton, Text } from "@/ui";
import { TOUR_STEP_IDS } from "../lib/demoTour.ts";
import { useBoot } from "../queries/boot.ts";
import { dismissTourOffer, useUi } from "../store.ts";
import { openTourChange } from "../tourChange.ts";

const bannerClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "4",
  flexWrap: "wrap",
  paddingBlock: "3.5",
  paddingInline: "4.5",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- separates the offer from the session list below it
  marginBottom: "5",
  borderRadius: "card",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  background: "[color-mix(in srgb, {colors.primary} 6%, {colors.bg.sunken})]",
});

const leadClass = css({
  display: "flex",
  alignItems: "flex-start",
  gap: "3",
  minWidth: "[0]",
  flex: "[1]",
});

const iconClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: "[26px]",
  height: "[26px]",
  borderRadius: "control",
  background: "control.bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  color: "accent",
  flex: "none",
});

const copyClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  minWidth: "[0]",
});

const titleRowClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  flexWrap: "wrap",
});

const actionsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  flex: "none",
});

const footerClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "3",
  paddingTop: "4",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline",
});

/** The first change the server offers with a tour, once boot has answered. */
const useTourOffer = (): LocalChangeOfferPayload | null =>
  useBoot(true).data?.localChanges.find((offer) => offer.tour) ?? null;

/** The dashboard's offer of the demo: hidden once dismissed, or while its tab is open. */
export const DemoOfferBanner = (): ReactNode => {
  const offer = useTourOffer();
  const dismissed = useUi((state) => state.tourOfferDismissed);
  const doneCount = useUi((state) => state.tourSteps.length);
  const open = useUi((state) => state.tabs.some((tab) => tab.locator === offer?.ref.locator));
  if (offer === null || dismissed || open) return null;
  const allDone = doneCount === TOUR_STEP_IDS.length;
  return (
    <section data-demo-offer="" className={bannerClass} aria-label="Demo">
      <div className={leadClass}>
        <span className={iconClass} aria-hidden="true">
          <FlaskConical size={14} />
        </span>
        <div className={copyClass}>
          <div className={titleRowClass}>
            <Text size="body" weight="semibold">
              New to purr? Try it on a demo change
            </Text>
            {doneCount > 0 && (
              <Badge size="sm" tone={allDone ? "success" : "neutral"}>
                {doneCount} / {TOUR_STEP_IDS.length} done
              </Badge>
            )}
          </div>
          <Text size="caption" tone="muted">
            {offer.title}: three commits to review, a new version to compare, moved code, open
            threads and a merge. It lives on this machine and nothing reaches GitHub.
          </Text>
        </div>
      </div>
      <div className={actionsClass}>
        <Button
          size="sm"
          variant={allDone ? "default" : "primary"}
          data-open-demo="landing"
          onClick={() => openTourChange(offer.ref, true)}
        >
          {doneCount === 0 ? "Try the demo" : "Open the demo"}
        </Button>
        <IconButton
          variant="ghost"
          size="sm"
          icon={<X size={14} aria-hidden="true" />}
          aria-label="Dismiss the demo offer"
          onClick={dismissTourOffer}
        />
      </div>
    </section>
  );
};

/** The sign-in screen's offer of the demo, which needs no account. */
export const DemoOfferFooter = (): ReactNode => {
  const offer = useTourOffer();
  if (offer === null) return null;
  return (
    <div className={footerClass} data-signin-demo="">
      <div className={copyClass}>
        <Text size="caption" weight="semibold">
          New to purr?
        </Text>
        <Text size="caption" tone="muted">
          Try it on a demo change first. It needs no GitHub account.
        </Text>
      </div>
      <Button size="sm" data-open-demo="signin" onClick={() => openTourChange(offer.ref, true)}>
        <FlaskConical size={13} aria-hidden="true" />
        Try the demo
      </Button>
    </div>
  );
};
