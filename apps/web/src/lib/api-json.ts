// How the pages read the app's own API. Every failure throws: no reply in
// time, an HTTP error, a body that is not JSON, or JSON of another shape (an
// `{ error }`, `null`, half an object). A page therefore holds either data it
// can draw or an error it has to report, never something in between.

/** A request with no complete reply after this long counts as failed. */
export const API_TIMEOUT_MS = 30_000;

export class ApiError extends Error {
  constructor(
    url: string,
    readonly status: number
  ) {
    super(`GET ${url}: ${status}`);
    this.name = "ApiError";
  }
}

/**
 * GET `url` as JSON. `check` looks at the parsed body and must return true for
 * the shape the caller is about to use; returning anything else, or throwing
 * on a missing field, rejects the body.
 *
 * Reads only: a write that ran out of time may still have been saved, so
 * writes must not be cut short and offered again.
 */
export async function getJson<T>(
  url: string,
  check: (body: T) => boolean,
  { signal, cache }: { signal?: AbortSignal; cache?: RequestCache } = {}
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort);
  // Also covers the body, which can stall after the headers arrived.
  const timer = setTimeout(abort, API_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, cache });
    if (!res.ok) throw new ApiError(url, res.status);
    const body = (await res.json()) as T;
    if (check(body) !== true) throw new Error(`GET ${url}: unexpected body`);
    return body;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/** `signal`, also aborted once a request has taken too long: for the previews,
 *  which are POSTs but save nothing. */
export function withTimeout(signal: AbortSignal): AbortSignal {
  // Not AbortSignal.any: Safari 16.4 to 17.3, which the build targets, lacks it.
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) abort();
  signal.addEventListener("abort", abort);
  setTimeout(abort, API_TIMEOUT_MS);
  return controller.signal;
}

/** A `check` helper: `value` is a list whose rows all pass `row`. */
export function isListOf<T>(value: T[], row: (item: T) => boolean): boolean {
  return Array.isArray(value) && value.every(row);
}
