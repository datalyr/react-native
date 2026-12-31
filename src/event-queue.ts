import AsyncStorage from '@react-native-async-storage/async-storage';
import { EventPayload, QueuedEvent } from './types';
import { STORAGE_KEYS, debugLog, errorLog } from './utils';
import { HttpClient } from './http-client';
import { QueueStore, readStoredList } from './queue-store';

/** Why the SDK gave up on an event. Every such event is counted (getStats().dropped). */
export type DropReason =
  | 'rejected'            // the server refused it for good (a final 4xx)
  | 'dead_letter_full'    // the capped dead-letter store had no room left
  | 'dead_letter_expired';// replayed too often, or older than 7 days, in the dead-letter store

type DropCounts = Partial<Record<DropReason, number>>;

const addCounts = (a: DropCounts, b: DropCounts): DropCounts => {
  const sum = { ...a };
  for (const reason of Object.keys(b) as DropReason[]) sum[reason] = (sum[reason] || 0) + (b[reason] || 0);
  return sum;
};

/** Rejects when they cannot be read now, unlike Storage.getItem(): writing would reset them. */
async function storedCounts(): Promise<DropCounts> {
  const key = STORAGE_KEYS.DROPPED_EVENT_COUNTS;
  const text = await AsyncStorage.getItem(key).catch(() => AsyncStorage.getItem(key));
  try {
    const counts = JSON.parse(text || '{}');
    return counts && typeof counts === 'object' ? counts : {};
  } catch {
    return {}; // damaged
  }
}

/** Events kept for sending when the app sets no maxQueueSize; the same as the iOS SDK. */
export const DEFAULT_MAX_QUEUE_SIZE = 1000;
/**
 * Bytes the queue may hold whatever its event count: Android gives an app's whole
 * AsyncStorage 6 MB by default, and the host app needs that too.
 */
export const MAX_QUEUE_BYTES = 2_000_000;
/** Entries kept in the dead-letter store; older ones are pushed out (and counted). */
export const DEAD_LETTER_CAP = 100;
/** Bytes in the dead-letter store: one stored value, which Android reads up to 2 MB. */
export const DEAD_LETTER_MAX_BYTES = 500_000;
/** Backoff after a temporary failure (5xx, 503, 429, 408, timeout, network): base, cap. */
export const TRANSIENT_BACKOFF_BASE_MS = 5000;
export const TRANSIENT_BACKOFF_MAX_MS = 5 * 60 * 1000;
/** Longest Retry-After the queue honours; a larger value is treated as this. */
export const MAX_RETRY_AFTER_MS = 10 * 60 * 1000;
/**
 * Network failures in a row on the tracking host (tracking.datalyr.com) before the event
 * is also tried on the normal host without its IDFA, so a host that keeps failing cannot
 * hold the queue. During a real outage that try fails too and the event keeps its IDFA.
 */
export const TRACKING_HOST_FALLBACK_AFTER = 2;

/**
 * After the tracking host failed and the normal host answered, IDFA events go straight to
 * the normal host (without the IDFA) for this long; then the tracking host is tried again.
 */
export const TRACKING_HOST_COOL_DOWN_MS = 10 * 60 * 1000;

/** Event names, or parts of them, that a full queue gives up last. */
const KEEP_NAMES = ['purchase', 'subscribe', 'checkout', 'install', '$identify', '$alias'];
const KEEP_FIELDS = ['value', 'revenue', 'amount', 'price'];

/**
 * Installs, revenue events and identity events outlive ordinary events when a queue or the
 * dead-letter store is full. The iOS SDK protects the same events, except the identity ones.
 */
const isKeptLongest = (event: QueuedEvent): boolean => {
  const name = event.payload.eventName.toLowerCase();
  if (KEEP_NAMES.some((part) => name.includes(part))) return true;
  const data = event.payload.eventData as Record<string, unknown> | undefined;
  return !!data && KEEP_FIELDS.some((field) => data[field] != null);
};

/** Stored data can be damaged or from another version; such an entry would jam the queue. */
const isUsable = (e: QueuedEvent | null): e is QueuedEvent => typeof e?.payload?.eventName === 'string';

interface QueueConfig {
  maxQueueSize: number;
  batchSize: number;
  flushInterval: number;
  maxRetryCount: number;
}

