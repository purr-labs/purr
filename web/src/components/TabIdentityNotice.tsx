// The tab's identity notice (spec §7, §8.2): "This tab acts as @octocat. None
// of your identities is involved in this PR." for a guess routing made, or
// "@hubot is no longer signed in to purr. This tab now acts as @octocat, …"
// for a tab the server re-routed because its identity was removed or became
// unusable. The server decides the reason (`notice.reason`); this file only
// words it. The acting answer carries the notice until the user answers it:
// Keep (`PUT …/acting` with the bound id) clears it, Always use … also
// remembers the identity for the repo or its owner, Switch to … moves the
// tab. Shown under the toolbar, with the source banner's anatomy
// (`IdentityConfirmBanner`), and only when the tab has another identity to
// switch to: with one identity nothing appears.
//
// `SwitchIdentityAction` is the one "Switch to …" control: a button for one
// choice, a menu for several. The notice and the re-route question share it.
// `OpenAsChoices` offers the PR error view's "Open as @x" for a PR the tab's
// identity cannot see.
import { useState, type ReactNode } from "react";
import type {
  ActingChoice,
  PrActingPayload,
  PrRefPayload,
  RememberedPayload,
  RememberScope,
  TabNoticePayload,
} from "@purr/api-types";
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
  type ActingWithChoices,
  useActing,
  useIdentityChoicesSeen,
  useSwitchActing,
} from "../queries/acting.ts";
import { prKey } from "../queries/keys.ts";
import { dismissDiscoveryHint, toast, useUi } from "../store.ts";
import { GitHubMark } from "./icons/GitHubMark.tsx";
import {
  identityBannerActionsClass,
  identityBannerClass,
  identityLabelLoginClass,
} from "./identityNoticeStyles.ts";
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

