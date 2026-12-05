// Multi-identity tab UI and shared helpers (spec §7, §8.2, §12), isolated into
// one lazy `"multi-identity"` async chunk named via `chunkFileNames` in
// `web/vite.config.ts`. `IdentityChip.tsx`, `TabIdentityNotice.tsx`, and
// `IdentityWriteQuestion.tsx` hold only thin synchronous gates (`useActing` /
// `useIdentityChoicesSeen` / `pendingIdentityQuestion`) and load this module
// through `multiIdentityLazy.tsx`, so a single-identity session never fetches,
// parses, or mounts any of these controls.
//
// - `IdentityChipMenu`: controlled switcher (`identityMenuOpenFor`, so the
//   palette's "Switch this tab's identity…" opens it without a DOM query)
//   calling `useSwitchActing`, plus "Forget @x for …" (`useForgetRemembered`)
//   when `acting.remembered` is set. Disabled while the PR has a write in
//   flight: a switch resets the PR's mutations, and a write still posting must
//   not be forgotten.
// - `NoticeBanner` / `OpenAsChoicesInner`: renders the guess or re-route
//   banner under the toolbar (`IdentityConfirmBanner` anatomy; server owns
//   `notice.reason`), where Keep (`PUT …/acting` with the bound id) clears it,
//   Always use remembers for the repo or owner, and `SwitchIdentityAction`
//   (button for one choice, menu for several, shared with the write sheet)
//   moves the tab; otherwise shows the one-time `"tab-identity"` chip hint.
//   Offering a notice or `"Open as @x"` (`OpenAsChoicesInner`) suppresses the
//   hint for that mount so answering never swaps the banner for the tip, and
//   closing the chip menu leaves an already-shown hint in place until remount
//   so the diff never shifts under the reader.
// - `IdentityWriteSheet`: answers a first content write refused with 409
//   `identity-unanswered` (`awaitIdentityAnswer`, one question per PR shared
//   by concurrent writes), with optional Remember scope (`toastIfRememberRefused`
//   when refused): Post as @new keeps the identity and retries once under its
//   original revision; Switch to … switches the tab and discards the write,
//   never re-routing it (AGENTS.md §6); Cancel discards the write.
// - Needs-authorising (PR 4c, spec §7): `IdentityReachActions` (Settings →
//   Identities, under an identity whose reach lists SAML orgs it has not
//   authorized) and `NeedsAuthorisingActions` (the notice banner, for the
//   acting candidates the server names for the PR's owner) pair "Authorize"
//   (the server-built `/orgs/<org>/sso` link, opened in the browser; never a
//   URL made here) with "Check again" (`useRefreshIdentityReach`). The PR
//   error view offers "Authorize @x" before that candidate's "Open as @x",
//   with no Check again: Open as @x is the check.
// - Keychain refusal (PR 4c-2a): a tab whose pinned identity the keychain
//   refused (`acting.keychainRefused`, the server's copy) gets
//   `KeychainRefusedActions` ("Try again", `useKeychainRetry`): in a row of its
//   own above the notice banner, in place of the chip hint, or in the PR
//   error view before "Open as @x" when that view offers it.
// - `IdentityCustomizeForm`: Settings → Identities' label/colour editor. Shown
//   with any number of identities, so this module loads when a Customize
//   popover first opens, never at launch.
// - Failure reporting (`onFailure`) is injected by the thin wrappers in
//   `App-*.js` rather than importing `../actions.ts` here, avoiding the
//   `actions.ts` dependency edge and the ~446 kB shared chunk Rolldown would
//   otherwise split out.
import { Fragment, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  useIsMutating,
  useMutation,
  useMutationState,
  useQueryClient,
} from "@tanstack/react-query";
import {
  DEGRADED_REMOTE_STATUSES,
  IDENTITY_TONES,
  MAX_IDENTITY_LABEL_LENGTH,
  type ActingChoice,
  type ActingNeedsAuthorisingPayload,
  type AuthPayload,
  type BrowseSource,
  type IdentityPayload,
  type IdentityTone,
  type NeedsAuthorisingOrgPayload,
  type PrActingPayload,
  type PrRefPayload,
  type RememberedPayload,
  type RememberScope,
  type TabNoticePayload,
} from "@purr/api-types";
import { ChevronDown, Clock, Pause, TriangleAlert, X } from "lucide-react";
import { css, cva, cx } from "styled-system/css";
import { button } from "styled-system/recipes";

import {
  Button,
  Chip,
  Flex,
  HStack,
  IconButton,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
  Notice,
  Segmented,
  Sheet,
  SheetHead,
  Spacer,
  Stack,
  Text,
  TextInput,
  Toggle,
  Tooltip,
  type ButtonSize,
  type ButtonVariant,
} from "@/ui";
import { DISCOVERY_HINTS, shouldShowTabIdentityHint } from "../lib/discovery.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { isMacDesktopShell } from "../lib/shell.ts";
import { relativeTime } from "../lib/time.ts";
import { BUDGET_FLOOR } from "../lib/useBrowseRefresh.ts";
import { DiscardedResponseError, getAccountRevision, post } from "../api.ts";
import {
  CachedAuthContext,
  useAuthMutation,
  useCachedAuth,
  useKeychainRetry,
  useRefreshIdentityReach,
} from "../queries/auth.ts";
import {
  actingKeychainRefusedOf,
  actingNeedsAuthorisingOf,
  actingSwitchKey,
  hasIdentityChoices,
  pendingWritesFilter,
  rereadActing,
  type ActingWithChoices,
  useActing,
  useForgetRemembered,
  useSwitchActing,
} from "../queries/acting.ts";
import { authKey, browsePrefix, prKey } from "../queries/keys.ts";
import {
  dismissDiscoveryHint,
  openExclusiveModal,
  type PendingIdentityQuestion,
  setIdentityMenuOpenFor,
  settleIdentityAnswer,
  toast,
  useUi,
} from "../store.ts";
import { GitHubMark } from "./icons/GitHubMark.tsx";
import {
  identityBannerActionsClass,
  identityBannerClass,
  identityLabelLoginClass,
  identitySheetClass,
  identitySheetHeadClass,
  identitySheetTitleClass,
} from "./identityNoticeStyles.ts";
import { ButtonProgress } from "./Spinner.tsx";

/**
 * The chip's own button: no chrome of its own, the interactive `<Chip>` inside
 * is the pill. `flex`, not `inline-flex`: a disabled trigger sits in the
 * tooltip's inline-block wrapper, where an inline box would add a baseline
 * gap and move the chip by a pixel.
 */
const triggerClass = css({
  display: "flex",
  alignItems: "center",
  flex: "none",
  minWidth: "[0]",
  paddingBlock: "0",
  paddingInline: "0",
  border: "none",
  borderRadius: "full",
  background: "transparent",
  color: "inherit",
  font: "[inherit]",
  cursor: "pointer",
  "&:focus-visible": {
    outline: "[2px solid {colors.accent}]",
    outlineOffset: "px",
  },
  "&:disabled": {
    cursor: "default",
    opacity: "0.55",
  },
});

/** The capsule's separator (`capsuleMetaClass`'s divider): the chip is its own control. */
const sepClass = css({
  width: "[1px]",
  height: "[12px]",
  background: "hairline",
  flex: "none",
});

/**
 * The login, in full ink, truncated with an ellipsis; it shortens with the
 * capsule's container queries (the same `tb-centre` steps that hide the
 * author and the repo), down to the mark alone at the narrowest step.
 */
const chipLoginClass = css({
  minWidth: "[0]",
  // Narrower than the author's 140px: the PR title keeps the room.
  maxWidth: "[112px]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  // Centred in the 18px pill like the state badge beside it, with room
  // for descenders (the overflow clips the line box).
  lineHeight: "[14px]",
  fontWeight: "medium",
  color: "text",
  "@container tb-centre (max-width: 760px)": {
    maxWidth: "[72px]",
  },
  "@container tb-centre (max-width: 470px)": {
    display: "none",
  },
});

/** The mark takes the chip's muted ink; the login carries the meaning. */
const markClass = css({
  flex: "none",
  display: "inline-flex",
  color: "inherit",
});

const nowrapClass = css({
  whiteSpace: "nowrap",
});

const menuLayerClass = css({
  zIndex: "popoverLayer",
});

const chipMenuPopupClass = css({
  minWidth: "[200px]",
  maxWidth: "[360px]",
});

const noticeMenuPopupClass = css({
  minWidth: "[180px]",
  maxWidth: "[360px]",
});

const menuLoginClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "3",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

/** "Forget @x for owner/repo": one line, at most the popup's width; the full text as its title. */
const forgetLabelClass = css({
  display: "block",
  maxWidth: "[320px]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const caretClass = css({
  flex: "none",
  display: "inline-flex",
});

