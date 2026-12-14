import type { ReactNode } from "react";
import { css } from "styled-system/css";
import { Stack, Text } from "@/ui";
import { DemoOfferFooter } from "./DemoOffer.tsx";
import { SignInOptions } from "./SignInOptions.tsx";

const containerClass = css({
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  flex: "[1]",
  padding: "6",
  background: "bg.sunken",
});

const cardClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "6",
  width: "full",
  maxWidth: "[480px]",
  padding: "6",
  background: "bg.raised",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "lg",
});

export const SignIn = (): ReactNode => {
  return (
    <main data-signin="" className={containerClass} aria-label="Sign in to GitHub">
      <div className={cardClass}>
        <Stack gap="1">
          <div role="heading" aria-level={2}>
            <Text size="body" weight="semibold">
              Sign in to GitHub
            </Text>
          </div>
          <Text as="div" size="body" tone="muted">
            Choose how purr connects to GitHub.
          </Text>
        </Stack>
        <SignInOptions />
        <DemoOfferFooter />
      </div>
    </main>
  );
};