export class EventQueue {
  private config: QueueConfig;
  private httpClient: HttpClient;
  private queue: QueuedEvent[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private isProcessing: boolean = false;
  private isOnline: boolean = true;
  // Set by destroy(). A pre-init/orphan queue (built with an empty key in the SDK
  // constructor) is destroy()'d once initialize() installs the configured queue; this
  // flag stops its async storage-load and timer from resurrecting it afterwards.
  private destroyed: boolean = false;
  // The queue created last. All queues share one storage key, so a destroyed queue may
  // still write to it only while no newer queue has taken over.
  private static latest: EventQueue | null = null;
  // Settles once the stored events have been merged in. Nothing is written before that,
  // or an event tracked during start-up would replace the stored backlog.
  private loading: Promise<void>;
  // The load found events that only the previous queue's memory held.
  private takenOver = false;
  // clear() ran while the stored events were still being read.
  private discardStored = false;
  private store = new QueueStore(() => this.eventsToStore());
  // The event being sent right now: never the one to make room.
  private sending: QueuedEvent | null = null;
  // Events on their way to the dead-letter store, written together. Until that is done they
  // are stored with the queue.
  private toDeadLetter: QueuedEvent[] = [];
  // The dead-letter store holds events that only had to make room.
  private evictedWaiting = false;
  // Temporary-failure backoff: no send before this time; how many failures in a row.
  private retryNotBefore: number = 0;
  private backoffStartedAt: number = 0;
  private consecutiveTransientFailures: number = 0;
  // Serialises updates of the persisted drop counter.
  private dropCountWrite: Promise<void> = Promise.resolve();
  // Serialises every read-modify-write of the dead-letter store (deadLetter, replay), so
  // un-awaited track() calls cannot overwrite each other's entries. One for all queues: a
  // destroyed one may still be parking an event while the next replays the same store.
  private static deadLetterChain: Promise<void> = Promise.resolve();
  private droppedCounts: DropCounts = {};
  // Counted, but not stored yet.
  private uncounted: DropCounts = {};

  constructor(httpClient: HttpClient, config: QueueConfig) {
    this.httpClient = httpClient;
    this.config = config;
    const previous = EventQueue.latest;
    EventQueue.latest = this;
    this.loading = this.loadStoredEvents(previous);
    void this.initializeQueue();
  }

  /** Merge the events stored by the previous launch in front of the ones already queued. */
  private async loadStoredEvents(previous: EventQueue | null): Promise<void> {
    try {
      // The queue before this one may still be reading or writing the same keys.
      if (previous) {
        await previous.loading;
        await previous.store.settled();
      }
      let loaded = await this.store.load();
      // What the previous queue holds and storage does not: it had no time to store it, or the
      // app cleared AsyncStorage. The previous queue may not write any more.
      const stored = new Set(loaded.map((e) => e.payload.eventId));
      const held = this.store.hasUnread() ? previous?.store.unsaved() : previous?.eventsToStore();
      let unstored = (held ?? []).filter((e) => !stored.has(e.payload.eventId));
      if (this.discardStored) loaded = unstored = [];
      // A newer queue owns the stored events and loads them itself; it finds the others here.
      if (this.destroyed && EventQueue.latest !== this) loaded = [];
      this.takenOver = unstored.length > 0;
      // Prepend: events enqueued while this load was in flight (pre-init replay,
      // app_install) must survive, and the persisted backlog is older.
      const inFlight = new Set(this.queue.map((e) => e.payload.eventId));
      this.queue = [...[...loaded, ...unstored].filter((e) => !inFlight.has(e.payload.eventId)), ...this.queue];
      debugLog(`Loaded ${this.queue.length} events from storage`);
    } catch (error) {
      errorLog('Failed to load the stored events:', error as Error);
    }
  }

  /**
   * Start the queue once the persisted events are loaded
   */
  private async initializeQueue(): Promise<void> {
    try {
      await this.loading;
      // destroy() may have run while this async load was in flight (the orphan-queue
      // teardown race). Bail so it can't restart the flush timer and send leftover events
      // through an empty-key client.
      if (this.destroyed) return;
      if (this.takenOver) await this.persistQueue();

      try {
        await this.dropCountWrite;
        this.droppedCounts = addCounts(await storedCounts(), this.uncounted);
      } catch {
        // Counts are diagnostics; a read failure must not stop the queue.
      }

      // Re-enqueue any dead-lettered events (exhausted retries / overflow) so a transient
      // outage doesn't permanently strand them. Bounded by replayCount + age (see replayDeadLetter).
      await this.replayDeadLetter();

      // Start the flush timer
      this.startFlushTimer();

      // Drain immediately if we loaded/replayed anything and we're online — don't wait a
      // full flush interval to deliver persisted/replayed events.
      if (this.isOnline && this.queue.length > 0) {
        void this.processQueue();
      }
    } catch (error) {
      errorLog('Failed to initialize event queue:', error as Error);
    }
  }

  /**
   * Re-enqueue dead-lettered events for another delivery attempt. Called on init and on
   * offline→online reconnect. Each replay resets retryCount and increments replayCount;
   * events that exhaust MAX_REPLAYS or exceed MAX_DEAD_LETTER_AGE_MS are dropped for good
   * (genuinely undeliverable), so this can't loop a permanently-bad event forever.
   */
  private replayDeadLetter(evictedOnly = false): Promise<void> {
    return this.serialDeadLetter(() => this.replayDeadLetterNow(evictedOnly));
  }

  /** Run one dead-letter store operation after every earlier one has finished. */
  private serialDeadLetter(op: () => Promise<void>): Promise<void> {
    const run = EventQueue.deadLetterChain.then(op, op);
    EventQueue.deadLetterChain = run.catch(() => undefined);
    return run;
  }

  private async replayDeadLetterNow(evictedOnly: boolean): Promise<void> {
    if (this.destroyed) return;
    const MAX_REPLAYS = 3;
    const MAX_DEAD_LETTER_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
    try {
      await this.writeDeadLetters();
      const unwritten = this.toDeadLetter; // empty unless that write failed
      const stored = [...await this.storedDeadLetters(), ...unwritten];
      if (stored.length === 0) return;
      // destroy() ran during the read: the next queue replays the store.
      if (this.destroyed) return;

      const now = Date.now();
      let replayed = 0;
      let expired = 0;
      let refused = 0;
      // Entries that are still replayable but do not fit under the queue limit stay in
      // the dead-letter store for the next replay.
      const kept: QueuedEvent[] = [];
      const queued = new Set(this.queue.map((e) => e.payload.eventId));
      let bytes = this.queue.reduce((sum, e) => sum + this.store.sizeOf(e), 0);
      for (const event of stored) {
        // Permanent entries (413 payload-too-large) can never deliver; never replay them.
        if (event.permanent) {
          refused++;
          continue;
        }
        if (evictedOnly && !event.evicted) {
          kept.push(event);
          continue;
        }
        const replayCount = event.replayCount || 0;
        // One that only had to make room was never the problem: it waits as long as it takes.
        const age = event.evicted ? 0 : now - (event.timestamp || now);
        if (replayCount >= MAX_REPLAYS || age > MAX_DEAD_LETTER_AGE_MS) {
          expired++;
          continue;
        }
        if (queued.has(event.payload.eventId)) {
          // An earlier replay could not be stored: it is in the queue, and only leaves here now.
          replayed++;
          continue;
        }
        bytes += this.store.sizeOf(event);
        if (this.queue.length >= this.config.maxQueueSize || bytes > MAX_QUEUE_BYTES) {
          bytes -= this.store.sizeOf(event);
          kept.push(event);
          continue;
        }
        // Reset retryCount for a fresh delivery window; bump replayCount to bound retries.
        const { evicted, ...rest } = event;
        this.queue.push({ ...rest, retryCount: 0, replayCount: evicted ? replayCount : replayCount + 1 });
        replayed++;
      }

      this.evictedWaiting = kept.some((event) => event.evicted);

      try {
        // Save the replayed events in the queue BEFORE they leave the dead-letter store: a
        // kill or a full disk in between leaves them in both places (the server ignores the
        // second copy of an event id), never in neither.
        if (replayed > 0) {
          debugLog(`Replayed ${replayed} dead-letter event(s) back into the queue`);
          if (!(await this.persistQueue())) throw new Error('The queue could not be stored');
        }
        // What is not kept was replayed, or was too old or too often retried.
        await this.storeDeadLetters(kept);
        // Events that had to make room in the meantime are still to be written.
        this.toDeadLetter = this.toDeadLetter.filter((e) => !stored.includes(e));
      } catch (error) {
        this.toDeadLetter = this.toDeadLetter.filter((e) => !stored.includes(e) || kept.includes(e));
        // The store still holds what was just replayed: replaying it again as soon as the
        // queue is empty would send the same events for ever.
        this.evictedWaiting = false;
        throw error;
      }
      if (refused > 0) await this.countDropped('rejected', refused);
      if (expired > 0) {
        errorLog(`Dropped ${expired} dead-letter event(s) past their replay limit or age`);
        await this.countDropped('dead_letter_expired', expired);
      }
    } catch (error) {
      errorLog('Failed to replay dead-letter queue:', error as Error);
    }
  }

  /**
   * Connectivity-class failures (aborted/timed-out/offline) are NOT the event's fault — a
   * sustained outage shouldn't burn the retry budget and dead-letter a perfectly-good
   * event. Only definitive server rejections consume retryCount.
   */
  private isConnectivityError(error: unknown): boolean {
    const msg = (error as Error)?.message || '';
    const name = (error as Error)?.name || '';
    return (
      name === 'AbortError' ||
      name === 'TimeoutError' ||
      msg.includes('AbortError') ||
      msg.includes('TimeoutError') ||
      msg.includes('NetworkError') ||
      msg.includes('Network request failed') ||
      msg.includes('fetch is not defined')
    );
  }

  /**
   * Add an event to the queue. True once it is on disk, false when that failed: it is then only
   * in memory, sent from there if the app lives long enough.
   */
  async enqueue(payload: EventPayload): Promise<boolean> {
    // An event tracked around destroy() (session_end) reaches the old queue late. A newer
    // queue takes it; without one it is saved with the rest for the next initialize().
    if (this.destroyed && EventQueue.latest && EventQueue.latest !== this) {
      return EventQueue.latest.enqueue(payload);
    }

    const queuedEvent: QueuedEvent = {
      payload,
      timestamp: Date.now(),
      retryCount: 0,
    };

    // Push and enforce the limits with no await in between, so un-awaited concurrent
    // enqueues can never take the queue past them. Events that make room are not dropped
    // silently: they go to the capped dead-letter store and come back when there is room.
    this.queue.push(queuedEvent);
    debugLog(`Event queued: ${payload.eventName} (queue size: ${this.queue.length})`);
    const evicted = this.makeRoom();
    if (evicted.length > 0) {
      this.evictedWaiting = true;
      errorLog(`Queue full; ${evicted.length} event(s) moved to dead-letter: ${evicted.map((e) => e.payload.eventName).join(', ')}`);
      evicted.forEach((e) => { e.evicted = true; });
      await this.deadLetter(evicted);
    }

    // Persist to storage
    const saved = await this.persistQueue();

    // Try to flush immediately if online
    if (this.isOnline && !this.isProcessing) {
      this.processQueue();
    }
    return saved;
  }

  /** Take events out until the queue is within its limits: the oldest ordinary event first. */
  private makeRoom(): QueuedEvent[] {
    const maxEvents = Math.max(1, this.config.maxQueueSize);
    let bytes = this.queue.reduce((sum, e) => sum + this.store.sizeOf(e), 0);
    const evicted: QueuedEvent[] = [];
    while (this.queue.length > maxEvents || (bytes > MAX_QUEUE_BYTES && this.queue.length > 1)) {
      let index = this.queue.findIndex((e) => e !== this.sending && !isKeptLongest(e));
      if (index === -1) index = this.queue.findIndex((e) => e !== this.sending);
      const [event] = this.queue.splice(Math.max(0, index), 1);
      bytes -= this.store.sizeOf(event);
      evicted.push(event);
    }
    return evicted;
  }

  /**
   * Process the queue and send events
   */
  private async processQueue(): Promise<void> {
    if (this.destroyed || this.isProcessing || this.queue.length === 0) {
      return;
    }
    const pausedFor = this.backoffRemainingMs();
    if (pausedFor > 0) {
      // Backing off after a temporary failure (or the server's Retry-After).
      debugLog(`Send paused for ${pausedFor}ms after a temporary failure`);
      return;
    }

    this.isProcessing = true;
    debugLog(`Processing queue with ${this.queue.length} events`);

    try {
      // Drain in batches until the queue is empty or a batch makes no forward progress
      // (offline / all events failing-and-requeued). Previously this sent ONE batchSize
      // batch per call, so a flush()/reconnect with a >batchSize backlog left the rest —
      // and on app-background the terminal session_end could sit behind older events and
      // never send. The progress check prevents a busy-loop during a transient outage.
      while (!this.destroyed && this.isOnline && this.queue.length > 0) {
        // Count forward progress as REMOVALS made by THIS batch (delivered or dead-lettered),
        // not total queue length before/after — concurrent enqueues (e.g. session_end queued
        // mid-flush on app-background) must not be counted against progress and strand the
        // just-queued event for the unreliable background timer.
        let removedThisBatch = 0;
        const eventsToProcess = this.queue.slice(0, this.config.batchSize);

        for (const queuedEvent of eventsToProcess) {
          // destroy() ran during the previous send: the rest stays stored for the next queue.
          if (this.destroyed) break;
          // It had to make room while an earlier one was being sent.
          if (!this.queue.includes(queuedEvent)) {
            removedThisBatch++;
            continue;
          }
          this.sending = queuedEvent;
          try {
            let response = await this.httpClient.sendEvent(queuedEvent.payload);
            if (!response.viaTrackingHost) {
              // This attempt did not use the tracking host: the count is of failures in a row.
              queuedEvent.trackingHostFailures = 0;
            }
            if (response.viaTrackingHost && !response.success && !response.authPending) {
              // The tracking host failed: nothing answered (iOS blocks it unless tracking is
              // authorized), or an HTTP error (a filter or proxy can answer for that host
              // only). If it keeps failing, send to the normal host without the IDFA rather
              // than hold every later event behind this one.
              queuedEvent.trackingHostFailures = (queuedEvent.trackingHostFailures || 0) + 1;
              if (queuedEvent.trackingHostFailures >= TRACKING_HOST_FALLBACK_AFTER) {
                debugLog(`Tracking host keeps failing; sending without the IDFA to the normal host: ${queuedEvent.payload.eventName}`);
                response = await this.httpClient.sendEvent(queuedEvent.payload, { avoidTrackingHost: true });
                if (response.success) {
                  // The normal host answered while the tracking host did not: send later IDFA
                  // events straight to the normal host for a while instead of failing each one
                  // twice first. Offline never gets here (the normal host must answer).
                  this.httpClient.avoidTrackingHostFor(TRACKING_HOST_COOL_DOWN_MS);
                }
              }
            }

            if (response.success) {
              debugLog(`Event sent successfully: ${queuedEvent.payload.eventName}`);
              this.consecutiveTransientFailures = 0;
              this.removeFromQueue(queuedEvent);
              removedThisBatch++;
            } else if (response.transient) {
              // 5xx (503 included), 429, 408, a timeout or a network error: the event is
              // kept as it is (same eventId, no retry burned) and the whole drain backs
              // off, honouring the server's Retry-After. Sending the rest of the batch
              // into the same outage would only add load.
              this.scheduleBackoff(response.retryAfterMs);
              debugLog(`Temporary failure (status ${response.status}); keeping event queued: ${queuedEvent.payload.eventName}`);
              // Events delivered earlier in this batch must not stay on disk.
              await this.persistQueue();
              return;
            } else if (response.rejected) {
              // A final 4xx: the server will never accept this event. Drop it and count it.
              errorLog(`Event '${queuedEvent.payload.eventName}' refused by the server (HTTP ${response.status}); dropped`);
              this.removeFromQueue(queuedEvent);
              removedThisBatch++;
              await this.countDropped('rejected');
            } else if (response.authPending) {
              // No API key configured yet (a flush fired before initialize() applied the
              // key, or a stray pre-init client). Leave the event queued WITHOUT burning a
              // retry, and stop this drain — otherwise valid cold-start events (session_start,
              // $identify, $att_status, the first pageviews) would 401 and dead-letter for a
              // transient missing key. The flush timer retries once the key is set.
              debugLog(`Auth not ready; keeping event queued: ${queuedEvent.payload.eventName}`);
              await this.persistQueue();
              return;
            } else if (response.payloadTooLarge) {
              // 413: the server will never accept this body. Dead-letter NOW (no retry
              // budget, no replay) and say so unconditionally — a silently-parked
              // purchase is the worst outcome.
              const bytes = response.bodyBytes != null ? `${response.bodyBytes} bytes` : 'size unknown';
              errorLog(`Event '${queuedEvent.payload.eventName}' rejected by server as too large (HTTP 413, ${bytes}); moved to dead-letter permanently (will not be replayed)`);
              queuedEvent.permanent = true;
              this.removeFromQueue(queuedEvent);
              await this.deadLetter([queuedEvent]);
              removedThisBatch++;
            } else {
              // Connectivity-class failures (httpClient surfaces them as success:false with
              // an error message after its internal retries) are NOT the event's fault —
              // keep it queued WITHOUT burning a retry; the timer / reconnect re-tries.
              if (this.isConnectivityError({ message: response.error } as Error)) {
                debugLog(`Connectivity failure; keeping event queued without burning retry: ${queuedEvent.payload?.eventName}`);
              } else {
                queuedEvent.retryCount++;
                if (queuedEvent.retryCount >= this.config.maxRetryCount) {
                  // Don't silently drop revenue/conversion events — park in a capped
                  // dead-letter store (errorLog + recoverable) then remove from the queue.
                  this.removeFromQueue(queuedEvent);
                  await this.giveUpRetrying(queuedEvent);
                  removedThisBatch++;
                } else {
                  debugLog(`Event failed, will retry: ${queuedEvent.payload?.eventName} (attempt ${queuedEvent.retryCount})`);
                }
              }
            }
          } catch (error) {
            // Optional-chain the eventName — a corrupted entry must NOT throw from the
            // catch handler (that would abort the whole drain and jam the queue head).
            errorLog(`Error processing event: ${queuedEvent?.payload?.eventName}`, error as Error);
            // Don't burn the retry budget on a connectivity-class throw.
            if (this.isConnectivityError(error)) {
              debugLog(`Connectivity throw; keeping event queued without burning retry: ${queuedEvent?.payload?.eventName}`);
            } else {
              queuedEvent.retryCount = (queuedEvent.retryCount || 0) + 1;
              if (queuedEvent.retryCount >= this.config.maxRetryCount) {
                this.removeFromQueue(queuedEvent);
                await this.giveUpRetrying(queuedEvent);
                removedThisBatch++;
              }
            }
          }
        }

        // Persist after each batch so a mid-drain kill doesn't resurrect delivered events.
        await this.persistQueue();

        // No forward progress this batch (every event failed-and-requeued, not yet at max
        // retries) → stop and let the timer / next reconnect retry. Avoids a tight loop.
        // Counting removals (not total length) ignores concurrent mid-batch enqueues.
        if (removedThisBatch === 0) break;
      }
    } catch (error) {
      errorLog('Error processing event queue:', error as Error);
    } finally {
      this.sending = null;
      this.isProcessing = false;
    }

    // Everything went out: events that had to make room can be sent now.
    if (this.evictedWaiting && !this.destroyed && this.isOnline && this.queue.length === 0) {
      await this.replayDeadLetter(true);
      if (this.queue.length > 0) void this.processQueue();
    }
  }

  /**
   * Park a permanently-failed event in a capped dead-letter store instead of silently
   * dropping it — surfaced (errorLog) and recoverable for replay/inspection. Take it out of the
   * queue first: a replay that runs meanwhile takes one that is still there for replayed.
   */
  private deadLetter(events: QueuedEvent[]): Promise<void> {
    // A newer queue owns storage, and keeps them when the store cannot be written now.
    if (this.destroyed && EventQueue.latest && EventQueue.latest !== this) {
      return EventQueue.latest.deadLetter(events);
    }
    this.toDeadLetter.push(...events);
    return this.serialDeadLetter(() => this.writeDeadLetters());
  }

  private giveUpRetrying(event: QueuedEvent): Promise<void> {
    errorLog(`Event exceeded max retries (${this.config.maxRetryCount}); moved to dead-letter: ${event.payload.eventName}`);
    return this.deadLetter([event]);
  }

  /** Rejects when the store cannot be read now: writing it then would replace what it holds. */
  private async storedDeadLetters(): Promise<QueuedEvent[]> {
    return ((await readStoredList(STORAGE_KEYS.DEAD_LETTER_QUEUE)) as QueuedEvent[]).filter(isUsable);
  }

  /** Rejects when the write fails, unlike Storage.setItem(). */
  private async storeDeadLetters(entries: QueuedEvent[]): Promise<void> {
    if (entries.length > 0) await AsyncStorage.setItem(STORAGE_KEYS.DEAD_LETTER_QUEUE, JSON.stringify(entries));
    else await AsyncStorage.removeItem(STORAGE_KEYS.DEAD_LETTER_QUEUE);
  }

  private async writeDeadLetters(): Promise<void> {
    // An earlier call of a burst wrote these already.
    if (this.toDeadLetter.length === 0) return;
    const added = [...this.toDeadLetter];
    try {
      const entries = await this.storedDeadLetters();
      const known = new Set(entries.map((e) => e.payload.eventId));
      entries.push(...added.filter((e) => !known.has(e.payload.eventId)));
      const pushedOut = this.trimDeadLetters(entries);
      await this.storeDeadLetters(entries);
      this.toDeadLetter = this.toDeadLetter.filter((e) => !added.includes(e));
      await this.reportPushedOut(pushedOut);
    } catch (error) {
      errorLog('Failed to persist dead-letter event:', error as Error);
      // They stay with the queue and go with the next write, within the same limits.
      await this.reportPushedOut(this.trimDeadLetters(this.toDeadLetter));
    }
  }

  /** Take entries out until the dead-letter limits are met; how many went. */
  private trimDeadLetters(entries: QueuedEvent[]): number {
    let bytes = entries.reduce((sum, e) => sum + this.store.sizeOf(e), 0);
    let pushedOut = 0;
    while (entries.length > DEAD_LETTER_CAP || bytes > DEAD_LETTER_MAX_BYTES) {
      // Entries that can never be sent go first, then ordinary events, oldest first.
      let index = entries.findIndex((e) => e.permanent);
      if (index === -1) index = entries.findIndex((e) => !isKeptLongest(e));
      const [entry] = entries.splice(Math.max(0, index), 1);
      bytes -= this.store.sizeOf(entry);
      pushedOut++;
    }
    return pushedOut;
  }

  private async reportPushedOut(count: number): Promise<void> {
    if (count === 0) return;
    errorLog(`Dead-letter store full (max ${DEAD_LETTER_CAP}); ${count} event(s) dropped`);
    await this.countDropped('dead_letter_full', count);
  }

  /**
   * Back off after a temporary failure: exponential from TRANSIENT_BACKOFF_BASE_MS, with
   * jitter, capped at TRANSIENT_BACKOFF_MAX_MS; never sooner than the server's Retry-After
   * (itself capped at MAX_RETRY_AFTER_MS).
   */
  private scheduleBackoff(retryAfterMs?: number): void {
    this.consecutiveTransientFailures++;
    const exp = TRANSIENT_BACKOFF_BASE_MS * Math.pow(2, Math.min(this.consecutiveTransientFailures - 1, 16));
    // Jitter spreads phones out after a shared outage: the plain backoff lands anywhere
    // in 0.5x to 1.0x, and a Retry-After gets 0 to 25% added (never less than asked).
    const backoff = Math.min(exp, TRANSIENT_BACKOFF_MAX_MS) * (0.5 + Math.random() * 0.5);
    const serverWait = retryAfterMs != null && Number.isFinite(retryAfterMs)
      ? Math.min(Math.max(retryAfterMs, 0), MAX_RETRY_AFTER_MS) * (1 + Math.random() * 0.25)
      : 0;
    this.backoffStartedAt = Date.now();
    this.retryNotBefore = this.backoffStartedAt + Math.max(backoff, serverWait);
  }

  /**
   * What is left of the backoff. None when the phone's clock was set back to before the
   * backoff started: waiting for the old time could stop sending for hours or days.
   */
  private backoffRemainingMs(): number {
    const now = Date.now();
    return now < this.backoffStartedAt ? 0 : Math.max(0, this.retryNotBefore - now);
  }

  /**
   * Count events the SDK gave up on, persisted across launches, by reason.
   */
  private countDropped(reason: DropReason, n: number = 1): Promise<void> {
    this.uncounted = addCounts(this.uncounted, { [reason]: n });
    this.droppedCounts = addCounts(this.droppedCounts, { [reason]: n });
    this.dropCountWrite = this.dropCountWrite.then(async () => {
      const added = this.uncounted;
      this.uncounted = {};
      try {
        const next = addCounts(await storedCounts(), added);
        await AsyncStorage.setItem(STORAGE_KEYS.DROPPED_EVENT_COUNTS, JSON.stringify(next));
        this.droppedCounts = addCounts(next, this.uncounted);
      } catch (error) {
        // They go with the next write.
        this.uncounted = addCounts(added, this.uncounted);
        errorLog('Failed to persist dropped-event count:', error as Error);
      }
    });
    return this.dropCountWrite;
  }

  /**
   * Events the SDK gave up on since install, by reason (persisted).
   */
  async getDroppedCounts(): Promise<DropCounts> {
    await this.dropCountWrite;
    try {
      return addCounts(await storedCounts(), this.uncounted);
    } catch {
      return { ...this.droppedCounts };
    }
  }

  /**
   * Remove an event from the queue
   */
  private removeFromQueue(eventToRemove: QueuedEvent): void {
    const index = this.queue.findIndex(event => 
      event.payload.eventId === eventToRemove.payload.eventId
    );
    
    if (index !== -1) {
      this.queue.splice(index, 1);
    }

    // Delivered (or given up on) after a newer queue took over: it must not send it again.
    if (this.destroyed && EventQueue.latest && EventQueue.latest !== this) {
      EventQueue.latest.removeFromQueue(eventToRemove);
    }
  }

  /** The queue, and in front of it the events that are not in the dead-letter store yet. */
  private eventsToStore(): QueuedEvent[] {
    if (this.toDeadLetter.length === 0) return this.queue;
    const queued = new Set(this.queue.map((e) => e.payload.eventId));
    return [...this.toDeadLetter.filter((e) => !queued.has(e.payload.eventId)), ...this.queue];
  }

  /**
   * Persist queue to storage; false when that failed or a newer queue owns the stored events.
   */
  private async persistQueue(): Promise<boolean> {
    await this.loading;
    if (this.destroyed && EventQueue.latest !== this) return false;
    return this.store.save();
  }

  /**
   * Start the periodic flush timer
   */
  private startFlushTimer(): void {
    if (this.destroyed) return;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
    }

    this.flushTimer = setInterval(() => {
      if (this.isOnline && this.queue.length > 0) {
        this.processQueue();
      }
    }, this.config.flushInterval);

    debugLog(`Flush timer started with interval: ${this.config.flushInterval}ms`);
  }

