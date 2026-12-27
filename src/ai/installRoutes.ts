// The AI routes about no change: this computer's settings, which say who answers. They reach no
// account and no host.

import type {
  AiChosenPayload,
  AiOptionsPayload,
  AiSettingsPayload,
  AiTestResult,
} from "@purr/api-types";
import type { RouteHandler } from "../http.ts";
import { AiRefusedError } from "./refusal.ts";
import {
  keyBodyOf,
  optionsAskedOf,
  providerBodyOf,
  settingsBodyOf,
  vendorBodyOf,
} from "./routes.ts";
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
    "GET /api/ai/provider": async (): Promise<AiChosenPayload> => ({
      provider: aiSettings().chosen(),
    }),

    "GET /api/ai/settings": async (): Promise<AiSettingsPayload> => await aiSettings().payload(),

    "GET /api/ai/options": async (url): Promise<AiOptionsPayload> => {
      const { provider, model, again } = optionsAskedOf(url);
      return await aiSettings().options(provider, model, again);
    },

    "PUT /api/ai/settings": async (_url, body): Promise<AiSettingsPayload> => {
      await aiSettings().update(settingsBodyOf(body)).finally(sweep);
      return await aiSettings().payload();
    },

    "PUT /api/ai/key": async (_url, body): Promise<AiSettingsPayload> => {
      const { provider, key } = keyBodyOf(body);
      await aiSettings().setKey(provider, key).finally(sweep);
      return await aiSettings().payload();
    },

    "DELETE /api/ai/key": async (_url, body): Promise<AiSettingsPayload> => {
      // Also when the keychain kept the key: it is not used any more.
      await aiSettings().removeKey(vendorBodyOf(body).provider).finally(sweep);
      return await aiSettings().payload();
    },

    /** Asks the provider a short question, which costs what any other does. */
    "POST /api/ai/test": async (_url, body): Promise<AiTestResult> => {
      const { provider, expected } = providerBodyOf(body);
      return await aiSettings().test(provider, expected);
    },
  };
};
