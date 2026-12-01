// The identity chip at the front of the PR capsule (spec §8.2, §12): the
// GitHub mark and the login this tab acts as, opening the per-tab identity
// switcher. Rendered only when the tab has another identity to switch to
// (`acting.choices`), so with one identity signed in nothing appears and the
// capsule looks as it did before tabs had identities. Until the tab has had a
// choice only the gate mounts (`IdentityChip`), reading the acting answer.
//
// The switcher is a controlled menu: its `open` is the store's
// `identityMenuOpenFor`, so the palette's "Switch this tab's identity…" opens
// it without a DOM query. Choosing an identity runs the PR's switch
// (`useSwitchActing`); the server decides what may be chosen (`choices`).
//
// While the PR has a write in flight the chip is disabled: a switch resets
// the PR's mutations, and a write still posting must not be forgotten.
//
// When the server reports a choice remembered for the PR's repo or owner
// (`acting.remembered`), the menu ends with "Forget @x for …", which forgets
// exactly the choice shown (`useForgetRemembered`).
import { useEffect, type ReactNode } from "react";
import { useIsMutating } from "@tanstack/react-query";
import type { PrActingPayload, PrRefPayload } from "@purr/api-types";
import { css } from "styled-system/css";

import {
  Chip,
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
  Tooltip,
} from "@/ui";
import { failureToast } from "../actions.ts";
import { useDismissible } from "../lib/dismissStack.ts";
import { isMacDesktopShell } from "../lib/shell.ts";
import {
  actingSwitchKey,
  hasIdentityChoices,
  pendingWritesFilter,
  useActing,
  useForgetRemembered,
  useIdentityChoicesSeen,
  useSwitchActing,
} from "../queries/acting.ts";
import { prKey } from "../queries/keys.ts";
import { dismissDiscoveryHint, setIdentityMenuOpenFor, useUi } from "../store.ts";
import { GitHubMark } from "./icons/GitHubMark.tsx";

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
const loginClass = css({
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

const menuPopupClass = css({
  minWidth: "[200px]",
  maxWidth: "[360px]",
});

const menuLoginClass = css({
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

/** Whether the PR has a write still pending (its switch aside). */
const usePendingWrites = (pr: PrRefPayload): boolean => useIsMutating(pendingWritesFilter(pr)) > 0;

/** The chip and its switcher, mounted by `IdentityChip` once the tab has had a choice. */
const IdentityChipMenu = ({
  pr,
  acting,
}: {
  pr: PrRefPayload;
  acting: PrActingPayload | undefined;
}): ReactNode => {
  const key = prKey(pr);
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
  const { userId, login } = acting;
  const identities = [{ userId, login }, ...acting.choices];
  const remembered = acting.remembered ?? null;
  const forgetLabel =
    remembered === null
      ? null
      : remembered.scope === "repo"
        ? `Forget @${remembered.login} for ${pr.repo}`
        : `Forget @${remembered.login} for everything under ${pr.owner}`;
  const forgetTitle =
    remembered === null
      ? undefined
      : remembered.scope === "repo"
        ? `${pr.owner}/${pr.repo}`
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
                This tab acts as <span className={nowrapClass}>@{login}</span>
              </>
            )
          }
          suppressed={open}
        >
          <MenuTrigger
            className={triggerClass}
            disabled={disabled}
            data-identity-chip=""
            aria-label={`This tab acts as @${login}`}
            {...macNoDrag}
          >
            <Chip interactive>
              <span className={markClass}>
                <GitHubMark size={12} />
              </span>
              <span data-identity-login="" className={loginClass}>
                {login}
              </span>
            </Chip>
          </MenuTrigger>
        </Tooltip>
        <MenuPortal>
          <MenuPositioner side="bottom" align="start" sideOffset={6} className={menuLayerClass}>
            <MenuPopup tone="pop" className={menuPopupClass} data-identity-menu="">
              <MenuGroup>
                <MenuGroupLabel>This tab acts as</MenuGroupLabel>
                <MenuRadioGroup
                  value={userId}
                  onValueChange={(value: unknown) => {
                    if (typeof value !== "string" || value === userId) return;
                    switchActing.mutate(
                      { userId: value },
                      {
                        onError: (error: unknown) =>
                          failureToast("Couldn't switch this tab's identity", error),
                      },
                    );
                  }}
                >
                  {identities.map((identity) => (
                    <MenuRadioItem
                      key={identity.userId}
                      value={identity.userId}
                      disabled={disabled}
                      icon={<GitHubMark size={12} />}
                      label={<span className={menuLoginClass}>@{identity.login}</span>}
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
                          failureToast("Couldn't forget the remembered identity", error),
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
 * The chip's gate: with one identity it reads the acting answer and nothing
 * else, so none of the chip's parts mount (`useIdentityChoicesSeen`).
 */
export const IdentityChip = ({ pr }: { pr: PrRefPayload }): ReactNode => {
  const acting = useActing(pr);
  return useIdentityChoicesSeen(acting) ? <IdentityChipMenu pr={pr} acting={acting} /> : null;
};
