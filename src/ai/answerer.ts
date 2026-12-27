// Who can answer, by name, and what may be chosen for each: the same whether it comes from the
// settings page or with a question.
import {
  AI_AGENTS,
  AI_EFFORTS,
  AI_VENDORS,
  type AiAgentId,
  type AiApiEffort,
  type AiChoice,
  type AiProviderId,
} from "@purr/api-types";
import { z } from "zod";

export const providerId = z.enum([...AI_VENDORS, ...AI_AGENTS]);

export const isProvider = (id: string): id is AiProviderId => providerId.safeParse(id).success;

export const isAgent = (id: AiProviderId): id is AiAgentId =>
  AI_AGENTS.some((agent) => agent === id);

/** An effort as the reader reads it. */
export const effortName = (effort: AiApiEffort): string =>
  effort.charAt(0).toUpperCase() + effort.slice(1);

/** Agents name some of their models with brackets. */
const isName = (name: string): boolean => /^[\w.:@/[\]-]{1,100}$/.test(name);

/** Why `choice` cannot be one for `id`; null when it can, as far as purr knows. */
export const choiceProblem = (id: AiProviderId, { model, effort }: AiChoice): string | null => {
  if (typeof model === "string" && !isName(model)) return "This is not a model's name.";
  if (typeof effort !== "string") return null;
  const known = isAgent(id) ? isName(effort) : AI_EFFORTS.some((one) => one === effort);
  return known ? null : "This is not an effort it knows.";
};
