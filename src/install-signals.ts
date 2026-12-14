/**
 * Install signals that ride on the deferred web→app lookup (iOS path; Android uses the
 * Play Store referrer and has no IP lookup). Pure helpers, shared by the bare React
 * Native and the Expo SDK, mirroring the iOS SDK (`DeferredLookup` in datalyr/swift).
 *
 * - IP echo: a phone often reaches the lookup over IPv6 while the web click was recorded
 *   over IPv4 (or the other way round). With `ipEchoHost` set, and only when the lookup's
 *   MISS answer carries `install_alt_ip_shadow: true`, the SDK asks that IPv4-only host
 *   once per install for a short-lived token that names the phone's IPv4 address, signed
 *   by the server, and attaches it as `ip_v4_token` to the `$attribution_match` miss
 *   event. The server only trusts an address inside a token it signed; the SDK never
 *   reads or sends a raw IP and sends no API key or identifier to the echo.
 * - `install_time`: the install's first SDK launch, ISO 8601 UTC with milliseconds, sent
 *   on the first lookup and on every retry, only when `ipEchoHost` is set (the same
 *   opt-in). With the default config the lookup body is unchanged.
 * - `appAccountToken`: the UUID inside the install's anonymous id (`anon_<UUID>`).
 */

/** Lookup-answer field that turns the echo on for this install (absent = off). */
export const IP_ECHO_SWITCH_FIELD = 'install_alt_ip_shadow';
/** Event property the token travels in. */
export const IP_V4_TOKEN_FIELD = 'ip_v4_token';
export const IP_ECHO_PATH = '/attribution/ip-echo';
/** Milliseconds the device waits for the echo. initialize() never waits for it. */
export const IP_ECHO_TIMEOUT_MS = 3000;
export const MAX_IP_TOKEN_LENGTH = 512;
const ATT_NOT_AUTHORIZED = 'att_not_authorized';

/**
 * https://<host>/attribution/ip-echo, or null when the host is unset, empty, or not a
 * bare hostname (a scheme, path, port, user or whitespace is refused).
 */
export function ipEchoUrl(host: string | null | undefined): string | null {
  if (typeof host !== 'string') return null;
  const raw = host.trim();
  if (!raw || raw.length > 253) return null;
  if (!/^[A-Za-z0-9.-]+$/.test(raw)) return null;
  if (raw.startsWith('.') || raw.startsWith('-') || !raw.includes('.')) return null;
  return `https://${raw}${IP_ECHO_PATH}`;
}

/**
 * Whether a parsed lookup answer opens the echo: a host is configured, the answer is a
 * miss that is not `att_not_authorized` (so the workspace's matching rule, including its
 * ATT rule, let the server look), and it carries `install_alt_ip_shadow: true`. The
 * once-per-install check is separate.
 */
export function shouldFetchIpEchoToken(answer: any, host: string | null | undefined): boolean {
  if (!ipEchoUrl(host)) return false;
  if (!answer || typeof answer !== 'object') return false;
  if (answer.found !== false) return false;
  const reason = typeof answer.reason === 'string' ? answer.reason : 'no_candidates';
  if (reason === ATT_NOT_AUTHORIZED) return false;
  return answer[IP_ECHO_SWITCH_FIELD] === true;
}

/** The token from an echo answer: family `v4` and a `v1.` token of at most 512 characters. */
export function ipV4TokenFromEchoBody(body: any): string | null {
  if (!body || typeof body !== 'object') return null;
  const token = body.token;
  if (body.family !== 'v4' || typeof token !== 'string') return null;
  if (!token || token.length > MAX_IP_TOKEN_LENGTH || !token.startsWith('v1.')) return null;
  return token;
}

/**
 * One GET to the echo, given up after IP_ECHO_TIMEOUT_MS whatever the network does. null
 * on any failure (route off = 404, IPv6 caller = 400, rate limit, timeout, junk). Never
 * throws. No API key or identifier is sent.
 */
export async function fetchIpV4Token(url: string, timeoutMs: number = IP_ECHO_TIMEOUT_MS): Promise<string | null> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller?.abort();
      resolve(null);
    }, timeoutMs);
  });
  const request = (async () => {
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        ...(controller ? { signal: controller.signal } : {}),
      } as RequestInit);
      if (!response || response.status !== 200) return null;
      const body = await response.json();
      return ipV4TokenFromEchoBody(body);
    } catch {
      return null;
    }
  })();
  try {
    return await Promise.race([request, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * ISO 8601, UTC, milliseconds, `Z` suffix (e.g. `2026-12-14T12:00:00.000Z`), or
 * undefined when the install time is unknown.
 */
export function installTimeString(installTimeMs: number | null | undefined): string | undefined {
  if (typeof installTimeMs !== 'number' || !Number.isFinite(installTimeMs)) return undefined;
  const d = new Date(installTimeMs);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The UUID (lower case) in an `anon_<UUID>` anonymous id, else null. */
export function appAccountTokenFromAnonymousId(id: string | null | undefined): string | null {
  if (typeof id !== 'string' || !id.startsWith('anon_')) return null;
  const uuid = id.slice('anon_'.length);
  return UUID_RE.test(uuid) ? uuid.toLowerCase() : null;
}

/** A timed-out first lookup is sent once more only inside this many minutes of install. */
export const TIMEOUT_RETRY_MAX_INSTALL_AGE_MINUTES = 60;

/** Whether a failed lookup earns the one background retry (the option must also be on). */
export function shouldRetryAfterTimeout(errorClass: string | undefined, installAgeMinutes: number | null): boolean {
  if (errorClass !== 'timeout') return false;
  if (installAgeMinutes === null || installAgeMinutes === undefined) return false;
  return installAgeMinutes < TIMEOUT_RETRY_MAX_INSTALL_AGE_MINUTES;
}
