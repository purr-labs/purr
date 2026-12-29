// Where purr offers the demo: the changes the server's local providers advertise with a tour
// (`LaunchPayload.localChanges`), one per demo scenario in the server's order, opened like any
// change, by the ref the server gave (`openTourChange`: one replaced since is followed to the
// change offered now for the same scenario, `useTourFollow`). One click opens the first offered
// (TypeScript); a caret beside it offers the others by language.

import type { ReactNode } from "react";
import type { LaunchPayload, LocalChangeOfferPayload } from "@purr/api-types";
import { ChevronDown, FlaskConical, X } from "lucide-react";
import { css } from "styled-system/css";

import { Badge, Button, IconButton, Menu, Text, type ButtonVariant } from "@/ui";
import { TOUR_STEP_IDS, tourStepsOf } from "../lib/demoTour.ts";
import { useLaunch } from "../queries/launch.ts";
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
  // Below this the copy would squeeze into a column beside the actions: they wrap below it.
  flex: "[1 1 320px]",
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
  // On a narrow sign-in card the copy keeps a readable measure and the button wraps below it.
  flex: "[1 1 200px]",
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

const launchClass = css({
  display: "inline-flex",
  alignItems: "stretch",
});

const footerClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "3",
  paddingTop: "4",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline",
});

const languageLayerClass = css({
  zIndex: "popoverLayer",
});

const languageMenuClass = css({
  minWidth: "[188px]",
  fontSize: "caption",
});

const progressClass = css({
  fontVariantNumeric: "tabular-nums",
});

const tourOffersOf = ({ localChanges }: LaunchPayload): readonly LocalChangeOfferPayload[] =>
  localChanges.filter((offer) => offer.tour);

/** The changes the server offers with a tour, in its order, once it has said them. */
const useTourOffers = (): readonly LocalChangeOfferPayload[] =>
  useLaunch(tourOffersOf).data ?? NO_OFFERS;

const NO_OFFERS: readonly LocalChangeOfferPayload[] = [];

const NO_STEPS: readonly never[] = [];

/** The demo scenario `offer` opens, as the server names it, or null for a tour that names none. */
const scenarioOf = (offer: LocalChangeOfferPayload): string | null => offer.scenario?.id ?? null;

/** How many of the tour's steps the user has done on the change `offer` opens. */
const useStepsDone = (offer: LocalChangeOfferPayload | undefined): number => {
  const scenario = offer === undefined ? null : scenarioOf(offer);
  const change = offer?.ref.locator ?? null;
  return useUi(
    (state) =>
      (scenario === null || change === null ? NO_STEPS : tourStepsOf(state, scenario, change))
        .length,
  );
};

const open = (offer: LocalChangeOfferPayload): void => {
  openTourChange(offer.ref, true, scenarioOf(offer));
};

/** "TypeScript, Python, Go or Rust": the offered languages, when there is a choice of them. */
const languagesOf = (offers: readonly LocalChangeOfferPayload[]): string | null => {
  const languages = offers.flatMap((offer) =>
    offer.scenario === undefined ? [] : [offer.scenario.language],
  );
  return languages.length < 2
    ? null
    : new Intl.ListFormat("en", { type: "disjunction" }).format(languages);
};

/** One language's row in the caret's menu, with the tour steps done in it so far. */
const LanguageItem = ({ offer }: { offer: LocalChangeOfferPayload }): ReactNode => {
  const done = useStepsDone(offer);
  const language = offer.scenario?.language ?? offer.title;
  return (
    <Menu.Item
      data-demo-language={scenarioOf(offer) ?? ""}
      aria-label={
        done > 0 ? `${language}, ${done} of ${TOUR_STEP_IDS.length} tour steps done` : undefined
      }
      label={language}
      shortcut={
        done > 0 ? (
          <span className={progressClass} aria-hidden="true">
            {done} / {TOUR_STEP_IDS.length}
          </span>
        ) : undefined
      }
      onClick={() => open(offer)}
    />
  );
};

/**
 * Opens the first offered demo in one click, and, when the server offers more than one, the
 * others through a caret beside it, by language.
 */
const DemoLaunch = ({
  offers,
  label,
  variant,
  place,
}: {
  offers: readonly LocalChangeOfferPayload[];
  label: ReactNode;
  variant: ButtonVariant;
  place: "landing" | "signin";
}): ReactNode => {
  const [first] = offers;
  if (first === undefined) return null;
  const choice = offers.length > 1;
  return (
    <div className={launchClass} data-demo-launch={place}>
      <Button
        size="sm"
        variant={variant}
        shape={choice ? "joinStart" : "default"}
        data-open-demo={place}
        onClick={() => open(first)}
      >
        {label}
      </Button>
      {choice && (
        <Menu.Root modal={false}>
          <Menu.Trigger
            render={<Button size="sm" variant={variant} shape="joinEnd" icon />}
            aria-label="Choose the demo's language"
            data-demo-languages={place}
          >
            <ChevronDown size={14} aria-hidden="true" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner
              side="bottom"
              align="end"
              sideOffset={4}
              className={languageLayerClass}
            >
              <Menu.Popup role="menu" className={languageMenuClass}>
                <Menu.Group>
                  <Menu.GroupLabel>Try the demo in</Menu.GroupLabel>
                  {offers.map((offer) => (
                    <LanguageItem key={offer.ref.locator} offer={offer} />
                  ))}
                </Menu.Group>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      )}
    </div>
  );
};

/** The dashboard's offer of the demo: hidden once dismissed, or while every offered demo is open. */
export const DemoOfferBanner = (): ReactNode => {
  const offers = useTourOffers();
  const dismissed = useUi((state) => state.tourOfferDismissed);
  const allOpen = useUi((state) =>
    offers.every((offer) => state.tabs.some((tab) => tab.locator === offer.ref.locator)),
  );
  const [first] = offers;
  const doneCount = useStepsDone(first);
  if (first === undefined || dismissed || allOpen) return null;
  const allDone = doneCount === TOUR_STEP_IDS.length;
  const languages = languagesOf(offers);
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
            {first.title}: three commits to review, a new version to compare, moved code, open
            threads and a merge{languages === null ? "" : `, in ${languages}`}. It lives on this
            machine and nothing reaches GitHub.
          </Text>
        </div>
      </div>
      <div className={actionsClass}>
        <DemoLaunch
          offers={offers}
          place="landing"
          variant={allDone ? "default" : "primary"}
          label={doneCount === 0 ? "Try the demo" : "Open the demo"}
        />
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
  const offers = useTourOffers();
  if (offers.length === 0) return null;
  const languages = languagesOf(offers);
  return (
    <div className={footerClass} data-signin-demo="">
      <div className={copyClass}>
        <Text size="caption" weight="semibold">
          New to purr?
        </Text>
        <Text size="caption" tone="muted">
          Try it on a demo change first{languages === null ? "" : `, in ${languages}`}. It needs no
          GitHub account.
        </Text>
      </div>
      <DemoLaunch
        offers={offers}
        place="signin"
        variant="default"
        label={
          <>
            <FlaskConical size={13} aria-hidden="true" />
            Try the demo
          </>
        }
      />
    </div>
  );
};
