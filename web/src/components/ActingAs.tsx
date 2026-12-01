import type { ReactNode } from "react";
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

/** The identity a write row posts as, named next to its primary button. Nothing while signed out. */
export const ActingAs = (): ReactNode => {
  const login = useActingLogin();
  if (login === null) return null;
  return (
    <span className={actingAsClass} title={`@${login}`} data-acting-as="">
      <Text size="caption" tone="muted" truncate>
        as @{login}
      </Text>
    </span>
  );
};