const noticeLoginClass = css({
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
 * An "Authorize" link: an `<a>` in the button recipe's chrome. The recipe sets
 * no text decoration, so this only takes away the browser's link underline
 * (as `ImageLightbox`'s "Open external" does); it overrides nothing.
 */
const authoriseLinkClass = css({
  textDecoration: "none",
});

/**
 * Logins longer than this are cut with an ellipsis in "Open as @x", as the
 * other identity buttons cut theirs (`identityLabelLoginClass`, 16ch). A
 * shorter login stays plain text: an inline-block login moves the label by a
 * subpixel, and 4a's "Open as @x" must lay out exactly as before.
 */
const OPEN_AS_PLAIN_LOGIN_MAX = 16;

/** How far the answer reaches: this tab only, or remembered for the repo or owner. */
type AnswerScope = "tab" | RememberScope;

/** A scope's label in the Remember control: one line, the full name as its tooltip. */
const scopeLabelClass = css({
  display: "block",
  maxWidth: "[168px]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const rememberRowClass = css({
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  columnGap: "3",
  rowGap: "2",
});

export type { IdentityTone };

/**
 * An identity's dot tone: prefers its server-persisted `color`, falling back to its index
 * mod 6 only when a fixture omits `color`. An id the answer does not list (a removed identity)
 * has no tone and draws no dot.
 */
export const identityToneOf = (
  identityKey: string,
  identities: readonly IdentityPayload[],
): IdentityTone | null => {
  const index = identities.findIndex((identity) => identity.identityKey === identityKey);
  if (index < 0) return null;
  const identity = identities[index];
  if (identity?.color !== undefined) return identity.color;
  return IDENTITY_TONES[index % IDENTITY_TONES.length] ?? null;
};

const labelOf = (identityKey: string, identities: readonly IdentityPayload[]): string | null =>
  identities.find((identity) => identity.identityKey === identityKey)?.label ?? null;

const shortIdentityName = (login: string, label: string | null | undefined): string =>
  label ? label : login;

const fullIdentityName = (login: string, label: string | null | undefined): string =>
  label ? `${label} (@${login})` : `@${login}`;

const menuLoginMutedClass = css({
  color: "text.muted",
  fontSize: "caption",
  fontWeight: "normal",
});

const identityDotRecipe = cva({
  base: {
    display: "inline-block",
    flex: "none",
    width: "[8px]",
    height: "[8px]",
    borderRadius: "full",
  },
  variants: {
    tone: {
      blue: { background: "tabGroup.blue" },
      purple: { background: "tabGroup.purple" },
      teal: { background: "tabGroup.teal" },
      amber: { background: "tabGroup.amber" },
      coral: { background: "tabGroup.coral" },
      pink: { background: "tabGroup.pink" },
    },
  },
});

/** The tone dot shared by the header chip, the tag and the filter's toggles. */
const IdentityDot = ({ tone }: { tone: IdentityTone | null }): ReactNode =>
  tone === null ? null : (
    <span aria-hidden="true" data-identity-dot={tone} className={identityDotRecipe({ tone })} />
  );

const NO_IDENTITIES: readonly IdentityPayload[] = [];

/**
 * The stored identities in the auth answer's order, from the cached answer (`useCachedAuth`:
 * the answer is `live`, so an enabled observer per tag or toggle would ask `GET /api/auth`
 * again). The answer is already cached wherever a tag renders.
 */
const useStoredIdentities = (): readonly IdentityPayload[] =>
  useCachedAuth()?.identities ?? NO_IDENTITIES;

export type IdentityFailureReporter = (prefix: string, error: unknown) => void;

/** Whether the PR has a write still pending (its switch aside). */
const usePendingWrites = (pr: PrRefPayload): boolean => useIsMutating(pendingWritesFilter(pr)) > 0;

/** The chip and its switcher, mounted by `IdentityChip` once the tab has had a choice. */
export const IdentityChipMenu = ({
  pr,
  acting,
  onFailure,
}: {
  pr: PrRefPayload;
  acting: PrActingPayload | undefined;
  onFailure: IdentityFailureReporter;
}): ReactNode => {
  const key = prKey(pr);
  const storedIdentities = useStoredIdentities();
  const switchActing = useSwitchActing(pr);
  const forgetRemembered = useForgetRemembered(pr);
  const switching = useIsMutating({ mutationKey: actingSwitchKey(pr) }) > 0;
  const writing = usePendingWrites(pr);
  const disabled = writing || switching;
  const hasChoices = hasIdentityChoices(acting);
  const openable = !disabled && hasChoices;
  const requested = useUi((state) => state.identityMenuOpenFor === key);
  const open = requested && openable;

  useDismissible(open, () => setIdentityMenuOpenFor(null));
  // Closing the switcher (a choice, Escape, a click away) retires the
  // one-time chip hint for good. Not opening it: the hint's banner sits above
  // the diff, and taking it away as the menu opens would move the diff by
  // its height (the banner itself stays until its tab remounts, see
  // `TabIdentityNotice`).
  useEffect(() => {
    if (!open) return undefined;
    return () => dismissDiscoveryHint("tab-identity");
  }, [open]);
  // A request the chip cannot honour (a write starts, the choices go) is
  // dropped, not kept to pop the menu open later.
  useEffect(() => {
    if (requested && !openable) setIdentityMenuOpenFor(null);
  }, [requested, openable]);
  // The menu belongs to this tab's chip: leaving the tab (or the chip
  // disappearing) must not leave it to reopen when the tab comes back.
  useEffect(
    () => () => {
      if (useUi.getState().identityMenuOpenFor === key) setIdentityMenuOpenFor(null);
    },
    [key],
  );

  if (!hasIdentityChoices(acting)) return null;
  const { identityKey, login } = acting;
  const activeLabel = acting.label ?? labelOf(identityKey, storedIdentities);
  const activeColor = acting.color ?? identityToneOf(identityKey, storedIdentities);
  const activeFull = fullIdentityName(login, activeLabel);
  const identities = [
    { identityKey, login, color: activeColor, label: activeLabel },
    ...acting.choices.map((c) => ({
      identityKey: c.identityKey,
      login: c.login,
      color: c.color ?? identityToneOf(c.identityKey, storedIdentities),
      label: c.label ?? labelOf(c.identityKey, storedIdentities),
    })),
  ];
  const remembered = acting.remembered ?? null;
  const forgetLabel =
    remembered === null
      ? null
      : remembered.scope === "repo"
        ? `Forget @${remembered.login} for ${pr.repoName}`
        : `Forget @${remembered.login} for everything under ${acting.scopes.owner.label}`;
  const forgetTitle =
    remembered === null
      ? undefined
      : remembered.scope === "repo"
        ? pr.repoPath
        : (forgetLabel ?? undefined);
  const macNoDrag = isMacDesktopShell() ? { "data-tauri-drag-region": "false" } : {};

  return (
    <>
      <MenuRoot
        open={open}
        onOpenChange={(next) => {
          if (next && !openable) return;
          setIdentityMenuOpenFor(next ? key : null);
        }}
      >
        <Tooltip
          content={
            writing ? (
              "Wait for this PR's writes to finish"
            ) : (
              <>
                This tab acts as <span className={nowrapClass}>{activeFull}</span>
              </>
            )
          }
          suppressed={open}
        >
          <MenuTrigger
            className={triggerClass}
            disabled={disabled}
            data-identity-chip=""
            aria-label={`This tab acts as ${activeFull}`}
            {...macNoDrag}
          >
            <Chip interactive>
              <span className={markClass}>
                <GitHubMark size={12} />
              </span>
              <IdentityDot tone={activeColor} />
              <span data-identity-login="" className={chipLoginClass}>
                {shortIdentityName(login, activeLabel)}
              </span>
            </Chip>
          </MenuTrigger>
        </Tooltip>
        <MenuPortal>
          <MenuPositioner side="bottom" align="start" sideOffset={6} className={menuLayerClass}>
            <MenuPopup tone="pop" className={chipMenuPopupClass} data-identity-menu="">
              <MenuGroup>
                <MenuGroupLabel>This tab acts as</MenuGroupLabel>
                <MenuRadioGroup
                  value={identityKey}
                  onValueChange={(value: unknown) => {
                    if (typeof value !== "string" || value === identityKey) return;
                    switchActing.mutate(
                      { identityKey: value },
                      {
                        onError: (error: unknown) =>
                          onFailure("Couldn't switch this tab's identity", error),
                      },
                    );
                  }}
                >
                  {identities.map((identity) => (
                    <MenuRadioItem
                      key={identity.identityKey}
                      value={identity.identityKey}
                      disabled={disabled}
                      icon={<GitHubMark size={12} />}
                      label={
                        <span className={menuLoginClass}>
                          <IdentityDot tone={identity.color} />
                          {identity.label ? (
                            <>
                              {identity.label}{" "}
                              <span className={menuLoginMutedClass}>@{identity.login}</span>
                            </>
                          ) : (
                            `@${identity.login}`
                          )}
                        </span>
                      }
                    />
                  ))}
                </MenuRadioGroup>
              </MenuGroup>
              {remembered !== null && forgetLabel !== null && (
                <>
                  <MenuSeparator />
                  <MenuItem
                    data-identity-forget=""
                    disabled={disabled}
                    label={
                      <span className={forgetLabelClass} title={forgetTitle}>
                        {forgetLabel}
                      </span>
                    }
                    // The choice as shown, captured now: never one adopted later.
                    onClick={() =>
                      forgetRemembered.mutate(remembered, {
                        onError: (error: unknown) =>
                          onFailure("Couldn't forget the remembered identity", error),
                      })
                    }
                  />
                </>
              )}
            </MenuPopup>
          </MenuPositioner>
        </MenuPortal>
      </MenuRoot>
      <span aria-hidden="true" data-identity-sep="" className={sepClass} />
    </>
  );
};

/**
 * How far a remembered choice reaches, as the notice, the question and the
 * chip name it: "owner/repo", or "everything under owner". Presentation only:
 * the server owns the keys and their precedence.
 */
export const rememberScopeLabel = (
  scopes: PrActingPayload["scopes"],
  scope: RememberScope,
): string => (scope === "repo" ? scopes.repo.label : `everything under ${scopes.owner.label}`);

/**
 * Tells the user when a Keep or switch landed but the scope asked for was not
 * remembered (`rememberRefused`: a newer or unreadable choices file).
 */
export const toastIfRememberRefused = (
  answer: PrActingPayload,
  scope: RememberScope | undefined,
): void => {
  if (answer.rememberRefused !== true || scope === undefined || answer.login === null) return;
  toast(
    `Couldn't remember @${answer.login} for ${rememberScopeLabel(answer.scopes, scope)}. Only this tab acts as @${answer.login}.`,
  );
};

/** Why the tab acts as its identity, after "This tab acts as @L" or "This tab now acts as @L". */
const reasonTail = (
  scopes: PrActingPayload["scopes"],
  reason: TabNoticePayload["reason"],
  remembered: RememberedPayload | null,
): ReactNode => {
  switch (reason) {
    case "repo-involvement":
      return (
        <>
          , which has worked in{" "}
          <span className={noticeLoginClass}>{rememberScopeLabel(scopes, "repo")}</span> before.
        </>
      );
    case "write-access":
      return (
        <>
          , which can write to{" "}
          <span className={noticeLoginClass}>{rememberScopeLabel(scopes, "repo")}</span>.
        </>
      );
    case "remembered":
      return (
        <>
          , remembered for{" "}
          <span className={noticeLoginClass}>
            {rememberScopeLabel(scopes, remembered?.scope ?? "repo")}
          </span>
          .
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
  acting,
  notice,
}: {
  acting: ActingWithChoices;
  notice: TabNoticePayload;
}): ReactNode => (
  <>
    {notice.from === null ? (
      <>
        This tab acts as <span className={noticeLoginClass}>@{acting.login}</span>
      </>
    ) : (
      <>
        <span className={noticeLoginClass}>
          {notice.from.login === null ? "This tab's identity" : `@${notice.from.login}`}
        </span>{" "}
        is no longer signed in to purr. This tab now acts as{" "}
        <span className={noticeLoginClass}>@{acting.login}</span>
      </>
    )}
    {reasonTail(acting.scopes, notice.reason, acting.remembered ?? null)}
  </>
);

/**
 * "Always use" (with a chevron), opening "for repo" and "for everything under
 * owner": Keep, remembered at that scope. A scope that already remembers @L
 * (`remembered`) is not offered again.
 */
export const AlwaysUseAction = ({
  pr,
  labels,
  scopes,
  busy,
  disabled,
  onChoose,
}: {
  pr: PrRefPayload;
  labels: PrActingPayload["scopes"];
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
        <MenuPopup tone="pop" className={noticeMenuPopupClass} data-identity-always-menu="">
          {scopes.map((scope) => {
            const text =
              scope === "repo"
                ? `for ${pr.repoName}`
                : `for everything under ${labels.owner.label}`;
            const title = scope === "repo" ? pr.repoPath : text;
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
  busyIdentityKey: string | null;
  disabled?: boolean;
  size?: ButtonSize;
  variant?: ButtonVariant;
  onChoose: (identityKey: string) => void;
}

/** "Switch to @x" for one choice; "Switch to" (with a chevron) opening a menu of them for several. */
export const SwitchIdentityAction = ({
  choices,
  busyIdentityKey,
  disabled = false,
  size = "md",
  variant = "default",
  onChoose,
}: SwitchIdentityActionProps): ReactNode => {
  const [only] = choices;
  if (only === undefined) return null;
  if (choices.length === 1) {
    const busy = busyIdentityKey === only.identityKey;
    const display = fullIdentityName(only.login, only.label);
    const label = `Switch to ${display}`;
    return (
      <Button
        size={size}
        variant={variant}
        disabled={disabled || busyIdentityKey !== null}
        title={label}
        aria-label={busy ? undefined : label}
        onClick={() => onChoose(only.identityKey)}
      >
        <ButtonProgress
          busy={busy}
          idleLabel={
            <span>
              Switch to{" "}
              <span data-identity-label-login="" className={identityLabelLoginClass}>
                {display}
              </span>
            </span>
          }
          busyLabel="Switching…"
        />
      </Button>
    );
  }
  const busy =
    busyIdentityKey !== null && choices.some((choice) => choice.identityKey === busyIdentityKey);
  return (
    <MenuRoot>
      <MenuTrigger
        render={
          <Button size={size} variant={variant} disabled={disabled || busyIdentityKey !== null} />
        }
        data-identity-switch=""
      >
        <ButtonProgress busy={busy} idleLabel="Switch to" busyLabel="Switching…" />
        <span className={caretClass}>
          <ChevronDown size={12} aria-hidden="true" />
        </span>
      </MenuTrigger>
      <MenuPortal>
        <MenuPositioner side="bottom" align="end" sideOffset={4} className={menuLayerClass}>
          <MenuPopup tone="pop" className={noticeMenuPopupClass}>
            {choices.map((choice) => (
              <MenuItem
                key={choice.identityKey}
                icon={<GitHubMark size={12} />}
                label={fullIdentityName(choice.login, choice.label)}
                onClick={() => onChoose(choice.identityKey)}
              />
            ))}
          </MenuPopup>
        </MenuPositioner>
      </MenuPortal>
    </MenuRoot>
  );
};

/** Who needs single sign-on authorization for the PR's owner, one sentence per candidate. */
const NeedsAuthorisingText = ({
  entries,
}: {
  entries: readonly ActingNeedsAuthorisingPayload[];
}): ReactNode =>
  entries.map((entry) => (
    <span key={entry.identityKey} data-identity-needs-authorising="">
      {" "}
      <span className={noticeLoginClass}>@{entry.login}</span> needs single sign-on authorization
      for <span className={noticeLoginClass}>{entry.org}</span>.
    </span>
  ));

/**
 * "Authorize @x": the org's `/orgs/<org>/sso` page on the fixed host, a link
 * only the server builds (null when GitHub did not name the org), opened in
 * the browser.
 */
const AuthorizeLink = ({
  entry,
  size,
}: {
  entry: ActingNeedsAuthorisingPayload;
  size: ButtonSize;
}): ReactNode =>
  entry.url === null ? null : (
    <a
      href={entry.url}
      target="_blank"
      rel="noreferrer"
      title={`Authorize @${entry.login} for ${entry.org} on GitHub`}
      data-identity-authorise=""
      className={cx(button({ variant: "default", size }), authoriseLinkClass)}
    >
      <span>
        Authorize{" "}
        <span data-identity-label-login="" className={identityLabelLoginClass}>
          @{entry.login}
        </span>
      </span>
    </a>
  );

/**
 * The notice banner's "Authorize @x" and "Check again" for each candidate that
 * needs single sign-on authorization for the PR's owner ("Check @x" when there
 * are several). Check again re-reads that candidate's reach, then the auth and
 * acting answers; a candidate the server still lists afterwards (GitHub still
 * withholds the org, or the check ran out of time) says so in a toast, as a
 * failed check does: a line in the banner would change its height and move
 * the diff under the reader.
 */
const NeedsAuthorisingActions = ({
  pr,
  entries,
}: {
  pr: PrRefPayload;
  entries: readonly ActingNeedsAuthorisingPayload[];
}): ReactNode => {
  const { refresh, busyIdentityKey, error, clearResult } = useRefreshIdentityReach();
  useEffect(() => {
    if (error === null) return;
    toast(`Couldn't check again: ${error}`);
    clearResult();
  }, [error, clearResult]);
  // Asked of the re-read answer itself once the check lands, not of
  // `entries`: this component re-renders for its own state before the banner
  // has the new answer, and a cleared candidate would read as still listed.
  // A re-read that failed, or joined one already in flight, leaves the older
  // answer: the toast then says what the banner still shows, and the next
  // pr-acting re-read corrects both.
  const check = async (identityKey: string): Promise<void> => {
    if (!(await refresh(identityKey))) return;
    const still = actingNeedsAuthorisingOf(pr).find((entry) => entry.identityKey === identityKey);
    if (still !== undefined) toast(`@${still.login} still needs authorization for ${still.org}.`);
  };
  return (
    <>
      {entries.map((entry) => {
        const busy = busyIdentityKey === entry.identityKey;
        const label = entries.length > 1 ? `Check @${entry.login}` : "Check again";
        return (
          <Fragment key={entry.identityKey}>
            <AuthorizeLink entry={entry} size="sm" />
            <Button
              size="sm"
              variant="ghost"
              disabled={busyIdentityKey !== null}
              // The full login where the label may truncate it; "Check again" says it all.
              title={entries.length > 1 ? label : undefined}
              aria-label={busy ? undefined : label}
              data-identity-check-again=""
              onClick={() => void check(entry.identityKey)}
            >
              <ButtonProgress
                busy={busy}
                idleLabel={
                  entries.length > 1 ? (
                    <span>
                      Check{" "}
                      <span data-identity-label-login="" className={identityLabelLoginClass}>
                        @{entry.login}
                      </span>
                    </span>
                  ) : (
                    "Check again"
                  )
                }
                busyLabel="Checking…"
              />
            </Button>
          </Fragment>
        );
      })}
    </>
  );
};

/**
 * The keychain refusal's copy as first shown, kept while the keychain still
 * refuses; null once it no longer does. A refused retry's answer words it
 * again, longer, which could re-wrap the banner (moving the diff under the
 * reader) or the error view (moving Try again under the pointer); the retry's
 * toast says it instead.
 */
const useRefusalAsShown = (refusal: string | undefined): string | null => {
  const [shown, setShown] = useState<string | null>(null);
  const next = refusal === undefined ? null : (shown ?? refusal);
  if (next !== shown) setShown(next);
  return next;
};

/**
 * "Try again" for the keychain refusal of the PR's pinned identity
 * (`useKeychainRetry`; "Trying…"), beside the server's copy naming it
 * (`acting.keychainRefused`): the banner's refusal row and the PR error view.
 * Once the retry is answered it forces a re-read of the acting answers
 * (`rereadActing`: each read answer is invalidated first, so its infinite
 * `staleTime` cannot answer from the cache, and background tabs are read
 * too), awaits it, then asks the re-read answer itself
 * (`actingKeychainRefusedOf`), not its props, which reach it a render later.
 * Still refused says so in a toast with that answer's copy (its again
 * variant), as a retry that could not be posted does with its error: a line
 * in the banner would change its height and move the diff under the reader.
 * A retry that lands needs nothing here: the pinned identity's revision
 * moves, `pr-acting` re-reads acting, and `adoptActing` resets the PR.
 */
const KeychainRefusedActions = ({
  pr,
  size,
  variant,
}: {
  pr: PrRefPayload;
  size: ButtonSize;
  variant: ButtonVariant;
}): ReactNode => {
  const { retry, busy, error } = useKeychainRetry();
  // The retry and the re-read after it: one press, one busy span.
  const [trying, setTrying] = useState(false);
  useEffect(() => {
    if (error !== null) toast(`Couldn't try again: ${error}`);
  }, [error]);
  const tryAgain = async (): Promise<void> => {
    setTrying(true);
    try {
      if (!(await retry())) return;
      await rereadActing();
      const still = actingKeychainRefusedOf(pr);
      if (still !== undefined) toast(still);
    } finally {
      setTrying(false);
    }
  };
  // `busy` also covers a retry started elsewhere (Settings): one at a time.
  const shown = trying || busy;
  return (
    <Button
      size={size}
      variant={variant}
      disabled={shown}
      aria-label={shown ? undefined : "Try again"}
      data-identity-keychain-retry=""
      onClick={() => void tryAgain()}
    >
      <ButtonProgress busy={shown} idleLabel="Try again" busyLabel="Trying…" />
    </Button>
  );
};

/** One withheld org as Settings names it: by login, or by the id GitHub gave in its place. */
const withheldOrgCopy = (entry: NeedsAuthorisingOrgPayload): ReactNode =>
  entry.org !== null ? (
    <>
      Needs single sign-on authorization for <span className={noticeLoginClass}>{entry.org}</span>.
    </>
  ) : (
    `Needs single sign-on authorization for an organization whose name GitHub withheld${
      entry.id !== undefined ? ` (ID ${entry.id})` : ""
    }.`
  );

/**
 * Settings → Identities, under an identity whose reach lists SAML orgs it has
 * not authorized (`identity.needsAuthorising`, sent only with two or more
 * identities): a line per org, "Authorize <org>" for each org the server named
 * a link for, and one "Check again" for the identity unless it needs sign-in
 * (the server refuses to check one that cannot act). Orgs the server still
 * lists after a check that landed say so.
 */
export const IdentityReachActions = ({ identity }: { identity: IdentityPayload }): ReactNode => {
  const client = useQueryClient();
  const { refresh, busyIdentityKey, error } = useRefreshIdentityReach();
  const [stillListed, setStillListed] = useState(false);
  const orgs = identity.needsAuthorising ?? [];
  if (orgs.length === 0) return null;
  // As the banner does: asked of the re-read auth answer once the check lands,
  // not of `identity`, which reaches this component a render later, so a
  // check that cleared every org never flashes "Still needs authorization".
  const check = async (): Promise<void> => {
    setStillListed(false);
    if (!(await refresh(identity.identityKey))) return;
    const reread = client
      .getQueryData<AuthPayload>(authKey())
      ?.identities.find((entry) => entry.identityKey === identity.identityKey);
    setStillListed((reread?.needsAuthorising ?? []).length > 0);
  };
  const busy = busyIdentityKey === identity.identityKey;
  const named = orgs.flatMap((entry) => (entry.org === null ? [] : [entry.org]));
  return (
    <Stack gap="2" data-identity-reach="">
      {orgs.map((entry, index) => (
        <Text key={entry.org ?? entry.id ?? index} as="div" size="caption">
          {withheldOrgCopy(entry)}
        </Text>
      ))}
      <Flex align="center" wrap="wrap" css={{ gap: "2" }}>
        {orgs.map((entry, index) =>
          entry.url === null || entry.org === null ? null : (
            <a
              key={entry.org ?? index}
              href={entry.url}
              target="_blank"
              rel="noreferrer"
              title={`Authorize @${identity.login} for ${entry.org} on GitHub`}
              data-identity-authorise=""
              className={cx(button({ variant: "default", size: "sm" }), authoriseLinkClass)}
            >
              <span>
                Authorize <span className={identityLabelLoginClass}>{entry.org}</span>
              </span>
            </a>
          ),
        )}
        {/* An identity that needs sign-in cannot be checked: its sign-in shows instead. */}
        {identity.status !== "needs-sign-in" && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busyIdentityKey !== null}
            aria-label={busy ? undefined : `Check again for @${identity.login}`}
            data-identity-check-again=""
            onClick={() => void check()}
          >
            <ButtonProgress busy={busy} idleLabel="Check again" busyLabel="Checking…" />
          </Button>
        )}
        {stillListed && !busy && (
          <Text as="span" size="caption" tone="muted" role="status">
            {named.length > 0
              ? `Still needs authorization for ${named.join(", ")}.`
              : "Still needs authorization."}
          </Text>
        )}
      </Flex>
      {error !== null && (
        <Text as="div" size="caption" tone="danger" role="alert">
          {error}
        </Text>
      )}
    </Stack>
  );
};

const TONE_LABELS: Record<IdentityTone, string> = {
  purple: "Purple",
  teal: "Teal",
  pink: "Pink",
  amber: "Amber",
  coral: "Coral",
  blue: "Blue",
};

const swatchRecipe = cva({
  base: {
    width: "[20px]",
    height: "[20px]",
    borderRadius: "full",
    border: "[2px solid transparent]",
    cursor: "pointer",
    padding: "0",
    flex: "none",
    transition: "[transform 120ms ease, box-shadow 120ms ease]",
    "&:hover": {
      transform: "scale(1.1)",
    },
    "&:focus-visible": {
      outline: "[2px solid {colors.accent}]",
      outlineOffset: "1",
    },
  },
  variants: {
    tone: {
      blue: { background: "tabGroup.blue" },
      purple: { background: "tabGroup.purple" },
      teal: { background: "tabGroup.teal" },
      amber: { background: "tabGroup.amber" },
      coral: { background: "tabGroup.coral" },
      pink: { background: "tabGroup.pink" },
    },
    selected: {
      true: {
        boxShadow: "[0 0 0 2px {colors.bg.sunken}, 0 0 0 3.5px {colors.text}]",
      },
      false: {},
    },
  },
});

/**
 * Settings → Identities' label and colour editor, inside the Customize popover. Mounted afresh
 * on each opening, so it starts from the identity's saved values.
 */
export const IdentityCustomizeForm = ({
  identity,
  onClose,
  onError,
}: {
  identity: IdentityPayload;
  onClose: () => void;
  onError: (msg: string) => void;
}): ReactNode => {
  const [labelDraft, setLabelDraft] = useState(identity.label ?? "");
  const [colorDraft, setColorDraft] = useState<IdentityTone>(identity.color ?? "purple");
  const [busy, setBusy] = useState(false);

  const saveProfile = useAuthMutation(
    () =>
      post<AuthPayload>("/api/auth/identities/profile", {
        identityKey: identity.identityKey,
        label: labelDraft.trim() || null,
        color: colorDraft,
      }),
    (_previous, data) => data,
  );

  const handleSave = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await saveProfile.mutateAsync();
      await rereadActing();
      onClose();
    } catch (err) {
      onError(err instanceof Error ? err.message : "Failed to save identity customization");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack gap="4">
      <Stack gap="1">
        <Text as="span" size="caption" weight="medium" tone="muted">
          Label
        </Text>
        <TextInput
          size="sm"
          aria-label="Identity label"
          placeholder="e.g. Work, Personal"
          maxLength={MAX_IDENTITY_LABEL_LENGTH}
          value={labelDraft}
          onChange={(e) => setLabelDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void handleSave();
            }
          }}
        />
      </Stack>
      <Stack gap="2">
        <Text as="span" size="caption" weight="medium" tone="muted">
          Color
        </Text>
        <HStack gap="3" role="radiogroup" aria-label="Identity color">
          {IDENTITY_TONES.map((tone) => (
            <button
              key={tone}
              type="button"
              role="radio"
              aria-checked={colorDraft === tone}
              aria-label={TONE_LABELS[tone]}
              data-identity-swatch={tone}
              className={swatchRecipe({ tone, selected: colorDraft === tone })}
              onClick={() => setColorDraft(tone)}
            />
          ))}
        </HStack>
      </Stack>
      <HStack gap="2">
        <Spacer />
        <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button
          variant="primary"
          size="sm"
          aria-busy={busy || undefined}
          disabled={busy}
          onClick={() => void handleSave()}
        >
          <ButtonProgress busy={busy} idleLabel="Save" busyLabel="Saving…" />
        </Button>
      </HStack>
    </Stack>
  );
};

/** What runs: a switch to (or Keep of) `identityKey`, remembered at `remember` when set. */
interface Choosing {
  identityKey: string;
  remember: RememberScope | undefined;
}

/** Runs the PR's switch to `identityKey`, naming the target (and its scope) while it runs. */
const useChoose = (pr: PrRefPayload, failure: string, onFailure: IdentityFailureReporter) => {
  const switchActing = useSwitchActing(pr);
  const [choosing, setChoosing] = useState<Choosing | null>(null);
  const choose = (identityKey: string, remember?: RememberScope): void => {
    setChoosing({ identityKey, remember });
    switchActing
      .mutateAsync({ identityKey, remember })
      .then((answer) => toastIfRememberRefused(answer, remember))
      .catch((error: unknown) => onFailure(failure, error))
      .finally(() => setChoosing(null));
  };
  return { busyIdentityKey: choosing?.identityKey ?? null, choosing, choose };
};

export const NoticeBanner = ({
  pr,
  acting,
  openAsShown,
  onFailure,
}: {
  pr: PrRefPayload;
  acting: PrActingPayload | undefined;
  openAsShown: boolean;
  onFailure: IdentityFailureReporter;
}): ReactNode => {
  const { busyIdentityKey, choosing, choose } = useChoose(
    pr,
    "Couldn't change this tab's identity",
    onFailure,
  );
  const showDiscoveryHints = useUi((state) => state.showDiscoveryHints);
  const dismissedHints = useUi((state) => state.dismissedHints);
  const withChoices = hasIdentityChoices(acting) ? acting : null;
  // A refused keychain is offered Try again with or without other identities to choose.
  const refusal = acting?.keychainRefused;
  const shownRefusal = useRefusalAsShown(refusal);
  // Another identity offered in place (this notice, the error view's "Open
  // as", Try again for a refused keychain) holds the chip hint back for the
  // rest of this mount: answering the offer must not swap its banner, or the
  // error view, for the tip.
  const offering =
    (withChoices !== null && (withChoices.notice !== null || openAsShown)) || refusal !== undefined;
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
  if (withChoices === null && refusal === undefined) return null;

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
  // An error view offering "Open as" names the refusal itself, beside its Try again.
  const refusalRow =
    shownRefusal === null || openAsShown ? null : (
      <div role="status" data-tab-identity-keychain="" className={identityBannerClass}>
        <Text as="span" size="caption">
          {shownRefusal}
        </Text>
        <div className={identityBannerActionsClass}>
          <KeychainRefusedActions pr={pr} size="sm" variant="default" />
        </div>
      </div>
    );
  if (withChoices === null || withChoices.notice === null) return refusalRow;

  const { identityKey, login, notice, choices } = withChoices;
  // Candidates the server names as needing SAML authorising for the PR's owner.
  const needsAuthorising = withChoices.needsAuthorising ?? [];
  const keeping = choosing !== null && choosing.identityKey === identityKey;
  const keepBusy = keeping && choosing.remember === undefined;
  const keepLabel = `Keep @${login}`;
  const remembered = withChoices.remembered ?? null;
  const scopes = (["repo", "owner"] as const).filter(
    (scope) =>
      remembered === null || remembered.identityKey !== identityKey || remembered.scope !== scope,
  );

  return (
    <>
      {refusalRow}
      <div role="status" data-tab-identity-notice="" className={identityBannerClass}>
        <Text as="span" size="caption">
          <IdentityNoticeText acting={withChoices} notice={notice} />
          <NeedsAuthorisingText entries={needsAuthorising} />
        </Text>
        <div className={identityBannerActionsClass}>
          <Button
            size="sm"
            disabled={busyIdentityKey !== null}
            title={keepLabel}
            aria-label={keepBusy ? undefined : keepLabel}
            onClick={() => choose(identityKey)}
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
          {/* A candidate that needs authorizing takes Always use's place: the
              row stays Keep, Switch to, Authorize, Check again. */}
          {notice.reason !== "remembered" && scopes.length > 0 && needsAuthorising.length === 0 && (
            <AlwaysUseAction
              pr={pr}
              labels={withChoices.scopes}
              scopes={scopes}
              busy={keeping && choosing.remember !== undefined}
              disabled={busyIdentityKey !== null}
              onChoose={(scope) => choose(identityKey, scope)}
            />
          )}
          <SwitchIdentityAction
            choices={choices}
            busyIdentityKey={keeping ? null : busyIdentityKey}
            disabled={keeping}
            size="sm"
            variant="ghost"
            onChoose={(choice) => choose(choice)}
          />
          {needsAuthorising.length > 0 && (
            <NeedsAuthorisingActions pr={pr} entries={needsAuthorising} />
          )}
        </div>
      </div>
    </>
  );
};

export const OpenAsChoicesInner = ({
  pr,
  acting,
  onFailure,
  ssoRequired,
  children,
}: {
  pr: PrRefPayload;
  acting: PrActingPayload | undefined;
  onFailure: IdentityFailureReporter;
  /**
   * The error is the tab identity's own SAML refusal, whose message already
   * links to its authorization: that identity's entry is not offered again.
   */
  ssoRequired: boolean;
  children: ReactNode;
}): ReactNode => {
  const { busyIdentityKey, choose } = useChoose(
    pr,
    "Couldn't open this PR as another identity",
    onFailure,
  );
  // The tab's pinned identity is signed out because its keychain refused:
  // Try again leads (the copy names it), and takes the place of the view's
  // own Try again (`children`), which would only meet the refusal again.
  const refusal = useRefusalAsShown(acting?.keychainRefused);
  const refused = refusal !== null;
  const choices = acting?.choices ?? [];
  // The server lists `needsAuthorising` only beside choices; a refused keychain needs none.
  if (choices.length === 0 && !refused) return children;
  const needsAuthorising = (acting?.needsAuthorising ?? []).filter(
    (entry) => !(ssoRequired && entry.identityKey === acting?.identityKey),
  );
  const needing = new Set(needsAuthorising.map((entry) => entry.identityKey));
  const openAs = (choice: ActingChoice, variant: ButtonVariant): ReactNode => (
    <Button
      key={choice.identityKey}
      variant={variant}
      title={`Open as @${choice.login}`}
      disabled={busyIdentityKey !== null}
      onClick={() => choose(choice.identityKey)}
    >
      <ButtonProgress
        busy={busyIdentityKey === choice.identityKey}
        idleLabel={
          choice.login.length <= OPEN_AS_PLAIN_LOGIN_MAX ? (
            `Open as @${choice.login}`
          ) : (
            <span>
              Open as{" "}
              <span data-identity-label-login="" className={identityLabelLoginClass}>
                @{choice.login}
              </span>
            </span>
          )
        }
        busyLabel="Opening…"
      />
    </Button>
  );
  // A candidate that needs authorizing: Authorize first, then its Open as
  // (not primary: it opens only once the org is authorized).
  const actions = (
    <Flex align="center" justify="center" wrap="wrap" css={{ gap: "4" }} data-open-as="">
      {refused && <KeychainRefusedActions pr={pr} size="md" variant="primary" />}
      {choices
        .filter((choice) => !needing.has(choice.identityKey))
        .map((c) => openAs(c, refused ? "default" : "primary"))}
      {needsAuthorising.map((entry) => {
        const choice = choices.find((c) => c.identityKey === entry.identityKey);
        return (
          <Fragment key={entry.identityKey}>
            <AuthorizeLink entry={entry} size="md" />
            {choice !== undefined && openAs(choice, "default")}
          </Fragment>
        );
      })}
      {!refused && children}
    </Flex>
  );
  if (needsAuthorising.length === 0 && !refused) return actions;
  return (
    <Stack gap="4" align="center">
      {refused && (
        <Text as="p" size="caption" tone="muted" data-open-as-keychain-refused="">
          {refusal}
        </Text>
      )}
      {needsAuthorising.length > 0 && (
        <Text as="p" size="caption" tone="muted" data-open-as-needs-authorising="">
          <NeedsAuthorisingText entries={needsAuthorising} />
        </Text>
      )}
      {actions}
    </Stack>
  );
};

/**
 * Mounted only while a write waits, so each question starts with a clean
 * error line and its scope at This tab.
 */
export const IdentityWriteSheet = ({
  pending,
}: {
  pending: PendingIdentityQuestion;
}): ReactNode => {
  const { pr } = pending;
  const acting = useActing(pr);
  const switchActing = useSwitchActing(pr);
  const [error, setError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<string | null>(null);
  const [scope, setScope] = useState<AnswerScope>("tab");
  const titleId = useId();
  const postRef = useRef<HTMLButtonElement>(null);
  const login = acting?.login ?? null;
  const keepId = acting?.identityKey ?? null;
  const notice = acting?.notice ?? null;
  const storedIdentities = useStoredIdentities();
  const actingLabel = acting?.label ?? (keepId !== null ? labelOf(keepId, storedIdentities) : null);
  const actingFull = login === null ? null : fullIdentityName(login, actingLabel);
  // The repo reads by its own name, from its open tab (the full path on hover); otherwise by the
  // server's label, generic until the acting answer lands.
  const tab = useUi((state) => state.tabs.find((open) => open.locator === pr.locator)) ?? null;
  const repoScopeText = tab?.repoName ?? acting?.scopes.repo.label ?? "This repository";
  const repoScopeTitle = tab?.repoPath ?? repoScopeText;
  const ownerScopeText = acting
    ? `Everything under ${acting.scopes.owner.label}`
    : "Everything under this owner";

  /** Sends the tab's identity choice; `sendWrites` is whether the waiting writes go. */
  const choose = async (identityKey: string, sendWrites: boolean): Promise<void> => {
    setError(null);
    setChoosing(identityKey);
    const remember = scope === "tab" ? undefined : scope;
    try {
      const answer = await switchActing.mutateAsync({ identityKey, remember });
      toastIfRememberRefused(answer, remember);
      settleIdentityAnswer(sendWrites, pending);
    } catch (caught: unknown) {
      // The writes stay waiting: the user can try again, switch, or cancel.
      setError(caught instanceof Error ? caught.message : "Couldn't change this tab's identity");
    } finally {
      setChoosing(null);
    }
  };

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) settleIdentityAnswer(false, pending);
      }}
      backdrop
      trap="manual"
      variant="settings"
      aria-labelledby={titleId}
      aria-modal="true"
      initialFocus={postRef}
      className={identitySheetClass}
    >
      <SheetHead
        title={
          <div
            id={titleId}
            role="heading"
            aria-level={2}
            title={actingFull === null ? undefined : `Post as ${actingFull}?`}
            aria-label={actingFull === null ? undefined : `Post as ${actingFull}?`}
            className={identitySheetTitleClass}
          >
            {actingFull === null ? "Who posts this?" : <>Post as {actingFull}?</>}
          </div>
        }
        onClose={() => settleIdentityAnswer(false, pending)}
        className={identitySheetHeadClass}
      />
      <Stack gap="6" css={{ paddingInline: "6" }}>
        <Stack gap="4">
          {notice !== null && hasIdentityChoices(acting) && (
            <Text as="div">
              <IdentityNoticeText acting={acting} notice={notice} />
            </Text>
          )}
          <div className={rememberRowClass}>
            <Text as="span" size="caption" tone="muted" aria-hidden="true">
              Remember
            </Text>
            <Segmented<AnswerScope>
              aria-label="Remember"
              value={scope}
              onValueChange={setScope}
              options={[
                { value: "tab", label: "This tab" },
                {
                  value: "repo",
                  label: <span className={scopeLabelClass}>{repoScopeText}</span>,
                  tooltip: repoScopeTitle,
                },
                {
                  value: "owner",
                  label: <span className={scopeLabelClass}>{ownerScopeText}</span>,
                  tooltip: ownerScopeText,
                },
              ]}
            />
          </div>
          {error !== null && (
            <Text as="div" size="caption" tone="danger" role="alert">
              {error}
            </Text>
          )}
        </Stack>
        <Flex align="center" justify="flex-end" wrap="wrap" css={{ gap: "4" }}>
          <Button variant="ghost" onClick={() => settleIdentityAnswer(false, pending)}>
            Cancel
          </Button>
          <SwitchIdentityAction
            choices={acting?.choices ?? []}
            busyIdentityKey={choosing === keepId ? null : choosing}
            disabled={choosing === keepId && choosing !== null}
            onChoose={(identityKey) => void choose(identityKey, false)}
          />
          {keepId !== null && actingFull !== null && (
            <Button
              ref={postRef}
              variant="primary"
              disabled={choosing !== null}
              title={`Post as ${actingFull}`}
              aria-label={choosing === keepId ? undefined : `Post as ${actingFull}`}
              onClick={() => void choose(keepId, true)}
            >
              <ButtonProgress
                busy={choosing === keepId}
                idleLabel={
                  <span>
                    Post as{" "}
                    <span data-identity-label-login="" className={identityLabelLoginClass}>
                      {actingFull}
                    </span>
                  </span>
                }
                busyLabel="Posting…"
              />
            </Button>
          )}
        </Flex>
      </Stack>
    </Sheet>
  );
};

