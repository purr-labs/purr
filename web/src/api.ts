export const api = async <T = unknown>(path: string, options?: RequestInit): Promise<T> => {
  const response = await fetch(path, {
    ...options,
    headers: options?.body ? { "content-type": "application/json" } : undefined,
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.detail || payload.error || "request failed");
  return payload;
};

export const post = <T = unknown>(path: string, body?: unknown): Promise<T> =>
  api<T>(path, { method: "POST", body: JSON.stringify(body ?? {}) });