/** A menu item's label naming a repo or owner: one line, the full name as its title. */
const menuPlaceClass = css({
  display: "block",
  maxWidth: "[320px]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

/**
 * How far a remembered choice reaches, as the notice, the question and the
 * chip name it: "owner/repo", or "everything under owner". Presentation only:
 * the server owns the keys and their precedence.
 */
export const rememberScopeLabel = (pr: PrRefPayload, scope: RememberScope): string =>
  scope === "repo" ? `${pr.owner}/${pr.repo}` : `everything under ${pr.owner}`;

/**
 * Tells the user when a Keep or switch landed but the scope asked for was not
 * remembered (`rememberRefused`: a newer or unreadable choices file).
 */
export const toastIfRememberRefused = (
  pr: PrRefPayload,
  answer: PrActingPayload,
  scope: RememberScope | undefined,
): void => {
  if (answer.rememberRefused !== true || scope === undefined || answer.login === null) return;
  toast(
    `Couldn't remember @${answer.login} for ${rememberScopeLabel(pr, scope)}. Only this tab acts as @${answer.login}.`,
  );
};

/** Why the tab acts as its identity, after "This tab acts as @L" or "This tab now acts as @L". */
const reasonTail = (
  pr: PrRefPayload,
  reason: TabNoticePayload["reason"],
  remembered: RememberedPayload | null,
): ReactNode => {
  switch (reason) {
    case "write-access":
      return (
        <>
          , which can write to <span className={loginClass}>{rememberScopeLabel(pr, "repo")}</span>.
        </>
      );
    case "remembered":
      return (
        <>
          , remembered for{" "}
          <span className={loginClass}>{rememberScopeLabel(pr, remembered?.scope ?? "repo")}</span>.
        </>
      );
    case "involved":
      return ", which is involved in this PR.";
    case "reach":
      return ", the only identity purr could confirm can see this PR.";
    case "tied":
      return ". Another of your identities is just as involved in this PR.";
    case "unchecked":
      return ". purr couldn't check which identity fits this PR.";
    case "default":
    default:
      return ". None of your signed-in identities is involved in this PR.";
  }
};

/**
 * The notice's sentence, shared by the banner and the first-write question:
 * who the tab acts as, the identity it was moved from (a re-route), and why.
 */
export const IdentityNoticeText = ({
  pr,
  acting,
  notice,
}: {
  pr: PrRefPayload;
  acting: ActingWithChoices;
  notice: TabNoticePayload;
}): ReactNode => (
  <>
    {notice.from === null ? (
      <>
        This tab acts as <span className={loginClass}>@{acting.login}</span>
      </>
    ) : (
      <>
        <span className={loginClass}>
          {notice.from.login === null ? "This tab's identity" : `@${notice.from.login}`}
        </span>{" "}
        is no longer signed in to purr. This tab now acts as{" "}
        <span className={loginClass}>@{acting.login}</span>
      </>
    )}
    {reasonTail(pr, notice.reason, acting.remembered ?? null)}
  </>
);

/**
 * "Always use" (with a chevron), opening "for repo" and "for everything under
 * owner": Keep, remembered at that scope. A scope that already remembers @L
 * (`remembered`) is not offered again.
 */
const AlwaysUseAction = ({
  pr,
  scopes,
  busy,
  disabled,
  onChoose,
}: {
  pr: PrRefPayload;
  scopes: readonly RememberScope[];
  busy: boolean;
  disabled: boolean;
  onChoose: (scope: RememberScope) => void;
}): ReactNode => (
  <MenuRoot>
    <MenuTrigger
      render={<Button size="sm" variant="ghost" disabled={disabled} />}
      data-identity-always=""
    >
      <ButtonProgress busy={busy} idleLabel="Always use" busyLabel="Remembering…" />
      <span className={caretClass}>
        <ChevronDown size={12} aria-hidden="true" />
      </span>
    </MenuTrigger>
    <MenuPortal>
      <MenuPositioner side="bottom" align="end" sideOffset={4} className={menuLayerClass}>
        <MenuPopup tone="pop" className={menuPopupClass} data-identity-always-menu="">
          {scopes.map((scope) => {
            const text = scope === "repo" ? `for ${pr.repo}` : `for everything under ${pr.owner}`;
            const title = scope === "repo" ? `${pr.owner}/${pr.repo}` : text;
            return (
              <MenuItem
                key={scope}
                label={
                  <span className={menuPlaceClass} title={title}>
                    {text}
                  </span>
                }
                onClick={() => onChoose(scope)}
              />
            );
          })}
        </MenuPopup>
      </MenuPositioner>
    </MenuPortal>
  </MenuRoot>
);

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
    const busy = busyUserId === only.userId;
    const label = `Switch to @${only.login}`;
    return (
      <Button
        size={size}
        variant={variant}
        disabled={disabled || busyUserId !== null}
        title={label}
        aria-label={busy ? undefined : label}
        onClick={() => onChoose(only.userId)}
      >
        <ButtonProgress
          busy={busy}
          idleLabel={
            <span>
              Switch to{" "}
              <span data-identity-label-login="" className={identityLabelLoginClass}>
                @{only.login}
              </span>
            </span>
          }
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

/** What runs: a switch to (or Keep of) `userId`, remembered at `remember` when set. */
interface Choosing {
  userId: string;
  remember: RememberScope | undefined;
}

/** Runs the PR's switch to `userId`, naming the target (and its scope) while it runs. */
const useChoose = (pr: PrRefPayload, failure: string) => {
  const switchActing = useSwitchActing(pr);
  const [choosing, setChoosing] = useState<Choosing | null>(null);
  const choose = (userId: string, remember?: RememberScope): void => {
    setChoosing({ userId, remember });
    switchActing
      .mutateAsync({ userId, remember })
      .then((answer) => toastIfRememberRefused(pr, answer, remember))
      .catch((error: unknown) => failureToast(failure, error))
      .finally(() => setChoosing(null));
  };
  return { busyUserId: choosing?.userId ?? null, choosing, choose };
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
  const { busyUserId, choosing, choose } = useChoose(pr, "Couldn't change this tab's identity");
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
  const keeping = choosing !== null && choosing.userId === userId;
  const keepBusy = keeping && choosing.remember === undefined;
  const keepLabel = `Keep @${login}`;
  const remembered = withChoices.remembered ?? null;
  const scopes = (["repo", "owner"] as const).filter(
    (scope) => remembered === null || remembered.userId !== userId || remembered.scope !== scope,
  );

  return (
    <div role="status" data-tab-identity-notice="" className={identityBannerClass}>
      <Text as="span" size="caption">
        <IdentityNoticeText pr={pr} acting={withChoices} notice={notice} />
      </Text>
      <div className={identityBannerActionsClass}>
        <Button
          size="sm"
          disabled={busyUserId !== null}
          title={keepLabel}
          aria-label={keepBusy ? undefined : keepLabel}
          onClick={() => choose(userId)}
        >
          <ButtonProgress
            busy={keepBusy}
            idleLabel={
              <span>
                Keep{" "}
                <span data-identity-label-login="" className={identityLabelLoginClass}>
                  @{login}
                </span>
              </span>
            }
            busyLabel="Keeping…"
          />
        </Button>
        {notice.reason !== "remembered" && scopes.length > 0 && (
          <AlwaysUseAction
            pr={pr}
            scopes={scopes}
            busy={keeping && choosing.remember !== undefined}
            disabled={busyUserId !== null}
            onChoose={(scope) => choose(userId, scope)}
          />
        )}
        <SwitchIdentityAction
          choices={choices}
          busyUserId={keeping ? null : busyUserId}
          disabled={keeping}
          size="sm"
          variant="ghost"
          onChoose={(choice) => choose(choice)}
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