/* ------------------------------------------------------------------ browse list
 *
 * The merged browse list's identity UI (PR 5b): the tag and As cell, the Identity filter row and
 * its prompt, the Load more note. Everything here is mounted only while the answer carries
 * `sources`, through `IdentityUiBoundary` and the lazy set, so one identity never loads it.
 */

const loginOf = (identityKey: string, identities: readonly IdentityPayload[]): string =>
  identities.find((identity) => identity.identityKey === identityKey)?.login ?? identityKey;

/** The login, truncated; the full login is the tag's tooltip. */
const tagLoginClass = css({
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  lineHeight: "[14px]",
  fontWeight: "medium",
  color: "text",
});

/**
 * One tag's slot in the As cell: the tags share the cell equally (a short login never shrinks to
 * make room for a long one), never grow past their content, and never fall below the width that
 * still shows a mark, a dot and the start of a login.
 */
const tagSlotRecipe = cva({
  base: {
    display: "flex",
    flex: "[1 1 0]",
    maxWidth: "[max-content]",
    minWidth: "[64px]",
  },
  variants: {
    stale: {
      true: {
        opacity: "0.72",
      },
      false: {},
    },
  },
});

const staleGlyphClass = css({
  flex: "none",
  color: "tabGroup.amber",
  display: "inline-flex",
  alignItems: "center",
});

