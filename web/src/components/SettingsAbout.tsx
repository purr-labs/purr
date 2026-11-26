// Settings' footer: the installed version and the legal documents. All three
// links go through `/legal/*` in src/server.ts, which serves the copies
// bundled with this version so they work offline and behind firewalls.
import { type ReactNode } from "react";
import { css } from "styled-system/css";

import { Text } from "@/ui";

const footerClass = css({
  paddingTop: "4",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline",
});

const linkClass = css({
  color: "accent",
});

const LEGAL_LINKS = [
  { href: "/legal/EULA.md", label: "License agreement" },
  { href: "/legal/PRIVACY.md", label: "Privacy notice" },
  { href: "/legal/THIRD_PARTY_NOTICES.md", label: "Third-party notices" },
];

export const SettingsAbout = (): ReactNode => (
  <div className={footerClass} data-settings-version="">
    <Text as="div" size="caption" tone="muted">
      {typeof __PURR_VERSION__ !== "undefined" && (
        <>
          <Text as="span" size="caption" tone="muted" mono>
            purr v{__PURR_VERSION__}
          </Text>
          {" · "}
        </>
      )}
      {LEGAL_LINKS.map(({ href, label }, index) => (
        <span key={href}>
          {index > 0 && " · "}
          <a href={href} target="_blank" rel="noreferrer" className={linkClass}>
            {label}
          </a>
        </span>
      ))}
    </Text>
  </div>
);
