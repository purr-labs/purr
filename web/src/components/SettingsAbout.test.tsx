import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { SettingsAbout } from "./SettingsAbout.tsx";

describe("SettingsAbout", () => {
  it("renders the running version and the three legal links", () => {
    render(<SettingsAbout />);
    expect(screen.getByText(`purr v${__PURR_VERSION__}`)).toBeTruthy();

    const eulaLink = screen.getByRole("link", { name: "License agreement" });
    expect(eulaLink.getAttribute("href")).toBe("/legal/EULA.md");
    expect(eulaLink.getAttribute("target")).toBe("_blank");

    const privacyLink = screen.getByRole("link", { name: "Privacy notice" });
    expect(privacyLink.getAttribute("href")).toBe("/legal/PRIVACY.md");
    expect(privacyLink.getAttribute("target")).toBe("_blank");

    const noticesLink = screen.getByRole("link", { name: "Third-party notices" });
    expect(noticesLink.getAttribute("href")).toBe("/legal/THIRD_PARTY_NOTICES.md");
    expect(noticesLink.getAttribute("target")).toBe("_blank");
  });
});
