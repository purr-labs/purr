import type { ReactNode } from "react";
import { Check, X } from "lucide-react";
import { css } from "styled-system/css";

import { Button, IconButton, Text } from "@/ui";
import { switchScope } from "../actions.ts";
import { carryOverLine } from "../lib/carryOver.ts";
import { shouldShowRebaseCarryOverHint } from "../lib/discovery.ts";
import { sinceScopeOf } from "../lib/scope.ts";
import { useSession } from "../queries.ts";
import { dismissDiscoveryHint, openHelpTab, openSinceNotice, useUi } from "../store.ts";

const bannerClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "4",
  paddingBlock: "4",
  paddingInline: "4.5",
  background: "[color-mix(in srgb, {colors.green} 9%, {colors.bg.sunken})]",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  fontSize: "caption",
  lineHeight: "[1.4]",
  color: "text",
  flex: "none",
});

const leadGroupClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  minWidth: "[0]",
  flex: "[1]",
});

const badgeClass = css({
  width: "[16px]",
  height: "[16px]",
  borderRadius: "full",
  background: "primary",
  color: "primary.fg",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  flex: "none",
});

const summaryTextClass = css({
  minWidth: "[0]",
});

const actionsGroupClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  flex: "none",
});

export const RebaseCarryOverBanner = (): ReactNode => {
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const showDiscoveryHints = useUi((state) => state.showDiscoveryHints);
  const dismissedHints = useUi((state) => state.dismissedHints);

  if (!session) return null;

  const currentScope = scope ?? "head";
  const { summary } = session;

  if (
    !shouldShowRebaseCarryOverHint({
      scope: currentScope,
      summary,
      dismissedHints,
      showDiscoveryHints,
    })
  ) {
    return null;
  }

  const carryOver = summary.carryOver;
  if (!carryOver) return null;

  const changedCount = summary.changedSinceReview.length;
  const sinceScope = sinceScopeOf(session);
  const canReviewChanges = changedCount > 0 || sinceScope !== null;

  return (
    <div role="status" data-discovery-hint="rebase-carryover" className={bannerClass}>
      <div className={leadGroupClass}>
        <span className={badgeClass} aria-hidden="true">
          <Check size={10} aria-hidden="true" />
        </span>
        <span className={summaryTextClass}>
          {summary.reviewed > 0 && changedCount > 0 ? (
            <>
              <Text as="strong" size="caption" weight="semibold">
                Push carried over your review ({summary.reviewed}/{summary.total} files reviewed)
              </Text>
              {" — "}
              {changedCount === 1 ? "1 file" : `${changedCount} files`} changed since review.
            </>
          ) : (
            <Text as="strong" size="caption" weight="semibold">
              {carryOverLine(carryOver)}
            </Text>
          )}
        </span>
      </div>
      <div className={actionsGroupClass}>
        {canReviewChanges && (
          <Button
            size="sm"
            onClick={() => {
              dismissDiscoveryHint("rebase-carryover");
              if (changedCount > 0) {
                openSinceNotice();
              } else if (sinceScope !== null) {
                switchScope(sinceScope);
              }
            }}
          >
            Review changes
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            dismissDiscoveryHint("rebase-carryover");
            openHelpTab("guide");
          }}
        >
          How it works
        </Button>
        <IconButton
          variant="ghost"
          size="xs"
          aria-label="Dismiss carry-over notice"
          onClick={() => dismissDiscoveryHint("rebase-carryover")}
          icon={<X size={12} aria-hidden="true" />}
        />
      </div>
    </div>
  );
};