const staleNoticeRowClass = css({
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "2",
});

const staleNoticeWhoClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "1",
  fontWeight: "medium",
  color: "text",
});

const staleReasonText = (status: BrowseSource["status"]): string => {
  switch (status) {
    case "budget":
      return "paused: low API budget";
    case "rate-limited":
      return "rate-limited";
    case "offline":
      return "offline";
    case "error":
      return "search failed";
    default:
      return status;
  }
};

const formatResetUntil = (resetAt: string | null | undefined): string | null => {
  if (!resetAt) return null;
  const ms = Date.parse(resetAt) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const mins = Math.ceil(ms / 60_000);
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `resets in ${hrs}h ${rem}m` : `resets in ${hrs}h`;
  }
  if (mins > 1) return `resets in ${mins}m`;
  return `resets in ${Math.max(1, Math.ceil(ms / 1000))}s`;
};

const tagsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  minWidth: "[0]",
});

/** `+N` is plain text: its tooltip names the identities it stands for. */
const tagMoreClass = css({
  flex: "none",
  color: "text.muted",
  fontSize: "caption",
});

const TagView = ({
  identityKey,
  identities,
  size,
  plain = false,
  markOnly = false,
  source,
}: {
  identityKey: string;
  identities: readonly IdentityPayload[];
  size: "sm" | "inherit";
  plain?: boolean;
  markOnly?: boolean;
  source?: BrowseSource;
}): ReactNode => {
  const login = loginOf(identityKey, identities);
  const label = labelOf(identityKey, identities);
  const stale = source !== undefined && DEGRADED_REMOTE_STATUSES.has(source.status);
  const fullName = fullIdentityName(login, label);
  const tooltipText = stale
    ? source.lastGoodAt !== undefined
      ? `${fullName} — cached results from ${relativeTime(source.lastGoodAt)} (${staleReasonText(source.status)})`
      : `${fullName} — out of date (${staleReasonText(source.status)})`
    : fullName;
  const chip = (
    <Chip
      size={size}
      truncate
      data-identity-tag=""
      data-identity-user={identityKey}
      {...(stale ? { "data-identity-stale": "" } : {})}
    >
      <span className={markClass}>
        <GitHubMark size={12} />
      </span>
      <IdentityDot tone={identityToneOf(identityKey, identities)} />
      {!markOnly && <span className={tagLoginClass}>{shortIdentityName(login, label)}</span>}
      {stale && (
        <span className={staleGlyphClass} aria-hidden="true">
          <Clock size={11} />
        </span>
      )}
    </Chip>
  );
  return (
    <span className={tagSlotRecipe({ stale })}>
      {plain ? chip : <Tooltip content={tooltipText}>{chip}</Tooltip>}
    </span>
  );
};

