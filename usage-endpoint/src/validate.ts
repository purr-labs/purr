import { usageReportSchema, type UsageReport } from "@purr/usage-wire";

/** A yes/no check: `validate` builds no result object, unlike `safeParse`. */
export const isValidReport = (body: unknown): body is UsageReport =>
  usageReportSchema.validate(body);
