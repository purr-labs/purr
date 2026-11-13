export function getFreePort(): Promise<number>;

export class ChromeClient {
  static launch(
    chromeProfileDir: string,
    options?: { reducedMotion?: boolean; extraArgs?: string[] },
  ): Promise<ChromeClient>;
  createTarget(): Promise<{ targetId: string; sessionId: string }>;
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<T>;
  close(): Promise<void>;
}
