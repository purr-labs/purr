// The AI routes about no change: this computer's settings, which say who answers. They reach no
// account and no host.

import type { AiSettingsPayload, AiTestResult } from "@purr/api-types";
import type { RouteHandler } from "../http.ts";
import { AiRefusedError } from "./refusal.ts";
import { keyBodyOf, providerBodyOf, settingsBodyOf } from "./routes.ts";
import type { AiSettings } from "./settings.ts";

export interface AiInstallDeps {
  /** Who answers; undefined for a server that offers no AI. */
  readonly settings: AiSettings | undefined;
  /** Ends the conversations whose key was replaced or removed (`ChangeConversations.sweep`). */
  readonly sweep: () => void;
}

export const createAiInstallRoutes = ({
  settings,
  sweep,
}: AiInstallDeps): Readonly<Record<string, RouteHandler>> => {
  const aiSettings = (): AiSettings => {
    if (!settings) throw new AiRefusedError("ai-not-set-up");
    return settings;
  };
  return {
    "GET /api/ai/settings": async (): Promise<AiSettingsPayload> => aiSettings().payload(),

    "PUT /api/ai/settings": async (_url, body): Promise<AiSettingsPayload> => {
      await aiSettings().update(settingsBodyOf(body));
      return aiSettings().payload();
    },

    "PUT /api/ai/key": async (_url, body): Promise<AiSettingsPayload> => {
      const { provider, key } = keyBodyOf(body);
      await aiSettings().setKey(provider, key).finally(sweep);
      return aiSettings().payload();
    },

    "DELETE /api/ai/key": async (_url, body): Promise<AiSettingsPayload> => {
      // Also when the keychain kept the key: it is not used any more.
      await aiSettings().removeKey(providerBodyOf(body).provider).finally(sweep);
      return aiSettings().payload();
    },

    /** Asks the provider a short question, which its vendor charges like any other. */
    "POST /api/ai/test": async (_url, body): Promise<AiTestResult> =>
      await aiSettings().test(providerBodyOf(body).provider),
  };
};