  /**
   * Stop the flush timer
   */
  private stopFlushTimer(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
      debugLog('Flush timer stopped');
    }
  }

  /**
   * Manually flush the queue
   */
  async flush(): Promise<void> {
    debugLog('Manual flush requested');
    await this.processQueue();
  }

  /**
   * Set online/offline status
   */
  setOnlineStatus(isOnline: boolean): void {
    const wasOnline = this.isOnline;
    this.isOnline = isOnline;

    debugLog(`Network status changed: ${isOnline ? 'online' : 'offline'}`);

    if (isOnline && !wasOnline) this.networkRestored();
  }

  /**
   * The network works again: send now. Replays any dead-lettered events (likely stranded BY
   * the outage we just recovered from) and then drains the queue.
   */
  networkRestored(): void {
    // The backoff was for the outage, not for the server.
    this.retryNotBefore = 0;
    this.consecutiveTransientFailures = 0;
    void this.replayDeadLetter().then(() => {
      if (this.isOnline && this.queue.length > 0) {
        this.processQueue();
      }
    });
  }

  /**
   * Get queue statistics
   */
  getStats(): {
    queueSize: number;
    isProcessing: boolean;
    isOnline: boolean;
    oldestEventAge: number | null;
    dropped: DropCounts;
    retryInMs: number;
  } {
    const oldestEvent = this.queue.length > 0 ? this.queue[0] : null;
    const oldestEventAge = oldestEvent ? Date.now() - oldestEvent.timestamp : null;

    return {
      queueSize: this.queue.length,
      isProcessing: this.isProcessing,
      isOnline: this.isOnline,
      oldestEventAge,
      dropped: { ...this.droppedCounts },
      retryInMs: this.backoffRemainingMs(),
    };
  }

  /**
   * Clear all events from the queue
   */
  async clear(): Promise<void> {
    this.discardStored = true;
    this.queue = [];
    await this.persistQueue();
    debugLog('Event queue cleared');
  }

  /**
   * Update configuration
   */
  updateConfig(config: Partial<QueueConfig>): void {
    this.config = { ...this.config, ...config };
    debugLog('Event queue config updated:', this.config);
    
    // Restart flush timer with new interval
    if (config.flushInterval) {
      this.startFlushTimer();
    }
  }

  /**
   * Destroy the queue and cleanup. Stops sending; the events not sent yet stay stored for
   * the next initialize(). They also stay in memory, because a send that is still running
   * writes the queue once more when it ends.
   */
  destroy(): void {
    this.destroyed = true;
    this.stopFlushTimer();
    debugLog('Event queue destroyed');
  }
}

/**
 * Default event queue factory
 */
export const createEventQueue = (httpClient: HttpClient, config?: Partial<QueueConfig>): EventQueue => {
  const defaultConfig: QueueConfig = {
    maxQueueSize: DEFAULT_MAX_QUEUE_SIZE,
    batchSize: 10,
    flushInterval: 30000, // 30 seconds — matches SDK constructor defaults and docs
    maxRetryCount: 3,
  };

  return new EventQueue(httpClient, { ...defaultConfig, ...config });
}; 