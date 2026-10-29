export const PURR_OAUTH_CLIENT_ID = "Ov23liPZBJyhpjVaQzJd";
export const PURR_OAUTH_SCOPES = "repo read:org offline_access";
export const TOKEN_ENDPOINT_TIMEOUT_MS = 15_000;

export const isAppAvailable = (host: string, clientId: string = PURR_OAUTH_CLIENT_ID): boolean => {
  return host === "github.com" && clientId.trim().length > 0;
};