/** A tag: the provider mark, the identity's tone dot and its login, as the header chip draws it. */
export const IdentityTag = ({
  identityKey,
  size = "sm",
}: {
  identityKey: string;
  size?: "sm" | "inherit";
}): ReactNode => (
  <TagView identityKey={identityKey} identities={useStoredIdentities()} size={size} />
);

interface IdentityTagsProps {
  identityKeys: readonly string[];
  max?: number;
  /**
   * No tooltip of its own: a tag inside a row that has its own tooltip (Open sessions) would be
   * a nested trigger and take the row's hover away. The row names the login itself.
   */
  plain?: boolean;
  /** The mark and the tone dot only (the narrowest step); the login lives in the row's card. */
  markOnly?: boolean;
  /** Optional browse sources so tags serving stale lastGood rows show a clear staleness cue. */
  sources?: readonly BrowseSource[];
}

/**
 * The As cell: a row's first `max` tags in order (two; one in the compact table); the rest as a
 * plain `+N` whose tooltip names them.
 */
export const IdentityTags = (props: IdentityTagsProps): ReactNode => {
  // The auth answer the app root observes once (`CachedAuthContext`): a row adds no observer.
  const shared = useContext(CachedAuthContext);
  return shared === null ? (
    <IdentityTagsStandalone {...props} />
  ) : (
    <IdentityTagsView {...props} identities={shared?.identities ?? NO_IDENTITIES} />
  );
};

