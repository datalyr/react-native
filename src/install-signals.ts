/**
 * Install signals that ride on the deferred web→app lookup (iOS path; Android uses the
 * Play Store referrer and has no IP lookup). Pure helpers, shared by the bare React
 * Native and the Expo SDK, mirroring the iOS SDK (`DeferredLookup` in datalyr/swift).
 *
 * - `install_time`: the install's first SDK launch, ISO 8601 UTC with milliseconds, sent
 *   on the first lookup and on every retry.
 * - `appAccountToken`: the UUID inside the install's anonymous id (`anon_<UUID>`).
 */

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
