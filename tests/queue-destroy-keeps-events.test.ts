// destroy() stops sending; it must never remove events that were not sent. The queue lives
// under one storage key, so an old queue that is still finishing a send, and a new queue
// that is still loading, must not overwrite each other's events.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { EventQueue } from '../src/event-queue';
import { STORAGE_KEYS } from '../src/utils';

const flushMicrotasks = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const payload = (eventId: string, eventName = 'click') => ({ eventId, eventName, eventData: {} }) as any;
const stored = (eventId: string, extra = {}) => ({ payload: payload(eventId), timestamp: Date.now(), retryCount: 0, ...extra });
const config = { maxQueueSize: 100, batchSize: 10, flushInterval: 60_000, maxRetryCount: 3 };
const idsOnDisk = async (key: string = STORAGE_KEYS.EVENT_QUEUE) =>
  (JSON.parse((await AsyncStorage.getItem(key)) || '[]') as any[]).map((e) => e.payload.eventId);

/** A client whose sends wait until the test answers them. */
function heldClient() {
  const sent: string[] = [];
  const answers: Array<(r: any) => void> = [];
  const client = {
    sendEvent: (p: any) => { sent.push(p.eventId); return new Promise((resolve) => answers.push(resolve)); },
    avoidTrackingHostFor() {},
  } as any;
  return { client, sent, answer: (r: any = { success: true, status: 200 }) => answers.shift()!(r) };
}

const queues: EventQueue[] = [];
const makeQueue = (client: any) => { const q = new EventQueue(client, config); queues.push(q); return q; };

beforeEach(async () => { await (AsyncStorage as any).clear(); });
afterEach(() => { queues.splice(0).forEach((q) => q.destroy()); jest.restoreAllMocks(); });

describe('events survive destroy()', () => {
  it('a send that ends after destroy() leaves the unsent events stored', async () => {
    await AsyncStorage.setItem(STORAGE_KEYS.EVENT_QUEUE, JSON.stringify([stored('a'), stored('b'), stored('c')]));
    const http = heldClient();
    const q = makeQueue(http.client);
    await flushMicrotasks();
    expect(http.sent).toEqual(['a']);

    q.destroy();
    http.answer();
    await flushMicrotasks();

    expect(await idsOnDisk()).toEqual(['b', 'c']);
    expect(http.sent).toEqual(['a']); // nothing is sent after destroy()
  });

  it('an event tracked during destroy() is added to the backlog, not written over it', async () => {
    await AsyncStorage.setItem(STORAGE_KEYS.EVENT_QUEUE, JSON.stringify([stored('a'), stored('b')]));
    const q = makeQueue({ sendEvent: async () => ({ success: false, status: 0, authPending: true }) });
    await flushMicrotasks();

    q.destroy();
    await q.enqueue(payload('end', 'session_end'));

    expect(await idsOnDisk()).toEqual(['a', 'b', 'end']);
  });

  it('a queue created after destroy() owns the stored events', async () => {
    await AsyncStorage.setItem(STORAGE_KEYS.EVENT_QUEUE, JSON.stringify([stored('a'), stored('b')]));
    const first = heldClient();
    const old = makeQueue(first.client);
    await flushMicrotasks();
    old.destroy();

    const second = heldClient();
    const next = makeQueue(second.client);
    await flushMicrotasks();
    await next.enqueue(payload('new'));
    first.answer(); // the old queue's last send succeeds
    await old.enqueue(payload('late'));
    await flushMicrotasks();

    expect(await idsOnDisk()).toEqual(['b', 'new', 'late']);
  });

  it('dead-letter events survive a destroy() during their replay', async () => {
    await AsyncStorage.setItem(STORAGE_KEYS.DEAD_LETTER_QUEUE, JSON.stringify([stored('dead')]));
    const realGet = AsyncStorage.getItem;
    let q: EventQueue;
    jest.spyOn(AsyncStorage, 'getItem').mockImplementation(async (key: string) => {
      const value = await realGet(key);
      if (key === STORAGE_KEYS.DEAD_LETTER_QUEUE) q.destroy();
      return value;
    });
    q = makeQueue({ sendEvent: async () => ({ success: true, status: 200 }) });
    await flushMicrotasks();

    expect(await idsOnDisk(STORAGE_KEYS.DEAD_LETTER_QUEUE)).toEqual(['dead']);
  });
});

describe('events survive start-up', () => {
  it('an event tracked while the backlog is still loading never replaces it on disk', async () => {
    await AsyncStorage.setItem(STORAGE_KEYS.EVENT_QUEUE, JSON.stringify([stored('a'), stored('b')]));
    const realGet = AsyncStorage.getItem;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    jest.spyOn(AsyncStorage, 'getItem').mockImplementation(async (key: string) => {
      if (key === STORAGE_KEYS.EVENT_QUEUE) await gate;
      return realGet(key);
    });
    const q = makeQueue({ sendEvent: async () => ({ success: false, status: 0, authPending: true }) });
    const tracked = q.enqueue(payload('new'));
    await flushMicrotasks();
    jest.restoreAllMocks();
    expect(await idsOnDisk()).toEqual(['a', 'b']); // a kill here loses nothing already saved

    release();
    await tracked;
    expect(await idsOnDisk()).toEqual(['a', 'b', 'new']);
  });

  it('replayed dead-letter events are saved in the queue before they leave the dead-letter store', async () => {
    await AsyncStorage.setItem(STORAGE_KEYS.DEAD_LETTER_QUEUE, JSON.stringify([stored('dead')]));
    const realRemove = AsyncStorage.removeItem;
    let queueWhenRemoved: string[] | null = null;
    jest.spyOn(AsyncStorage, 'removeItem').mockImplementation(async (key: string) => {
      if (key === STORAGE_KEYS.DEAD_LETTER_QUEUE) queueWhenRemoved = await idsOnDisk();
      return realRemove(key);
    });
    makeQueue({ sendEvent: async () => ({ success: false, status: 0, authPending: true }) });
    await flushMicrotasks();

    expect(queueWhenRemoved).toEqual(['dead']);
  });
});
