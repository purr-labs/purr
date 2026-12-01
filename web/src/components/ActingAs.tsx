import type { ReactNode } from "react";
import type { PrRefPayload } from "@purr/api-types";
import { css } from "styled-system/css";
import { useActingLogin } from "../queries/auth.ts";
import { Text } from "@/ui";

const actingAsClass = css({
  display: "inline-flex",
  flex: "[1 1 0]",
  minWidth: "[5rem]",
  maxWidth: "[14rem]",
  alignItems: "center",
  justifyContent: "flex-end",
});

/**
 * The identity a write row posts as, named next to its primary button: its
 * PR's tab identity (spec §7). Nothing while signed out.
 */
export const ActingAs = ({ pr }: { pr: PrRefPayload | null }): ReactNode => {
  const login = useActingLogin(pr);
  if (login === null) return null;
  return (
    <span className={actingAsClass} title={`@${login}`} data-acting-as="">
      <Text size="caption" tone="muted" truncate>
        as @{login}
      </Text>
    </span>
  );
};
