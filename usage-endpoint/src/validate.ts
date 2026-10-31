import { usagePingSchema, type UsagePing } from "@purr/usage-wire";

/** A yes/no check: `validate` builds no result object, unlike `safeParse`. */
export const isValidPing = (body: unknown): body is UsagePing => usagePingSchema.validate(body);
