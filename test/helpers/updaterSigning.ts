// A throwaway Tauri updater key pair's public half, and a payload it signed
// (`tauri signer sign`). The private key was never kept.

/** `tauri signer generate` public key (key id 45080CCAAE722E8D). */
export const TEST_UPDATER_PUBKEY =
  "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDQ1MDgwQ0NBQUU3MjJFOEQKUldTTkxuS3V5Z3dJUmRrQ1A2NTZ5dUtFNVRPRmN0OTVlcmR4L2hnM1JOUUcrdERMRDBlZEVYZlAK";

/** Another throwaway key's public half (key id 02F9290EABC4B23B). */
export const OTHER_UPDATER_PUBKEY =
  "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDAyRjkyOTBFQUJDNEIyM0IKUldRN3NzU3JEaW41QW5Jam1zRXUyNkVlMjB4TThuaHdxMkc5Ly8wK1RGdTg1NUtkTHVubTdSclIK";

/** The signed file's bytes. */
export const SIGNED_PAYLOAD = "purr updater test payload\n";

/** The `.sig` Tauri wrote for SIGNED_PAYLOAD with TEST_UPDATER_PUBKEY's private key. */
export const SIGNED_PAYLOAD_SIG =
  "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTTkxuS3V5Z3dJUlZPMjVYZWxhTExucFc5RTFGNEZ3cW5XZXdnd0FvVTJJc0JDY2lOS2pqckF6RldIV2FWckhqWHBJOVhWNGJhdno5VmYxMGRMSTQ0TTd2QUpCMGJvWlFzPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2MjQ3MjI4CWZpbGU6cGF5bG9hZC5iaW4KeENtK3hKYnZJWWNaZkpubjFEY01tdWFvSVVJdjFrZmpldlQ1R1lYUFM0U210MzdlVFNFQzZma3RrWW52UnkwQVB3Uy9ydVBNR0R1Tlo3MWRzbG5zRFE9PQo=";
