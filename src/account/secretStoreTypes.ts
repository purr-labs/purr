// The secret store's interface, its backend's interface and its error, in a module of their
// own so `secrets.ts` (which builds the store) and `vaultStore.ts` (which it delegates to) can
// both import them without an import cycle. Callers import them from `secrets.ts`.

export interface BunSecrets {
  get(options: { service: string; name: string }): Promise<string | null>;
  set(options: { service: string; name: string; value: string }): Promise<void>;
  delete(options: { service: string; name: string }): Promise<void>;
}

export interface SecretStore {
  readonly kind: "keychain" | "file";
  get(n: string): Promise<string | null>;
  /** Only inside `exclusive` while the keychain (vault) backs the host. */
  set(n: string, v: string): Promise<void>;
  /** Only inside `exclusive` while the keychain (vault) backs the host. */
  delete(n: string): Promise<void>;
  /**
   * Holds the vault's lock, one for all stored credentials, in this process and others. For
   * reading and saving only: every sign-in and sign-out waits for it, so no network call runs
   * inside. Not re-entrant.
   */
  exclusive<T>(run: () => Promise<T>): Promise<T>;
  /**
   * Excludes other refreshes of `key`, in this process and others, and nothing else: a refresh
   * holds it during its network call. Taken before `exclusive`, never inside it. Not re-entrant.
   */
  refreshing<T>(key: string, run: () => Promise<T>): Promise<T>;
  allowAgain(): void;
  /**
   * Moves legacy per-identity keychain items named by `candidates` into the vault; once per
   * process, at boot. Optional: in-memory stores have nothing to migrate.
   */
  migrateLegacy?(candidates: () => readonly string[]): Promise<void>;
}

/** A storage failure. Its message is fixed per operation and it carries no `cause`. */
export class SecretStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretStoreError";
  }
}
