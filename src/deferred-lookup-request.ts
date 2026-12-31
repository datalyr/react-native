/**
 * The deferred web→app install lookup request, shared by the bare React Native and the
 * Expo SDK so both time it, classify its failures and report them the same way.
 *
 * DEFERRED_LOOKUP_TIMEOUT_MS bounds only the time to the response HEADERS, so an answer
 * whose headers arrive in time is not reported as a failure because its body is slow. The
 * caller gives the body a longer limit of its own.
 */

/** Time the lookup waits for the server's response headers before giving up. */
export const DEFERRED_LOOKUP_TIMEOUT_MS = 10000;

/**
 * A lookup that got no usable answer is asked again in the same launch when the network
 * returns or the app comes forward: only this soon after the install, this far apart, and up
 * to this many requests per install (next to the limit on counted attempts).
 */
export const ASK_AGAIN_MAX_INSTALL_AGE_MINUTES = 60;
export const ASK_AGAIN_SPACING_MS = 30_000;
export const ASK_AGAIN_MAX_REQUESTS = 6;

/**
 * Why a lookup produced no usable answer:
 * - `timeout`: no response headers within DEFERRED_LOOKUP_TIMEOUT_MS, or a body that never ended
 * - `network`: the request failed before any answer (offline, DNS, TLS, reset)
 * - `http_4xx` / `http_5xx` / `http_other`: the server answered with a non-2xx status
 * - `decode`: a 2xx whose body is not JSON
 */
export type DeferredLookupErrorClass = 'timeout' | 'network' | 'http_4xx' | 'http_5xx' | 'http_other' | 'decode';

export interface DeferredLookupFailure {
  error_class: DeferredLookupErrorClass;
  /** Milliseconds from sending the request to the failure. */
  elapsed_ms: number;
  /** The HTTP status, only for the http_* classes. */
  http_status?: number;
}

export type DeferredLookupOutcome =
  | { ok: true; response: Response; elapsedMs: number; startedAt: number }
  | { ok: false; failure: DeferredLookupFailure; error?: unknown };

export function httpStatusClass(status: number): DeferredLookupErrorClass {
  if (status >= 400 && status < 500) return 'http_4xx';
  if (status >= 500 && status < 600) return 'http_5xx';
  return 'http_other';
}

/**
 * Send the lookup and resolve to the response, or to a classified failure. Never throws.
 * A non-2xx answer resolves `ok: true` with its response: the caller decides retry vs.
 * terminal from the status, and builds its failure with `httpFailure()`.
 */
export async function sendDeferredLookup(
  url: string,
  init: RequestInit,
  timeoutMs: number = DEFERRED_LOOKUP_TIMEOUT_MS,
): Promise<DeferredLookupOutcome> {
  const controller = new AbortController();
  let timedOut = false;
  const startedAt = Date.now();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return { ok: true, response, elapsedMs: Date.now() - startedAt, startedAt };
  } catch (error) {
    return {
      ok: false,
      failure: { error_class: timedOut ? 'timeout' : 'network', elapsed_ms: Date.now() - startedAt },
      error,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function httpFailure(status: number, elapsedMs: number): DeferredLookupFailure {
  return { error_class: httpStatusClass(status), elapsed_ms: elapsedMs, http_status: status };
}
