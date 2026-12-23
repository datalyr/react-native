/**
 * Longest a system service (network status, install referrer, advertising id...) may take to
 * answer. They normally do in well under a second.
 */
export const NATIVE_CALL_LIMIT_MS = 10_000;

/** Rejection of withTimeLimit(): the work did not finish in time. */
export class TimeLimitError extends Error {
  constructor(what: string, ms: number) {
    super(`${what} did not finish within ${ms}ms`);
    this.name = 'TimeLimitError';
  }
}

/**
 * `work`, or a TimeLimitError after `ms`. For work that offers no reliable way to stop it:
 * reading a response body (not every React Native fetch stops it on abort) or a native call.
 */
export function withTimeLimit<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeLimitError(what, ms)), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
