// The model and effort of an agent, as it tells them over the Agent Client Protocol: a list of
// options, some of whose categories say what they are about.
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import type { AiOption, AiOptionsPayload } from "@purr/api-types";

import type { Answering } from "../providers/provider.ts";

/** What an agent told of its options; it always tells all of them. */
export type Told = readonly SessionConfigOption[] | null | undefined;

export interface AgentOption {
  /** What the agent calls the option itself. */
  configId: string;
  current: AiOption;
  choices: AiOption[];
}

/** The agent's model or effort, and what else it could be; null when it does not tell. */
export const optionIn = (told: Told, category: "model" | "thought_level"): AgentOption | null => {
  for (const option of told ?? []) {
    if (option.category !== category || option.type !== "select") continue;
    const choices = option.options
      .flatMap((one) => ("options" in one ? one.options : [one]))
      .map(({ value, name }) => ({ id: value, name }));
    const { currentValue: id } = option;
    const current = choices.find((one) => one.id === id) ?? { id, name: id };
    return { configId: option.id, current, choices };
  }
  return null;
};

/** Which modes the session is in: one, unless the agent has several or none. */
export const modesIn = (told: Told): unknown[] =>
  (told ?? [])
    .filter(({ category }) => category === "mode")
    .map(({ currentValue }) => currentValue);

export const answeringIn = (told: Told): Answering => {
  const model = optionIn(told, "model")?.current;
  const effort = optionIn(told, "thought_level")?.current;
  return {
    model: model?.id ?? null,
    modelName: model?.name ?? null,
    effort: effort?.id ?? null,
    effortName: effort?.name ?? null,
  };
};

/** What there is to choose, from what an agent tells `now`, and before anything was chosen. */
export const optionsIn = (now: Told, own: Told): AiOptionsPayload => {
  const { modelName, effortName } = answeringIn(own);
  return {
    models: optionIn(now, "model")?.choices ?? [],
    efforts: optionIn(now, "thought_level")?.choices ?? [],
    own: { model: modelName, effort: effortName },
  };
};
