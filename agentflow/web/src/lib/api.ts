/** An error the daemon raised, with the request field it is about when it names one. */
export class ApiError extends Error {
  constructor(message: string, readonly field?: string, readonly status?: number) {
    super(message);
  }
}

export async function requestJson<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(data.error ?? `Request failed (${response.status})`, data.field, response.status);
  }
  return data as T;
}

export const postJson = <T = unknown>(path: string, body?: unknown) =>
  requestJson<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });

export const taskPath = (id: string, rest = "") => `/api/task/${encodeURIComponent(id)}${rest}`;
