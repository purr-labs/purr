// "@hubot is no longer signed in to purr. This tab now acts as @octocat."
// (spec §8.2). The server re-routes a tab whose identity was removed or
// became unusable, and its acting answer carries the notice until the user
// answers it: Keep (`PUT …/acting` with the bound id) clears it, Switch to …
// moves the tab. Shown under the toolbar, with the source banner's anatomy
// (`IdentityConfirmBanner`), and only when the tab has another identity to
// switch to: with one identity nothing appears.
//
// `SwitchIdentityAction` is the one "Switch to …" control: a button for one
// choice, a menu for several. The notice and the re-route question share it.
// `OpenAsChoices` offers the PR error view's "Open as @x" for a PR the tab's
// identity cannot see.
import { useState, type ReactNode } from "react";
import type { ActingChoice, PrActingPayload, PrRefPayload } from "@purr/api-types";
import { ChevronDown, X } from "lucide-react";
import { css } from "styled-system/css";

import {
  Button,
  Flex,
  IconButton,
  MenuItem,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRoot,
  MenuTrigger,
  Text,
  type ButtonSize,
  type ButtonVariant,
} from "@/ui";
import { failureToast } from "../actions.ts";
import { ApiError } from "../api.ts";
import { DISCOVERY_HINTS, shouldShowTabIdentityHint } from "../lib/discovery.ts";
import {
  hasIdentityChoices,
  useActing,
  useIdentityChoicesSeen,
  useSwitchActing,
} from "../queries/acting.ts";
import { prKey } from "../queries/keys.ts";
import { dismissDiscoveryHint, useUi } from "../store.ts";
import { GitHubMark } from "./icons/GitHubMark.tsx";
import { identityBannerActionsClass, identityBannerClass } from "./identityNoticeStyles.ts";
import { ButtonProgress } from "./Spinner.tsx";

const menuLayerClass = css({
  zIndex: "popoverLayer",
});

const menuPopupClass = css({
  minWidth: "[180px]",
  maxWidth: "[360px]",
});

const caretClass = css({
  flex: "none",
  display: "inline-flex",
});

const loginClass = css({
  overflowWrap: "anywhere",
});

interface SwitchIdentityActionProps {
  choices: readonly ActingChoice[];
  /** The choice being switched to, while its switch runs. */
  busyUserId: string | null;
  disabled?: boolean;
  size?: ButtonSize;
  variant?: ButtonVariant;
  onChoose: (userId: string) => void;
}

/** "Switch to @x" for one choice; "Switch to" (with a chevron) opening a menu of them for several. */
export const SwitchIdentityAction = ({
  choices,
  busyUserId,
  disabled = false,
  size = "md",
  variant = "default",
  onChoose,
}: SwitchIdentityActionProps): ReactNode => {
  const [only] = choices;
  if (only === undefined) return null;
  if (choices.length === 1) {
    return (
      <Button
        size={size}
        variant={variant}
        disabled={disabled || busyUserId !== null}
        onClick={() => onChoose(only.userId)}
      >
        <ButtonProgress
          busy={busyUserId === only.userId}
          idleLabel={`Switch to @${only.login}`}
          busyLabel="Switching…"
        />
      </Button>
    );
  }
  const busy = busyUserId !== null && choices.some((choice) => choice.userId === busyUserId);
  return (
    <MenuRoot>
      <MenuTrigger
        render={<Button size={size} variant={variant} disabled={disabled || busyUserId !== null} />}
        data-identity-switch=""
      >
        <ButtonProgress busy={busy} idleLabel="Switch to" busyLabel="Switching…" />
        <span className={caretClass}>
          <ChevronDown size={12} aria-hidden="true" />
        </span>
      </MenuTrigger>
      <MenuPortal>
        <MenuPositioner side="bottom" align="end" sideOffset={4} className={menuLayerClass}>
          <MenuPopup tone="pop" className={menuPopupClass}>
            {choices.map((choice) => (
              <MenuItem
                key={choice.userId}
                icon={<GitHubMark size={12} />}
                label={`@${choice.login}`}
                onClick={() => onChoose(choice.userId)}
              />
            ))}
          </MenuPopup>
        </MenuPositioner>
      </MenuPortal>
    </MenuRoot>
  );
};

/** Runs the PR's switch to `userId`, naming the target while it runs. */
const useChoose = (pr: PrRefPayload, failure: string) => {
  const switchActing = useSwitchActing(pr);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const choose = (userId: string): void => {
    setBusyUserId(userId);
    switchActing
      .mutateAsync(userId)
      .catch((error: unknown) => failureToast(failure, error))
      .finally(() => setBusyUserId(null));
  };
  return { busyUserId, choose };
};

