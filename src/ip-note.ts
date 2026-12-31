/**
 * The IPv4 note (iOS). When the install lookup finds nothing, the server can ask for one more
 * small request over IPv4. Its answer, a signed text the app does not read, goes with the
 * `$attribution_match` event of that lookup, and is used to match the install to its ad tap.
 * It follows the workspace's install-matching setting; the server alone decides when to ask.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { STORAGE_KEYS } from './utils';
import { IPv4NoteBridge } from './native/DatalyrNativeBridge';
import { withTimeLimit } from './time-limit';

/** Event property the note travels in. */
export const IP_NOTE_FIELD = 'ip_v4_token';
/** Longest the event waits for the note. App start never does. */
export const IP_NOTE_LIMIT_MS = 3000;
export const IP_NOTE_MAX_REQUESTS = 3;

const MAX_TEXT_LENGTH = 512;
const TICKET = /^t1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const NOTE = /^v2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const ANONYMOUS_ID = /^[A-Za-z0-9._:-]{8,128}$/;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+datalyr\.com$/;
const MAX_HOST_LENGTH = 100;

export interface IpNoteAsk {
  ticket: string;
  /** null: the default way. */
  host: string | null;
}

/** What a lookup answer asks for, or null when it does not ask. */
export function ipNoteAsk(answer: any): IpNoteAsk | null {
  if (!answer || answer.found !== false || answer.install_alt_ip_shadow !== true) return null;
  const { install_alt_ip_ticket: ticket, install_alt_ip_host: host } = answer;
  if (typeof ticket !== 'string' || ticket.length > MAX_TEXT_LENGTH || !TICKET.test(ticket)) return null;
  if (host === undefined) return { ticket, host: null };
  // Another host than the one that was named is never asked instead.
  if (typeof host !== 'string' || host.length > MAX_HOST_LENGTH || !HOST.test(host)) return null;
  return { ticket, host };
}

/** The note in the body of the answer, or null. */
export function ipNoteFrom(body: unknown): string | null {
  if (typeof body !== 'string') return null;
  try {
    const note = JSON.parse(body)?.token;
    return typeof note === 'string' && note.length <= MAX_TEXT_LENGTH && NOTE.test(note) ? note : null;
  } catch {
    return null;
  }
}

/**
 * How often this install has asked, and whether a note is in a stored event. In storage for the
 * next launches, and in memory for when storage fails.
 */
class IpNoteLimit {
  private requests = 0;
  private used = false;
  private tickets = new Set<string>();

  /** Count one request before it starts. False: do not send it. */
  async take(ticket: string): Promise<boolean> {
    if (this.tickets.has(ticket)) return false;
    this.tickets.add(ticket);
    try {
      const [used, requests] = await Promise.all([
        AsyncStorage.getItem(STORAGE_KEYS.IP_NOTE_USED),
        AsyncStorage.getItem(STORAGE_KEYS.IP_NOTE_REQUESTS),
      ]);
      this.requests = Math.max(this.requests, Number(requests) || 0);
      if (this.isUsed() || used !== null || this.requests >= IP_NOTE_MAX_REQUESTS) return false;
      this.requests++;
      // A request that could not be counted for the next launch is not sent.
      await AsyncStorage.setItem(STORAGE_KEYS.IP_NOTE_REQUESTS, String(this.requests));
      return true;
    } catch {
      return false;
    }
  }

  isUsed(): boolean {
    return this.used;
  }

  /** A note is in a stored event: this install never asks again. */
  async markUsed(): Promise<void> {
    this.used = true;
    await AsyncStorage.setItem(STORAGE_KEYS.IP_NOTE_USED, 'true').catch(() => {});
  }

  /** A new install. */
  async clear(): Promise<void> {
    this.forget();
    await AsyncStorage.removeItem(STORAGE_KEYS.IP_NOTE_USED);
    await AsyncStorage.removeItem(STORAGE_KEYS.IP_NOTE_REQUESTS);
  }

  /** Memory only, as when the app is closed. */
  forget(): void {
    this.requests = 0;
    this.used = false;
    this.tickets.clear();
  }
}

export const ipNoteLimit = new IpNoteLimit();

/** Whether this app can ask at all. An older native build and Expo Go cannot. */
export const canRequestIpNote = (anonymousId: string): boolean =>
  IPv4NoteBridge.isAvailable() && ANONYMOUS_ID.test(anonymousId);

/** The note, or null after any failure and after IP_NOTE_LIMIT_MS. Never throws. */
export async function requestIpNote(ask: IpNoteAsk, anonymousId: string): Promise<string | null> {
  let over = false;
  const request = async () => {
    if (!(await ipNoteLimit.take(ask.ticket)) || over) return null;
    return ipNoteFrom(await IPv4NoteBridge.request(ask.ticket, anonymousId, ask.host));
  };
  try {
    return await withTimeLimit(request(), IP_NOTE_LIMIT_MS, 'The IPv4 request');
  } catch {
    return null;
  } finally {
    over = true;
  }
}
