// The AI routes about no change: this computer's settings, which say who answers. They reach no
// account and no host.

import type {
  AiChosenPayload,
  AiDeletedPayload,
  AiOptionsPayload,
  AiSettingsPayload,
  AiTestResult,
} from "@purr/api-types";
import type { EventBroker } from "../events.ts";
import type { RouteHandler } from "../http.ts";
import type { AiConversations } from "./conversations.ts";
import type { OpenChanges } from "./openChanges.ts";
import { AiRefusedError } from "./refusal.ts";
import { keyBodyOf, optionsBodyOf, testBodyOf, settingsBodyOf, vendorBodyOf } from "./routes.ts";
import type { SavedConversations } from "./saved.ts";
import type { AiSettings } from "./settings.ts";

export interface AiInstallDeps {
  /** Who answers; undefined for a server that offers no AI. */
  readonly settings: AiSettings | undefined;
  /** Ends the conversations whose key was replaced or removed (`ChangeConversations.sweep`). */
  readonly sweep: () => void;
  readonly conversations: Pick<AiConversations, "removeEverything">;
  readonly saved: Pick<SavedConversations, "hasAny">;
  readonly openChanges: Pick<OpenChanges, "here">;
  readonly events: Pick<EventBroker, "publishAiChanged">;
}

export const createAiInstallRoutes = ({
  settings,
  sweep,
  conversations,
  saved,
  openChanges,
  events,
}: AiInstallDeps): Readonly<Record<string, RouteHandler>> => {
  const aiSettings = (): AiSettings => {
    if (!settings) throw new AiRefusedError("ai-not-set-up");
    return settings;
  };
  return {
    "GET /api/ai/provider": async (): Promise<AiChosenPayload> => ({
      provider: aiSettings().chosen(),
      hasSaved: saved.hasAny(),
    }),

    "GET /api/ai/settings": async (): Promise<AiSettingsPayload> => await aiSettings().payload(),

    "POST /api/ai/options": async (_url, body): Promise<AiOptionsPayload> =>
      await aiSettings().options(optionsBodyOf(body)),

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

    /** Deletes every saved question, but those of changes another purr has. */
    "DELETE /api/ai/conversations": async (): Promise<AiDeletedPayload> => {
      const deleted = await conversations.removeEverything();
      for (const locator of openChanges.here()) events.publishAiChanged({ locator });
      return deleted;
    },

    /** Asks the provider a short question, which costs what any other does. */
    "POST /api/ai/test": async (_url, body): Promise<AiTestResult> =>
      await aiSettings().test(testBodyOf(body)),
  };
};
