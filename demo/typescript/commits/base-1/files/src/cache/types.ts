export interface SessionClaims {
  readonly userId: string;
  readonly orgId: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly scopes: readonly string[];
}

export interface ClockSkewPolicy {
  readonly maxSkewMs: number;
}