/** `IdentityTags` outside the app root's provider: observes the cached auth answer itself. */
const IdentityTagsStandalone = (props: IdentityTagsProps): ReactNode => (
  <IdentityTagsView {...props} identities={useStoredIdentities()} />
);

const IdentityTagsView = ({
  identityKeys,
  max = 2,
  plain = false,
  markOnly = false,
  sources,
  identities,
}: IdentityTagsProps & { identities: readonly IdentityPayload[] }): ReactNode => {
  // An identity no longer stored has no login to show: draw nothing, not its raw id.
  const stored = identityKeys.filter((identityKey) =>
    identities.some((entry) => entry.identityKey === identityKey),
  );
  if (stored.length === 0) return null;
  const rest = stored.slice(max);
  return (
    <span className={tagsClass} data-identity-tags="">
      {stored.slice(0, max).map((identityKey) => (
        <TagView
          key={identityKey}
          identityKey={identityKey}
          identities={identities}
          size="sm"
          plain={plain}
          markOnly={markOnly}
          source={sources?.find((entry) => entry.identityKey === identityKey)}
        />
      ))}
      {rest.length > 0 && (
        <Tooltip
          content={rest
            .map((identityKey) =>
              fullIdentityName(loginOf(identityKey, identities), labelOf(identityKey, identities)),
            )
            .join(", ")}
        >
          <span className={tagMoreClass}>+{rest.length}</span>
        </Tooltip>
      )}
    </span>
  );
};

