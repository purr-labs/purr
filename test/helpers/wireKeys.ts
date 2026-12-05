// What the server's answers add beside a PR ref or an identity id, spelled out for tests
// (not built with the server's own formatters, so a test pins the spelling too).

/** `value` (a PR ref, or an event naming one) as it goes out: its fields, then its locator. */
export const located = <T extends { owner: string; repo: string; number: number }>(
  value: T,
  host = "github.com",
): T & { locator: string } => ({
  ...value,
  locator: `github:${host}:${value.owner.toLowerCase()}/${value.repo.toLowerCase()}#${value.number}`,
});

/** `value` (anything naming an identity by `userId`) as it goes out, with its identity key. */
export const keyed = <T extends { userId: string }>(
  value: T,
  host = "github.com",
): T & { identityKey: string } => ({ ...value, identityKey: `github:${host}:${value.userId}` });
