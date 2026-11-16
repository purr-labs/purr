import type { ReactNode } from "react";
import { css } from "styled-system/css";
import { Stack } from "styled-system/jsx";
import { button } from "styled-system/recipes";

const scratchBoxClass = css({
  display: "flex",
});

export function Scratch({ children }: { children?: ReactNode }) {
  return (
    <div data-testid="scratch-box" className={scratchBoxClass}>
      {children}
    </div>
  );
}

export function PandaScratch({ children }: { children?: ReactNode }) {
  return (
    <Stack gap="3">
      <button
        type="button"
        className={button({ variant: "primary", size: "sm" })}
        data-testid="panda-btn"
      >
        <span className={css({ color: "primary.fg", fontWeight: "semibold" })}>{children}</span>
      </button>
    </Stack>
  );
}
