import { DEMO_PROVIDER, type DemoTourPayload, type SessionPayload } from "@purr/api-types";

/** The tour's steps, in the order it offers them. */
export const TOUR_STEP_IDS = [
  "marks",
  "commits",
  "rebase",
  "inbox",
  "moved",
  "intel",
  "flow",
  "merge",
] as const;

export type TourStepId = (typeof TOUR_STEP_IDS)[number];

export const isTourStepId = (value: unknown): value is TourStepId =>
  typeof value === "string" && (TOUR_STEP_IDS as readonly string[]).includes(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * The tour the session's provider carries, or null when it carries none: read from the
 * provider's own fields, so a change offers the tour by what its session says, not by its name.
 */
export const demoTourOf = (session: SessionPayload | undefined): DemoTourPayload | null => {
  const fields = session?.provider?.[DEMO_PROVIDER];
  if (!isRecord(fields) || !isRecord(fields.targets)) return null;
  if (typeof fields.pushed !== "boolean" || typeof fields.merged !== "boolean") return null;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own DemoTourPayload, checked by its state and targets
  return fields as unknown as DemoTourPayload;
};
