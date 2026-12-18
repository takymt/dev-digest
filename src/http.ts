// Read-only HTTP client. It can only issue GET requests, so no adapter can change
// anything on a remote service.

export interface JsonResponse<T> {
  data: T;
  headers: Headers;
}

export interface HttpClient {
  getJson<T>(url: string | URL, headers?: Record<string, string>): Promise<JsonResponse<T>>;
}

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, url: string, detail: string) {
    super(`GET ${url} failed with ${status}${detail ? `: ${detail}` : ""}`);
    this.status = status;
  }
}

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

export function createHttpClient(options: { maxRetries?: number; timeoutMs?: number } = {}) {
  const maxRetries = options.maxRetries ?? 4;
  const timeoutMs = options.timeoutMs ?? 30_000;

  return {
    async getJson<T>(url: string | URL, headers: Record<string, string> = {}) {
      // Query strings can carry filters but never credentials; still keep errors short.
      const shown = String(url).split("?")[0]!;
      for (let attempt = 0; ; attempt++) {
        let response: Response;
        try {
          response = await fetch(url, {
            method: "GET",
            headers: { accept: "application/json", "user-agent": "dev-digest", ...headers },
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (error) {
          if (attempt >= maxRetries) throw error;
          await sleep(backoff(attempt));
          continue;
        }

        if (response.ok) return { data: (await response.json()) as T, headers: response.headers };

        if (RETRYABLE.has(response.status) && attempt < maxRetries) {
          await response.body?.cancel();
          await sleep(retryAfter(response.headers) ?? backoff(attempt));
          continue;
        }
        const detail = (await response.text()).slice(0, 200);
        throw new HttpError(response.status, shown, detail);
      }
    },
  } satisfies HttpClient;
}

/** Returns the `rel="next"` URL of a Link header, if any. */
export function nextLink(headers: Headers): string | undefined {
  const link = headers.get("link");
  if (!link) return undefined;
  for (const part of link.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
    if (match) return match[1];
  }
  return undefined;
}

function retryAfter(headers: Headers): number | undefined {
  const value = headers.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function backoff(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** attempt);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