const NoticeBanner = ({
  pr,
  acting,
  openAsShown,
}: {
  pr: PrRefPayload;
  acting: PrActingPayload | undefined;
  openAsShown: boolean;
}): ReactNode => {
  const { busyUserId, choose } = useChoose(pr, "Couldn't change this tab's identity");
  const showDiscoveryHints = useUi((state) => state.showDiscoveryHints);
  const dismissedHints = useUi((state) => state.dismissedHints);
  const withChoices = hasIdentityChoices(acting) ? acting : null;
  // Another identity offered in place (this notice, the error view's "Open
  // as") holds the chip hint back for the rest of this mount: answering the
  // offer must not swap its banner, or the error view, for the tip.
  const offering = withChoices !== null && (withChoices.notice !== null || openAsShown);
  const [offered, setOffered] = useState(false);
  if (offering && !offered) setOffered(true);
  // Once on screen the hint stays until its own dismiss button or the next
  // mount (another tab, a relaunch), even after the chip menu retires it: the
  // banner sits above the diff, and collapsing it under the reader would move
  // the diff by its height.
  const [hintShown, setHintShown] = useState(false);
  const hint =
    withChoices !== null &&
    !offering &&
    !offered &&
    ((hintShown && showDiscoveryHints) ||
      shouldShowTabIdentityHint({ hasChoices: true, dismissedHints, showDiscoveryHints }));
  if (hint !== hintShown) setHintShown(hint);
  if (withChoices === null) return null;

  if (hint) {
    const tip = DISCOVERY_HINTS["tab-identity"];
    return (
      <div role="status" data-discovery-hint="tab-identity" className={identityBannerClass}>
        <Text as="span" size="caption">
          <Text as="strong" size="caption" weight="semibold">
            {tip.title}:
          </Text>{" "}
          {tip.body}
        </Text>
        <div className={identityBannerActionsClass}>
          <IconButton
            variant="ghost"
            size="xs"
            aria-label="Dismiss identity chip tip"
            onClick={() => {
              setHintShown(false);
              dismissDiscoveryHint("tab-identity");
            }}
            icon={<X size={12} aria-hidden="true" />}
          />
        </div>
      </div>
    );
  }
  if (withChoices.notice === null) return null;

  const { userId, login, notice, choices } = withChoices;
  const from = notice.from.login;

  return (
    <div role="status" data-tab-identity-notice="" className={identityBannerClass}>
      <Text as="span" size="caption">
        <span className={loginClass}>{from === null ? "This tab's identity" : `@${from}`}</span> is
        no longer signed in to purr. This tab now acts as{" "}
        <span className={loginClass}>@{login}</span>.
      </Text>
      <div className={identityBannerActionsClass}>
        <Button size="sm" disabled={busyUserId !== null} onClick={() => choose(userId)}>
          <ButtonProgress
            busy={busyUserId === userId}
            idleLabel={`Keep @${login}`}
            busyLabel="Keeping…"
          />
        </Button>
        <SwitchIdentityAction
          choices={choices}
          busyUserId={busyUserId === userId ? null : busyUserId}
          disabled={busyUserId === userId}
          size="sm"
          variant="ghost"
          onChoose={choose}
        />
      </div>
    </div>
  );
};

/**
 * The notice's gate: with one identity it reads the acting answer and
 * nothing else, so none of the banner's parts mount (`useIdentityChoicesSeen`).
 */
const Notice = ({ pr, openAsShown }: { pr: PrRefPayload; openAsShown: boolean }): ReactNode => {
  const acting = useActing(pr);
  return useIdentityChoicesSeen(acting) ? (
    <NoticeBanner pr={pr} acting={acting} openAsShown={openAsShown} />
  ) : null;
};

/**
 * The re-route notice of the PR on screen, if it has one and a choice; else
 * the one-time chip hint. `openAsShown`: the PR error view is offering "Open
 * as @x" (`offersOpenAs`).
 */
export const TabIdentityNotice = ({ openAsShown }: { openAsShown: boolean }): ReactNode => {
  const pr = useUi((state) => state.pr);
  return pr ? <Notice key={prKey(pr)} pr={pr} openAsShown={openAsShown} /> : null;
};

/** Whether the PR error view offers "Open as @x" for `error`: a PR the tab's identity cannot see. */
export const offersOpenAs = (error: unknown): boolean =>
  error instanceof ApiError && error.code === "not-found-or-inaccessible";

/**
 * The PR error view's "Open as @x", one per other identity, beside its own
 * action (`children`), for a PR the tab's identity cannot see. Without
 * choices (one identity), or for another error, it is `children` alone.
 */
export const OpenAsChoices = ({
  pr,
  offer,
  children,
}: {
  pr: PrRefPayload;
  /** Whether the error is one another identity might not meet (not found). */
  offer: boolean;
  children: ReactNode;
}): ReactNode => {
  const acting = useActing(pr);
  const { busyUserId, choose } = useChoose(pr, "Couldn't open this PR as another identity");
  const choices = offer ? (acting?.choices ?? []) : [];
  if (choices.length === 0) return children;
  return (
    <Flex align="center" justify="center" wrap="wrap" css={{ gap: "4" }} data-open-as="">
      {choices.map((choice) => (
        <Button
          key={choice.userId}
          variant="primary"
          disabled={busyUserId !== null}
          onClick={() => choose(choice.userId)}
        >
          <ButtonProgress
            busy={busyUserId === choice.userId}
            idleLabel={`Open as @${choice.login}`}
            busyLabel="Opening…"
          />
        </Button>
      ))}
      {children}
    </Flex>
  );
};
