import AsyncStorage from '@react-native-async-storage/async-storage';
import { QueuedEvent } from './types';
import { STORAGE_KEYS, errorLog } from './utils';
import { utf8ByteLength } from './http-client';

/** A page takes new events until it holds this many events or bytes. */
const PAGE_MAX_EVENTS = 50;
const PAGE_MAX_BYTES = 250_000;

/** What was last written for a page. */
interface SavedPage {
  events: QueuedEvent[];
  attempts: number;
}

const pageKey = (page: number): string =>
  page === 0 ? STORAGE_KEYS.EVENT_QUEUE : `${STORAGE_KEYS.EVENT_QUEUE}:${page}`;

const toPages = (value: any[] | null): number[] =>
  (value ?? []).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);

/**
 * A stored list; empty when there is none, or when it can never be read: damaged, or stored by
 * an older SDK and over Android's 2 MB. Rejects when reading failed twice for another reason,
 * such as a phone short of memory ("Could not allocate CursorWindow").
 */
export async function readStoredList(key: string): Promise<any[]> {
  try {
    const text = await AsyncStorage.getItem(key).catch(() => AsyncStorage.getItem(key));
    const value = JSON.parse(text || '[]');
    return Array.isArray(value) ? value : [];
  } catch (error) {
    errorLog(`Failed to read stored events (${key}):`, error as Error);
    if (error instanceof SyntaxError || /too big|Couldn't read row/i.test(String((error as Error)?.message))) return [];
    throw error;
  }
}

/** Changes when a failed send was recorded on one of the events. */
const attemptsOf = (events: QueuedEvent[]): number =>
  events.reduce((sum, e) => sum + (e.retryCount || 0) + (e.trackingHostFailures || 0), 0);

/**
 * The event queue on disk, split into pages, so one more event rewrites one page and not the
 * whole queue. Android also cannot read back a stored value over 2 MB.
 *
 * Page 0 is the original key: events stored by an older SDK load as they are, and a queue of
 * up to 50 events is stored exactly as before. Later pages have a key of their own and are
 * listed under EVENT_QUEUE_PAGES. An event never moves to another page.
 */
export class QueueStore {
  private pageOf = new WeakMap<QueuedEvent, number>();
  private sizes = new WeakMap<QueuedEvent, number>();
  private saved = new Map<number, SavedPage>();
  private listed: number[] = [];
  // Pages that exist but could not be read in this launch: left alone for the next one.
  private unreadable: number[] = [];
  // The list of pages could not be read, so any page may exist: nothing is written until it can.
  private listUnknown = false;
  private lastWrite: Promise<unknown> = Promise.resolve();
  private nextWrite: Promise<boolean> | null = null;

  /** `getQueue` returns the events to keep, oldest first. */
  constructor(private readonly getQueue: () => QueuedEvent[]) {}

  /** Read every stored event, oldest first. */
  async load(): Promise<QueuedEvent[]> {
    try {
      this.listed = toPages(await readStoredList(STORAGE_KEYS.EVENT_QUEUE_PAGES));
    } catch {
      this.listUnknown = true;
    }
    const all: QueuedEvent[] = [];
    for (const page of [0, ...this.listed]) {
      let stored: any[];
      try {
        stored = await readStoredList(pageKey(page));
      } catch {
        this.unreadable.push(page);
        continue;
      }
      // Filter out corrupted entries (null / missing payload / no eventName) — a partial
      // write or cross-version schema drift would otherwise jam the queue head.
      const events = stored.filter((e) => e && e.payload && typeof e.payload.eventName === 'string');
      if (events.length !== stored.length) {
        errorLog(`Dropped ${stored.length - events.length} corrupted queue entr(ies) on load`);
      }
      // Killed before it reached the dead-letter store: an ordinary queued event again.
      events.forEach((e) => { delete e.evicted; this.pageOf.set(e, page); });
      if (events.length > 0) this.saved.set(page, { events, attempts: attemptsOf(events) });
      all.push(...events);
    }
    return all;
  }

  /**
   * Write the pages that changed. Calls made while a write runs share one following write;
   * the promise settles once everything queued at the time of the call is on disk, or with
   * false when that failed.
   */
  save(): Promise<boolean> {
    if (!this.nextWrite) {
      this.nextWrite = this.lastWrite.then(() => {
        this.nextWrite = null;
        return this.write();
      });
      this.lastWrite = this.nextWrite;
    }
    return this.nextWrite;
  }

  /** Settles when no write is running or waiting. */
  async settled(): Promise<void> {
    await this.lastWrite;
  }

  /** Events that were never written. */
  unsaved(): QueuedEvent[] {
    const written = new Set([...this.saved.values()].flatMap((page) => page.events));
    return this.getQueue().filter((event) => !written.has(event));
  }

  /** Whether storage holds events that could not be read in this launch. */
  hasUnread(): boolean {
    return this.listUnknown || this.unreadable.length > 0;
  }

  /** Bytes an event takes on disk, near enough. */
  sizeOf(event: QueuedEvent): number {
    let size = this.sizes.get(event);
    if (size === undefined) {
      try {
        size = utf8ByteLength(JSON.stringify(event));
      } catch {
        size = 0;
      }
      this.sizes.set(event, size);
    }
    return size;
  }

  /** The queue by page. New events go to the last page, or to a new one when it is full. */
  private group(): Map<number, QueuedEvent[]> {
    const pages = new Map<number, QueuedEvent[]>();
    let last = 0;
    let bytes = 0;
    for (const event of this.getQueue()) {
      let page = this.pageOf.get(event);
      if (page === undefined) {
        const count = pages.get(last)?.length ?? 0;
        page = count >= PAGE_MAX_EVENTS || bytes >= PAGE_MAX_BYTES || this.unreadable.includes(last)
          ? Math.max(last, ...this.listed, ...pages.keys()) + 1 : last;
        this.pageOf.set(event, page);
      }
      if (page !== last) {
        last = page;
        bytes = 0;
      }
      bytes += this.sizeOf(event);
      const events = pages.get(page);
      if (events) events.push(event);
      else pages.set(page, [event]);
    }
    return pages;
  }

  private async write(): Promise<boolean> {
    try {
      if (this.listUnknown) {
        this.listed = toPages(await readStoredList(STORAGE_KEYS.EVENT_QUEUE_PAGES));
        this.unreadable.push(...this.listed);
        this.listUnknown = false;
      }
      const pages = this.group();
      const needed = [...new Set([...pages.keys(), ...this.unreadable])].filter((page) => page > 0).sort((a, b) => a - b);
      await this.noticeCleared(needed);
      // List a new page before writing it: after a kill in between, the list names a page
      // that does not exist (skipped), never the other way round (events nobody reads).
      if (needed.some((page) => !this.listed.includes(page))) {
        await this.writeList([...new Set([...this.listed, ...needed])]);
      }
      // Last page first: a replayed event moves there from an earlier page, and a kill in
      // between must leave it in both, not in neither.
      for (const [page, events] of [...pages].sort(([a], [b]) => b - a)) {
        const before = this.saved.get(page);
        const attempts = attemptsOf(events);
        const same = before && before.attempts === attempts &&
          before.events.length === events.length && before.events.every((e, i) => e === events[i]);
        if (same) continue;
        await AsyncStorage.setItem(pageKey(page), JSON.stringify(events));
        this.saved.set(page, { events, attempts });
      }
      for (const page of new Set([...this.saved.keys(), ...this.listed])) {
        if (pages.has(page) || this.unreadable.includes(page)) continue;
        if (page === 0) await AsyncStorage.setItem(pageKey(0), '[]');
        else await AsyncStorage.removeItem(pageKey(page));
        this.saved.delete(page);
      }
      if (this.listed.some((page) => !needed.includes(page))) await this.writeList(needed);
      return true;
    } catch (error) {
      // Not marked as saved, so the next save() writes it again.
      errorLog('Failed to persist event queue:', error as Error);
      return false;
    }
  }

  /**
   * The app may have cleared the whole AsyncStorage (common at logout). Pages that did not
   * change would then never be written again, so write them all.
   */
  private async noticeCleared(needed: number[]): Promise<void> {
    if (this.listed.length === 0) {
      // No list to compare with yet: page 0 is written along with the first further page.
      if (needed.length > 0) this.saved.delete(0);
      return;
    }
    const text = await AsyncStorage.getItem(STORAGE_KEYS.EVENT_QUEUE_PAGES);
    if (text === JSON.stringify(this.listed)) return;
    this.saved.clear();
    this.unreadable = [];
    this.listed = [];
  }

  private async writeList(pages: number[]): Promise<void> {
    // In the order load() gives, or the next launch takes the difference for cleared storage.
    pages.sort((a, b) => a - b);
    await AsyncStorage.setItem(STORAGE_KEYS.EVENT_QUEUE_PAGES, JSON.stringify(pages));
    this.listed = pages;
  }
}
