import { useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import { css, cva } from "styled-system/css";

import type { ScopeStepPayload, VerifiedOpKind } from "@purr/api-types";
import { Badge, type BadgeTone, Spacer, Text, Tooltip } from "@/ui";

import { toggleOpStepReviewed, toggleScopeStep } from "../actions.ts";
import { useScopeOps } from "../queries.ts";
import { useUi } from "../store.ts";
import { ChurnWidget } from "./ChurnWidget.tsx";

const OP_KIND_LABEL: Record<VerifiedOpKind, string> = {
  move_span: "Move",
  rename_id: "Rename",
  delete_span: "Delete",
};

const OP_KIND_TONE: Record<VerifiedOpKind, BadgeTone> = {
  move_span: "accent",
  rename_id: "done",
  delete_span: "danger",
};

const wrapItemClass = css({
  listStyle: "none",
  paddingLeft: "6",
  paddingRight: "2",
  paddingBottom: "2",
});

const listClass = css({
  listStyle: "none",
  paddingTop: "0",
  paddingRight: "0",
  paddingBottom: "0",
  paddingLeft: "3",
  borderLeftWidth: "1px",
  borderLeftStyle: "solid",
  borderLeftColor: "border.muted",
  display: "flex",
  flexDirection: "column",
  gap: "1",
});

const stepRowRecipe = cva({
  base: {
    display: "grid",
    gridTemplateColumns: "[1fr auto]",
    alignItems: "center",
    gap: "1.5",
    borderRadius: "sm",
    paddingRight: "1",
  },
  variants: {
    active: {
      true: {
        background: "selection.quiet",
      },
      false: {
        "&:hover": {
          background: "selection.quiet",
        },
      },
    },
    superseded: {
      true: {
        opacity: "[0.6]",
      },
      false: {},
    },
  },
  defaultVariants: {
    active: false,
    superseded: false,
  },
});

const selectButtonClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  minWidth: "[0]",
  width: "[100%]",
  textAlign: "left",
  border: "none",
  background: "transparent",
  color: "text",
  paddingBlock: "1.5",
  paddingInline: "2",
  cursor: "pointer",
  fontSize: "small",
});

const countRecipe = cva({
  base: {
    fontSize: "small",
    fontVariantNumeric: "tabular-nums",
    color: "text.muted",
    flex: "none",
  },
  variants: {
    done: {
      true: {
        color: "green",
      },
      false: {},
    },
  },
  defaultVariants: {
    done: false,
  },
});

const markButtonRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "[20px]",
    height: "[20px]",
    borderRadius: "sm",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border.muted",
    background: "transparent",
    color: "text.muted",
    cursor: "pointer",
    flex: "none",
    "&:hover": {
      background: "control.bg",
      color: "text",
    },
  },
  variants: {
    done: {
      true: {
        color: "green",
        borderColor: "green",
      },
      false: {},
    },
  },
  defaultVariants: {
    done: false,
  },
});

const supersededToggleClass = css({
  alignSelf: "flex-start",
  border: "none",
  background: "transparent",
  color: "text.muted",
  fontSize: "small",
  paddingBlock: "1",
  paddingInline: "2",
  cursor: "pointer",
  borderRadius: "sm",
  "&:hover": {
    background: "control.bg",
    color: "text",
  },
});

const renderStepBadge = (step: ScopeStepPayload): ReactNode => {
  if (step.kind === "residual") {
    return (
      <Badge size="sm" variant="subtle" tone="neutral">
        Residual
      </Badge>
    );
  }
  return (
    <Badge size="sm" variant="subtle" tone={OP_KIND_TONE[step.opKind]}>
      {OP_KIND_LABEL[step.opKind]}
    </Badge>
  );
};

export const ScopeOpsSublist = ({ scope }: { scope: string }): ReactNode => {
  const { data } = useScopeOps(scope);
  const activeStep = useUi((state) => state.activeStep);
  const [showSuperseded, setShowSuperseded] = useState(false);

  if (!data || data.steps.length === 0) return null;

  const supersededCount = data.steps.filter((s) => s.kind === "op" && s.superseded).length;
  const visibleSteps = showSuperseded
    ? data.steps
    : data.steps.filter((s) => !(s.kind === "op" && s.superseded));

  if (visibleSteps.length === 0 && supersededCount === 0) return null;

  return (
    <li data-ops-sublist-wrap="" role="presentation" className={wrapItemClass}>
      <ul
        data-ops-sublist=""
        data-scope={scope}
        role="list"
        aria-label="Operations"
        className={listClass}
      >
        {visibleSteps.map((step) => {
          const isActive = activeStep === step.stepId;
          const isSuperseded = step.kind === "op" && step.superseded;
          const allReviewed = step.fileCount > 0 && step.reviewedCount === step.fileCount;
          const collisionCount =
            step.kind === "op" && (step.preExistingTargetCount ?? 0) > 0
              ? step.preExistingTargetCount!
              : 0;
          return (
            <li
              key={step.stepId}
              data-ops-row=""
              data-step-id={step.stepId}
              data-op-kind={step.kind === "op" ? step.opKind : "residual"}
              data-active={isActive ? "true" : undefined}
              className={stepRowRecipe({ active: isActive, superseded: isSuperseded })}
            >
              <button
                type="button"
                data-ops-select=""
                aria-pressed={isActive}
                className={selectButtonClass}
                onClick={(event) => {
                  event.stopPropagation();
                  toggleScopeStep(step.stepId);
                }}
              >
                {renderStepBadge(step)}
                <Text as="span" size="small" truncate>
                  {step.title}
                </Text>
                {collisionCount > 0 && (
                  <Tooltip
                    content={`${collisionCount} pre-existing occurrence(s) untouched by this rename`}
                  >
                    <Badge size="sm" variant="subtle" tone="warning" data-ops-collision="">
                      {collisionCount} existing
                    </Badge>
                  </Tooltip>
                )}
                {step.kind === "op" && step.sitesRenamed !== undefined && (
                  <Text as="span" size="small" tone="muted" data-ops-sites="">
                    {step.sitesRenamed} sites
                  </Text>
                )}
                <Spacer />
                <ChurnWidget additions={step.additions} deletions={step.deletions} />
                <span data-ops-count="" className={countRecipe({ done: allReviewed })}>
                  {step.reviewedCount}/{step.fileCount}
                </span>
              </button>
              <Tooltip content={allReviewed ? "Unmark step reviewed" : "Mark step reviewed"}>
                <button
                  type="button"
                  data-ops-mark-reviewed=""
                  aria-label={
                    allReviewed ? `Unmark ${step.title} reviewed` : `Mark ${step.title} reviewed`
                  }
                  aria-pressed={allReviewed}
                  className={markButtonRecipe({ done: allReviewed })}
                  onClick={(event) => {
                    event.stopPropagation();
                    void toggleOpStepReviewed(scope, step.stepId, !allReviewed);
                  }}
                >
                  <Check size={12} aria-hidden="true" />
                </button>
              </Tooltip>
            </li>
          );
        })}
        {supersededCount > 0 && (
          <li role="presentation">
            <button
              type="button"
              data-ops-superseded-toggle=""
              aria-expanded={showSuperseded}
              className={supersededToggleClass}
              onClick={() => setShowSuperseded((v) => !v)}
            >
              {showSuperseded
                ? `Hide ${supersededCount} superseded`
                : `Show ${supersededCount} superseded`}
            </button>
          </li>
        )}
      </ul>
    </li>
  );
};