/** The identity filter's row: `refineClass`' anatomy (a muted label, then the controls). */
const filterRowClass = css({
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "3",
  color: "text.muted",
  fontSize: "caption",
});

const filterLabelClass = css({
  color: "text.muted",
  fontSize: "caption",
  userSelect: "none",
});

/** A toggle with its action (Load, Try again, Settings) joined to it, as Stale and its threshold are. */
const pairClass = css({
  display: "inline-flex",
  alignItems: "center",
});

const filterLoginClass = css({
  minWidth: "[0]",
  maxWidth: "[160px]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const statusMarkClass = css({
  display: "inline-flex",
  flex: "none",
  color: "text.muted",
});

const promptClass = css({
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "3",
  color: "text.muted",
  paddingBlock: "4",
  paddingInline: "4",
});

const LOAD_KEY = ["identity", "load"] as const;

const isLoadVariables = (value: unknown): value is { identityKey: string } =>
  typeof value === "object" &&
  value !== null &&
  "identityKey" in value &&
  typeof value.identityKey === "string";

/**
 * What the identity row and its prompt can do, one instance each over one shared state:
 * - **Load** (spec §11): an explicit click, the one credential read the list ever causes. The
 *   route builds that identity's context and answers the auth payload; the list then reads again
 *   (`browsePrefix`). One `useMutation` under `LOAD_KEY`, so every Load button disables together
 *   (`loadingIdentityKeys`). With the account revision `post` always sends (a stale one is refused;
 *   its discard is silent, as in `useRefreshIdentityReach`). A Load that does not bring the
 *   identity up (the keychain refused it, or it settled signed out) leaves one identity able to
 *   act, so the auth answer loses `you` and this UI goes away: a toast says why and offers Try
 *   again or Settings.
 * - **Try again** (the keychain retry): re-reads the list; a failure, or the keychain refusing
 *   again, toasts (the second refusal with a Try again of its own).
 */
const useIdentityActions = () => {
  const client = useQueryClient();
  // Toasted from the hook's callback, not an effect on its `error`: the toast's own Try again
  // runs after this row has unmounted (one identity can act), where an effect would never fire.
  const keychain = useKeychainRetry({
    onError: (message) => toast(`Couldn't try again: ${message}`),
    onAnswer: (answer) => {
      if (answer.keychainRetry === true) {
        toast("The keychain refused again.", { label: "Try again", run: () => void tryAgain() });
      }
    },
  });
  const tryAgain = async (): Promise<void> => {
    if (await keychain.retry()) await client.invalidateQueries({ queryKey: browsePrefix });
  };
  const mutation = useMutation({
    mutationKey: LOAD_KEY,
    mutationFn: ({ identityKey }: { identityKey: string; login: string; onLoaded?: () => void }) =>
      post<AuthPayload>("/api/auth/identities/load", { identityKey }),
    // The account the click was made under: an answer for another one is not written (the
    // check `useAuthMutation` makes for the other auth writes).
    onMutate: () => ({ revision: getAccountRevision() }),
    onSuccess: async (answer, { identityKey, login, onLoaded }, context) => {
      if (context?.revision !== getAccountRevision()) return;
      client.setQueryData(authKey(), answer);
      const up =
        answer.identities.find((identity) => identity.identityKey === identityKey)?.status !==
        "needs-sign-in";
      if (!up) {
        toast(
          answer.keychainRetry === true
            ? `Couldn't load @${login}: the keychain refused.`
            : `Couldn't load @${login}: it needs to sign in again.`,
          answer.keychainRetry === true
            ? { label: "Try again", run: () => void tryAgain() }
            : { label: "Settings", run: () => openExclusiveModal("settings") },
        );
      } else {
        onLoaded?.();
      }
      await client.invalidateQueries({ queryKey: browsePrefix });
    },
    onError: (error, { login }) => {
      if (error instanceof DiscardedResponseError) return;
      toast(`Couldn't load @${login}: ${error instanceof Error ? error.message : String(error)}`);
    },
  });
  const loadingIdentityKeys = useMutationState({
    filters: { mutationKey: LOAD_KEY, status: "pending" },
    select: (entry) => entry.state.variables,
  })
    .filter(isLoadVariables)
    .map((variables) => variables.identityKey);
  return {
    load: (identityKey: string, login: string, onLoaded?: () => void) =>
      mutation.mutate({ identityKey, login, onLoaded }),
    loadingIdentityKeys,
    tryAgain,
    keychainBusy: keychain.busy,
  };
};

const DEGRADED_REASON: Record<string, string> = {
  budget: "its GitHub request budget is spent",
  "rate-limited": "GitHub is rate-limiting it",
  offline: "it is offline",
  error: "GitHub returned an error",
};

/** One source's status in words: the toggle's tooltip. */
const sourceNote = (
  source: BrowseSource,
  login: string,
  paused: boolean,
  label?: string | null,
): string => {
  const who = fullIdentityName(login, label);
  switch (source.status) {
    case "ok":
    case "local-complete": {
      const base =
        source.readAt === undefined
          ? `${who} is up to date`
          : `${who} is up to date (read ${relativeTime(source.readAt)})`;
      return paused
        ? `${base}. Its GitHub budget is low (${source.remaining} left), so its automatic refresh is paused until the budget recovers. Other identities keep refreshing.`
        : base;
    }
    case "loading":
      return `${who} is still loading; the list updates when it answers`;
    case "not-live":
      return `${who} isn't loaded yet. Load reads its saved sign-in.`;
    case "signed-out":
      return `${who} needs to sign in again`;
    case "unselected":
      return `${who} isn't selected`;
    case "skipped":
      return "GitHub wasn't asked: the filter text is too short to search";
    case "superseded":
      return `${who}: a newer search replaced this one`;
    default: {
      const why =
        (source.status === "error" ? source.message : undefined) ??
        DEGRADED_REASON[source.status] ??
        source.status;
      return source.lastGoodAt === undefined
        ? `${who} didn't answer (${why})`
        : `${who} didn't answer (${why}). Showing its rows from ${relativeTime(source.lastGoodAt)}.`;
    }
  }
};

/** The glyph that marks a toggle whose source is not plainly ok. */
const statusGlyph = (source: BrowseSource, paused: boolean): ReactNode => {
  if (paused) return <Pause size={12} />;
  if (source.status === "loading") return <Clock size={12} />;
  if (DEGRADED_REMOTE_STATUSES.has(source.status)) return <TriangleAlert size={12} />;
  return null;
};

type IdentityActions = ReturnType<typeof useIdentityActions>;

/** The action joined to a toggle: a `Toggle` without `pressed` (its look, no pressed state). */
const PairAction = ({
  busy,
  disabled,
  idle,
  busyLabel,
  ariaLabel,
  onClick,
  ...rest
}: {
  busy: boolean;
  disabled: boolean;
  idle: ReactNode;
  busyLabel: string;
  ariaLabel: string;
  onClick: () => void;
}): ReactNode => (
  <Toggle
    size="sm"
    attached="right"
    disabled={disabled || busy}
    aria-label={busy ? undefined : ariaLabel}
    aria-busy={busy || undefined}
    onClick={onClick}
    {...rest}
  >
    <ButtonProgress busy={busy} idleLabel={idle} busyLabel={busyLabel} />
  </Toggle>
);

const SourceToggle = ({
  source,
  login,
  identities,
  selected,
  onChange,
  disabled,
  singleIdentityMode,
  paused,
  offerSignIn,
  actions,
  keychainRetry,
}: {
  source: BrowseSource;
  login: string;
  identities: readonly IdentityPayload[];
  selected: readonly string[] | null;
  onChange: (next: readonly string[] | null) => void;
  disabled: boolean;
  singleIdentityMode: boolean;
  paused: boolean;
  offerSignIn: boolean;
  actions: IdentityActions;
  keychainRetry: boolean;
}): ReactNode => {
  const { identityKey } = source;
  const pressed = selected !== null && selected.includes(identityKey);
  const signedOut = source.status === "signed-out";
  const notLive = source.status === "not-live";
  const loadingHere = actions.loadingIdentityKeys.includes(identityKey);
  const toggleSelection = (): void => {
    if (singleIdentityMode) {
      if (!pressed) onChange([identityKey]);
      return;
    }
    const base = selected ?? [];
    const next = pressed ? base.filter((id) => id !== identityKey) : [...base, identityKey];
    // The last identity switched off selects All again.
    onChange(next.length === 0 ? null : next);
  };
  const glyph = statusGlyph(source, paused);
  const label = labelOf(identityKey, identities);
  const pair = notLive || (signedOut && offerSignIn && !disabled);
  return (
    <span className={pairClass}>
      <Tooltip content={disabled ? null : sourceNote(source, login, paused, label)}>
        <Toggle
          pressed={pressed}
          size="sm"
          attached={pair ? "left" : "none"}
          variant={notLive ? "ghost" : "default"}
          disabled={disabled || signedOut}
          onPressedChange={toggleSelection}
          data-identity-user={identityKey}
          data-status={source.status}
          {...(paused ? { "data-paused": "" } : {})}
        >
          <span className={markClass}>
            <GitHubMark size={12} />
          </span>
          <IdentityDot tone={identityToneOf(identityKey, identities)} />
          <span className={filterLoginClass}>{shortIdentityName(login, label)}</span>
          {glyph !== null && <span className={statusMarkClass}>{glyph}</span>}
        </Toggle>
      </Tooltip>
      {notLive && (
        <PairAction
          idle="Load"
          busyLabel="Loading…"
          ariaLabel={`Load @${login}`}
          busy={loadingHere}
          disabled={disabled || actions.loadingIdentityKeys.length > 0}
          onClick={() =>
            actions.load(
              identityKey,
              login,
              singleIdentityMode ? () => onChange([identityKey]) : undefined,
            )
          }
          data-identity-load={identityKey}
        />
      )}
      {signedOut && offerSignIn && !disabled && (
        <PairAction
          idle={keychainRetry ? "Try again" : "Settings"}
          busyLabel="Trying…"
          ariaLabel={keychainRetry ? "Try again" : "Settings"}
          busy={keychainRetry && actions.keychainBusy}
          disabled={false}
          onClick={
            keychainRetry ? () => void actions.tryAgain() : () => openExclusiveModal("settings")
          }
        />
      )}
    </span>
  );
};

/**
 * The Identity row: "All identities" plus one toggle per stored identity, in stored order.
 * - `selected` null means All; selecting identities narrows the list (the server marks the rest
 *   "unselected"); switching off the last one selects All.
 * - Each toggle's tooltip says its source's status; a source serving its last good rows says
 *   since when. A source that is not plainly ok carries a glyph; a not-live one is drawn quiet
 *   with Load joined to it.
 * - `listRemaining` is the merged answer's remaining budget. Only the ok source that holds it
 *   (it is the lowest) says the list's automatic refresh is paused because of it, when it is
 *   under the floor; a degraded source under the floor does not pause the list.
 * - "signed-out" disables the toggle; with three or more stored identities it adds Try again
 *   (the keychain refused) or Settings (with two, the list is the single path and the server
 *   lists no signed-out source).
 * - `disabled` (the All involvement filter reads one identity, `readsAs`) disables the row; its
 *   tooltip says which.
 */
export const BrowseIdentityFilter = ({
  sources,
  selected,
  onChange,
  disabled = false,
  singleIdentityMode = false,
  readsAs,
}: {
  sources: readonly BrowseSource[];
  selected: readonly string[] | null;
  onChange: (next: readonly string[] | null) => void;
  disabled?: boolean;
  /** Single-identity mode (`All` filter): disables "All identities" and lets the user pick one identity. */
  singleIdentityMode?: boolean;
  listRemaining?: number | null;
  readsAs?: string | null;
}): ReactNode => {
  const auth = useCachedAuth();
  const identities = auth?.identities ?? NO_IDENTITIES;
  const actions = useIdentityActions();
  const allToggle = (
    <Toggle
      pressed={!singleIdentityMode && selected === null}
      size="sm"
      disabled={disabled || singleIdentityMode}
      onPressedChange={() => onChange(null)}
    >
      All identities
    </Toggle>
  );
  return (
    <Tooltip
      content={
        disabled
          ? `The All filter reads as ${readsAs === null || readsAs === undefined ? "one identity" : `@${readsAs}`} only`
          : null
      }
    >
      <div
        className={filterRowClass}
        role="group"
        aria-label="Identity"
        data-identity-filter=""
        {...(disabled ? { "aria-disabled": true } : {})}
        {...(singleIdentityMode ? { "data-single-identity-mode": "" } : {})}
      >
        <span className={filterLabelClass}>Identity</span>
        {singleIdentityMode ? (
          <Tooltip content="All PRs searches one identity at a time">{allToggle}</Tooltip>
        ) : (
          allToggle
        )}
        {sources.map((source) => (
          <SourceToggle
            key={source.identityKey}
            source={source}
            login={loginOf(source.identityKey, identities)}
            identities={identities}
            selected={selected}
            onChange={onChange}
            disabled={disabled}
            singleIdentityMode={singleIdentityMode}
            paused={
              source.status === "ok" &&
              typeof source.remaining === "number" &&
              source.remaining < BUDGET_FLOOR
            }
            offerSignIn={sources.length >= 3}
            actions={actions}
            keychainRetry={auth?.keychainRetry === true}
          />
        ))}
      </div>
    </Tooltip>
  );
};

/**
 * Compact status bar shown when one or more selected identities are degraded (low API budget,
 * rate-limited, offline, or error) while other identities stay live: names each affected
 * identity (using its configured label), why it is paused/out of date, how old its shown rows
 * are (`lastGoodAt`), and when its budget resets if known.
 */
export const BrowseStaleSourcesNotice = ({
  sources,
}: {
  sources: readonly BrowseSource[];
}): ReactNode => {
  const identities = useStoredIdentities();
  const stale = sources.filter((source) => DEGRADED_REMOTE_STATUSES.has(source.status));
  if (stale.length === 0) return null;
  return (
    <Notice role="status" data-stale-sources-notice="">
      <Stack gap="1">
        {stale.map((source) => {
          const login = loginOf(source.identityKey, identities);
          const label = labelOf(source.identityKey, identities);
          const who = fullIdentityName(login, label);
          // GitHub's own reason, as the single-identity banner words it; SSO links to its
          // authorization page there too.
          const message = source.status === "error" ? source.message : undefined;
          const reason =
            source.code === "sso-required" && source.url && message ? (
              <a href={source.url} target="_blank" rel="noreferrer">
                {message}
              </a>
            ) : (
              (message ?? staleReasonText(source.status))
            );
          const freshness =
            source.lastGoodAt !== undefined
              ? `showing results from ${relativeTime(source.lastGoodAt)}`
              : "no cached rows";
          const resetHint = formatResetUntil(source.resetAt);
          return (
            <div
              key={source.identityKey}
              className={staleNoticeRowClass}
              data-stale-source={source.identityKey}
            >
              <span className={staleGlyphClass} aria-hidden="true">
                <TriangleAlert size={12} />
              </span>
              <span className={staleNoticeWhoClass}>
                <IdentityDot tone={identityToneOf(source.identityKey, identities)} />
                {who}
              </span>
              <span>
                — {reason}; {freshness}
                {resetHint ? ` (${resetHint})` : ""}.
              </span>
            </div>
          );
        })}
      </Stack>
    </Notice>
  );
};

/**
 * What the table area shows when every selected source is not-live or signed-out: a prompt
 * naming them, with Load for each not-live one (and what it does) and a way back to all
 * identities (M8).
 */
export const BrowseIdentityPrompt = ({
  sources,
  onShowAll,
}: {
  sources: readonly BrowseSource[];
  onShowAll: () => void;
}): ReactNode => {
  const identities = useStoredIdentities();
  const actions = useIdentityActions();
  const waiting = sources.filter(
    (source) => source.status === "not-live" || source.status === "signed-out",
  );
  return (
    <div className={promptClass} data-identity-prompt="">
      {waiting.map((source) => {
        const login = loginOf(source.identityKey, identities);
        const loadingHere = actions.loadingIdentityKeys.includes(source.identityKey);
        return (
          <Fragment key={source.identityKey}>
            <span>
              {source.status === "not-live"
                ? `@${login} isn't loaded yet. Load reads its saved sign-in.`
                : `@${login} needs to sign in again.`}
            </span>
            {source.status === "not-live" && (
              <Button
                size="sm"
                disabled={actions.loadingIdentityKeys.length > 0}
                aria-label={loadingHere ? undefined : `Load @${login}`}
                onClick={() => actions.load(source.identityKey, login)}
              >
                <ButtonProgress busy={loadingHere} idleLabel="Load" busyLabel="Loading…" />
              </Button>
            )}
          </Fragment>
        );
      })}
      <Button size="sm" onClick={onShowAll}>
        Show all identities
      </Button>
    </div>
  );
};

/** The Load more caption when a source failed on that page: its rows continue on the next click. */
export const BrowseLoadMoreNote = ({
  identityKeys,
}: {
  identityKeys: readonly string[];
}): ReactNode => {
  const identities = useStoredIdentities();
  const names = identityKeys
    .map((identityKey) => `@${loginOf(identityKey, identities)}`)
    .join(" and ");
  return <span data-identity-load-more-note="">{names} didn't answer; Load more tries again</span>;
};
