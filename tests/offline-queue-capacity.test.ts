// What a long offline period keeps, and what storing it costs.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createEventQueue, EventQueue, DEFAULT_MAX_QUEUE_SIZE } from '../src/event-queue';
import { Storage, STORAGE_KEYS } from '../src/utils';

const disk: Map<string, string> = (AsyncStorage as any).__store;
const payload = (eventId: string, eventName = 'click', eventData: any = {}) => ({ eventId, eventName, eventData }) as any;
const settle = async () => { for (let i = 0; i < 400; i++) await Promise.resolve(); };

/** Offline until told otherwise; records what arrives. */
function makeClient() {
  const sent: string[] = [];
  const state = { online: false };
  return {
    sent, state,
    client: {
      sendEvent: async (p: any) => {
        if (!state.online) return { success: false, status: 0, transient: true };
        sent.push(p.eventId);
        return { success: true, status: 200 };
      },
      avoidTrackingHostFor() {},
    } as any,
  };
}

const queues: EventQueue[] = [];
const offlineQueue = async (client: any, config = {}) => {
  const q = createEventQueue(client, { flushInterval: 999_999, ...config });
  q.setOnlineStatus(false);
  queues.push(q);
  await settle();
  return q;
};
const storedIds = () => {
  const pages = [0, ...JSON.parse(disk.get(STORAGE_KEYS.EVENT_QUEUE_PAGES) || '[]')];
  return pages.flatMap((n: number) => JSON.parse(disk.get(n ? `${STORAGE_KEYS.EVENT_QUEUE}:${n}` : STORAGE_KEYS.EVENT_QUEUE) || '[]')
    .map((e: any) => e.payload.eventId));
};

beforeEach(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  await (AsyncStorage as any).clear();
});
afterEach(() => {
  queues.splice(0).forEach((q) => q.destroy());
  jest.restoreAllMocks();
});

describe('a full queue', () => {
  it('keeps 1,000 events, and the install, purchase and identity from before them', async () => {
    const { client, sent, state } = makeClient();
    const q = await offlineQueue(client);
    await q.enqueue(payload('install', 'app_install'));
    await q.enqueue(payload('identity', '$identify'));
    await q.enqueue(payload('purchase', 'order_done', { revenue: 49.99 }));
    for (let i = 0; i < 1200; i++) await q.enqueue(payload(`e${i}`));
    expect(q.getStats().queueSize).toBe(DEFAULT_MAX_QUEUE_SIZE);

    state.online = true;
    q.setOnlineStatus(true);
    await q.flush();
    await settle();
    expect(sent.slice(0, 3)).toEqual(['install', 'identity', 'purchase']);
    expect(sent).toContain('e1199');
  });

  it('sends events that had to make room once the queue is empty, without a restart', async () => {
    const { client, sent, state } = makeClient();
    const q = await offlineQueue(client, { maxQueueSize: 5 });
    for (let i = 0; i < 12; i++) await q.enqueue(payload(`e${i}`));
    state.online = true;
    (q as any).isOnline = true; // no reconnect event: that replays the store by itself
    await q.flush();
    await settle();
    expect([...sent].sort()).toEqual(Array.from({ length: 12 }, (_, i) => `e${i}`).sort());
    expect(disk.get(STORAGE_KEYS.DEAD_LETTER_QUEUE)).toBeUndefined();
  });

  it('keeps purchases over ordinary events in the dead-letter store too', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client, { maxQueueSize: 1 });
    await q.enqueue(payload('purchase', 'purchase', { value: 5 }));
    await q.enqueue(payload('newer_purchase', 'purchase', { value: 6 }));
    for (let i = 0; i < 150; i++) await q.enqueue(payload(`e${i}`));
    const parked = JSON.parse(disk.get(STORAGE_KEYS.DEAD_LETTER_QUEUE)!).map((e: any) => e.payload.eventId);
    expect(parked).toHaveLength(100);
    expect([...parked, ...storedIds()]).toEqual(expect.arrayContaining(['purchase', 'newer_purchase']));
  });
});

describe('the queue on disk', () => {
  it('stores up to 50 events as before, more in further pages, and loads them in order', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client);
    for (let i = 0; i < 50; i++) await q.enqueue(payload(`e${i}`));
    expect(JSON.parse(disk.get(STORAGE_KEYS.EVENT_QUEUE)!)).toHaveLength(50);
    expect(disk.has(STORAGE_KEYS.EVENT_QUEUE_PAGES)).toBe(false);
    for (let i = 50; i < 130; i++) await q.enqueue(payload(`e${i}`));

    q.destroy();
    const next = await offlineQueue(client);
    expect((next as any).queue.map((e: any) => e.payload.eventId)).toEqual(Array.from({ length: 130 }, (_, i) => `e${i}`));
  });

  it('loads the 100 events an older SDK stored under one key', async () => {
    disk.set(STORAGE_KEYS.EVENT_QUEUE, JSON.stringify(
      Array.from({ length: 100 }, (_, i) => ({ payload: payload(`old${i}`), timestamp: Date.now(), retryCount: 0 }))));
    const { client } = makeClient();
    const q = await offlineQueue(client);
    await q.enqueue(payload('new'));
    expect(storedIds()).toEqual([...Array.from({ length: 100 }, (_, i) => `old${i}`), 'new']);
  });

  it('one more event rewrites one page, not the whole queue', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client);
    for (let i = 0; i < 500; i++) await q.enqueue(payload(`e${i}`, 'click', { text: 'x'.repeat(1000) }));
    const write = jest.spyOn(AsyncStorage, 'setItem');
    await q.enqueue(payload('one_more'));
    expect(write.mock.calls.reduce((sum, [, value]) => sum + value.length, 0)).toBeLessThan(70_000);
  });

  it('a burst of un-awaited events shares its writes', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client);
    const write = jest.spyOn(AsyncStorage, 'setItem');
    await Promise.all(Array.from({ length: 300 }, (_, i) => q.enqueue(payload(`e${i}`))));
    expect(storedIds()).toHaveLength(300);
    expect(write.mock.calls.length).toBeLessThan(20);
  });

  it('never stores a value over the 2 MB Android can read back', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client);
    for (let i = 0; i < 40; i++) await q.enqueue(payload(`big${i}`, 'click', { blob: 'x'.repeat(190_000) }));
    const sizes = [...disk.values()].map((v) => v.length);
    expect(Math.max(...sizes)).toBeLessThan(700_000);
    expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThan(2_600_000);
    expect(storedIds()).toContain('big39');
  });

  it('a kill at any write loses no event saved before it', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client);
    const realSet = AsyncStorage.setItem;
    let saved: string[] = [];
    jest.spyOn(AsyncStorage, 'setItem').mockImplementation(async (key: string, value: string) => {
      expect(storedIds()).toEqual(expect.arrayContaining(saved)); // what a restart would read now
      await realSet(key, value);
      expect(storedIds()).toEqual(expect.arrayContaining(saved));
    });
    for (let i = 0; i < 160; i++) {
      await q.enqueue(payload(`e${i}`));
      saved = [...saved, `e${i}`];
    }
    expect(storedIds()).toHaveLength(160);
  });

  it('a failed write is tried again with the next event', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client);
    jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('database or disk is full'));
    await q.enqueue(payload('a'));
    await q.enqueue(payload('b'));
    expect(storedIds()).toEqual(['a', 'b']);
  });

  it('is empty again after everything was sent', async () => {
    const { client, state } = makeClient();
    const q = await offlineQueue(client);
    for (let i = 0; i < 120; i++) await q.enqueue(payload(`e${i}`));
    state.online = true;
    q.setOnlineStatus(true);
    await q.flush();
    await settle();
    expect(storedIds()).toEqual([]);
    expect([...disk.keys()].filter((k) => k.startsWith(`${STORAGE_KEYS.EVENT_QUEUE}:`))).toEqual([]);
  });
});

describe('storage that fails or is cleared', () => {
  const later = async () => new Promise((resolve) => setTimeout(resolve, 0));
  const parkedIds = () => JSON.parse(disk.get(STORAGE_KEYS.DEAD_LETTER_QUEUE) || '[]').map((e: any) => e.payload.eventId);
  const failWrites = (key: string, times = Infinity) => {
    const realSet = AsyncStorage.setItem;
    jest.spyOn(AsyncStorage, 'setItem').mockImplementation(async (k: string, v: string) => {
      if (k === key && times-- > 0) throw new Error('disk full');
      return realSet(k, v);
    });
  };

  it('the app clears AsyncStorage: every queued event is stored again', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client);
    for (let i = 0; i < 120; i++) await q.enqueue(payload(`e${i}`));
    await AsyncStorage.clear();
    await q.enqueue(payload('after'));
    expect(storedIds()).toHaveLength(121);
  });

  it('the app clears AsyncStorage at 50 events: the first page is stored again too', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client);
    for (let i = 0; i < 50; i++) await q.enqueue(payload(`e${i}`));
    await AsyncStorage.clear();
    await q.enqueue(payload('after'));
    expect(storedIds()).toHaveLength(51);
  });

  it('Storage.clear() removes every page', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client);
    for (let i = 0; i < 120; i++) await q.enqueue(payload(`e${i}`));
    await Storage.clear();
    expect([...disk.keys()].filter((key) => key.startsWith(STORAGE_KEYS.EVENT_QUEUE))).toEqual([]);
  });

  it('one failed read at launch costs no events', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client);
    for (let i = 0; i < 120; i++) await q.enqueue(payload(`e${i}`));
    q.destroy();
    const realGet = AsyncStorage.getItem;
    const failed = new Set<string>();
    jest.spyOn(AsyncStorage, 'getItem').mockImplementation(async (key: string) => {
      if (!failed.has(key)) { failed.add(key); throw new Error('locked'); }
      return realGet(key);
    });
    expect((await offlineQueue(client)).getStats().queueSize).toBe(120);
  });

  it('a page that cannot be read in this launch is left for the next one', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client);
    for (let i = 0; i < 120; i++) await q.enqueue(payload(`e${i}`));
    q.destroy();
    const realGet = AsyncStorage.getItem;
    const broken = jest.spyOn(AsyncStorage, 'getItem').mockImplementation(async (key: string) => {
      if (key === `${STORAGE_KEYS.EVENT_QUEUE}:1`) throw new Error('locked');
      return realGet(key);
    });
    const second = await offlineQueue(client);
    for (let i = 0; i < 60; i++) await second.enqueue(payload(`new${i}`));
    second.destroy();
    broken.mockRestore();
    expect((await offlineQueue(client)).getStats().queueSize).toBe(180);
  });

  it('a dead-letter write that fails does not lose the event that made room', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client, { maxQueueSize: 2 });
    failWrites(STORAGE_KEYS.DEAD_LETTER_QUEUE, 1);
    for (const id of ['a', 'b', 'c']) await q.enqueue(payload(id));
    expect(storedIds()).toContain('a');
    await q.enqueue(payload('d'));
    expect(parkedIds()).toEqual(['a', 'b']);
  });

  it('a dead-letter store that cannot be rewritten is not sent again and again', async () => {
    const { client, sent, state } = makeClient();
    const q = await offlineQueue(client, { maxQueueSize: 5 });
    for (let i = 0; i < 20; i++) await q.enqueue(payload(`e${i}`));
    failWrites(STORAGE_KEYS.DEAD_LETTER_QUEUE);
    state.online = true;
    (q as any).isOnline = true;
    await q.flush();
    for (let i = 0; i < 50; i++) await later();
    expect(new Set(sent).size).toBeGreaterThanOrEqual(10);
    expect(sent.length).toBeLessThan(60);
  });

  it('a kill during a burst on a full queue loses nothing stored before', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client, { maxQueueSize: 60 });
    for (let i = 0; i < 60; i++) await q.enqueue(payload(`e${i}`));
    const before = storedIds();
    const realSet = AsyncStorage.setItem;
    jest.spyOn(AsyncStorage, 'setItem').mockImplementation(async (key: string, value: string) => {
      await realSet(key, value);
      expect([...storedIds(), ...parkedIds()]).toEqual(expect.arrayContaining(before));
    });
    const first = q.enqueue(payload('n0'));
    for (let i = 0; i < 6; i++) await Promise.resolve();
    await Promise.all([first, q.enqueue(payload('n1')), q.enqueue(payload('n2'))]);
    expect(storedIds()).toHaveLength(60);
  });

  it('events that only had to make room are sent after more than a week offline', async () => {
    const { client, sent, state } = makeClient();
    const q = await offlineQueue(client, { maxQueueSize: 3 });
    for (let i = 0; i < 6; i++) await q.enqueue(payload(`e${i}`));
    const now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now + 8 * 24 * 60 * 60 * 1000);
    state.online = true;
    q.setOnlineStatus(true);
    await settle(); await settle(); await settle();
    expect([...sent].sort()).toEqual(['e0', 'e1', 'e2', 'e3', 'e4', 'e5']);
  });

  describe('while the dead-letter store is put back in the queue', () => {
    const parked = (ids: string[]) => disk.set(STORAGE_KEYS.DEAD_LETTER_QUEUE, JSON.stringify(ids.map((id) => (
      { payload: payload(id), timestamp: Date.now(), retryCount: 0, evicted: true }))));

    it('an event that has to make room is not lost', async () => {
      parked(['p0', 'p1']);
      const { client } = makeClient();
      const realSet = AsyncStorage.setItem;
      let added: Promise<void> | undefined;
      const q = createEventQueue(client, { flushInterval: 999_999, maxQueueSize: 2 });
      queues.push(q);
      q.setOnlineStatus(false);
      jest.spyOn(AsyncStorage, 'setItem').mockImplementation(async (key: string, value: string) => {
        // Tracked while the queue with p0 and p1 is being written.
        if (key === STORAGE_KEYS.EVENT_QUEUE && value.includes('p1')) added ??= q.enqueue(payload('new'));
        return realSet(key, value);
      });
      await settle();
      await added;
      await settle();
      expect([...storedIds(), ...parkedIds()].sort()).toEqual(['new', 'p0', 'p1']);
    });

    it('the byte limit counts, so the next event does not push others out', async () => {
      const { client } = makeClient();
      const big = { pad: 'x'.repeat(100_000) };
      const first = await offlineQueue(client);
      for (let i = 0; i < 21; i++) await first.enqueue(payload(`e${i}`, 'click', big));
      const size = first.getStats().queueSize;
      first.destroy();
      expect(size).toBeLessThan(21);
      expect((await offlineQueue(client)).getStats().queueSize).toBe(size);
    });

    it('a full disk does not empty the dead-letter store', async () => {
      parked(['p0', 'p1']);
      const { client } = makeClient();
      failWrites(STORAGE_KEYS.EVENT_QUEUE);
      const q = await offlineQueue(client);
      expect(parkedIds()).toEqual(['p0', 'p1']);
      q.networkRestored();
      await settle();
      expect(q.getStats().queueSize).toBe(2);
    });
  });

  it('a list of pages that cannot be read in this launch costs no events', async () => {
    const { client } = makeClient();
    const first = await offlineQueue(client);
    for (let i = 0; i < 120; i++) await first.enqueue(payload(`e${i}`));
    first.destroy();
    const realGet = AsyncStorage.getItem;
    const broken = jest.spyOn(AsyncStorage, 'getItem').mockImplementation(async (key: string) => {
      if (key === STORAGE_KEYS.EVENT_QUEUE_PAGES) throw new Error('locked');
      return realGet(key);
    });
    const second = await offlineQueue(client);
    await second.enqueue(payload('a'));
    broken.mockRestore();
    await second.enqueue(payload('b'));
    second.destroy();
    expect(storedIds()).toHaveLength(122);
    expect((await offlineQueue(client)).getStats().queueSize).toBe(122);
  });

  it('a first page that cannot be read in this launch is left for the next one', async () => {
    const { client } = makeClient();
    const first = await offlineQueue(client);
    await first.enqueue(payload('old'));
    first.destroy();
    const realGet = AsyncStorage.getItem;
    const broken = jest.spyOn(AsyncStorage, 'getItem').mockImplementation(async (key: string) => {
      if (key === STORAGE_KEYS.EVENT_QUEUE) throw new Error('locked');
      return realGet(key);
    });
    const second = await offlineQueue(client);
    await second.enqueue(payload('new'));
    second.destroy();
    broken.mockRestore();
    expect(storedIds()).toEqual(['old', 'new']);
  });

  it('a value from an older SDK that Android can never read does not block the queue', async () => {
    const { client } = makeClient();
    const realGet = AsyncStorage.getItem;
    let tooBig = true;
    jest.spyOn(AsyncStorage, 'getItem').mockImplementation(async (key: string) => {
      if (tooBig && (key === STORAGE_KEYS.EVENT_QUEUE || key === STORAGE_KEYS.DEAD_LETTER_QUEUE)) {
        throw new Error('Row too big to fit into CursorWindow requiredPos=0, totalPos=1');
      }
      return realGet(key);
    });
    const q = await offlineQueue(client, { maxQueueSize: 1 });
    await q.enqueue(payload('a'));
    await q.enqueue(payload('b'));
    tooBig = false;
    expect([storedIds(), parkedIds()]).toEqual([['b'], ['a']]);
  });

  it('a dead-letter store that cannot be read now is not replaced', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client, { maxQueueSize: 1 });
    await q.enqueue(payload('a'));
    await q.enqueue(payload('b'));
    const realGet = AsyncStorage.getItem;
    const broken = jest.spyOn(AsyncStorage, 'getItem').mockImplementation(async (key: string) => {
      if (key === STORAGE_KEYS.DEAD_LETTER_QUEUE) throw new Error('locked');
      return realGet(key);
    });
    await q.enqueue(payload('c'));
    broken.mockRestore();
    await q.enqueue(payload('d'));
    expect(parkedIds()).toEqual(['a', 'b', 'c']);
  });

  it('clear() during start-up also clears the stored events', async () => {
    const { client } = makeClient();
    const first = await offlineQueue(client);
    await first.enqueue(payload('old'));
    first.destroy();
    const second = createEventQueue(client, { flushInterval: 999_999 });
    queues.push(second);
    second.setOnlineStatus(false);
    const cleared = second.clear();
    const added = second.enqueue(payload('new'));
    await Promise.all([cleared, added]);
    expect(storedIds()).toEqual(['new']);
  });

  it('an event that had to make room while its batch was sent goes out once', async () => {
    const { client, sent, state } = makeClient();
    const q = await offlineQueue(client, { maxQueueSize: 5 });
    for (let i = 0; i < 5; i++) await q.enqueue(payload(`e${i}`));
    state.online = true;
    const send = client.sendEvent;
    let burst: Promise<unknown> | undefined;
    client.sendEvent = async (p: any) => {
      burst ??= Promise.all(['n0', 'n1', 'n2'].map((id) => q.enqueue(payload(id))));
      await later();
      return send(p);
    };
    q.setOnlineStatus(true);
    for (let i = 0; i < 60; i++) await later();
    await burst;
    expect([...sent].sort()).toEqual(['e0', 'e1', 'e2', 'e3', 'e4', 'n0', 'n1', 'n2']);
  });

  it('an event given up on while the dead-letter store is replayed is parked', async () => {
    const { client } = makeClient();
    client.sendEvent = async () => ({ success: false, error: 'HTTP 302' });
    const q = await offlineQueue(client, { maxRetryCount: 1 });
    disk.set(STORAGE_KEYS.DEAD_LETTER_QUEUE, JSON.stringify([{ payload: payload('old'), timestamp: Date.now(), retryCount: 0, replayCount: 3 }]));
    const realGet = AsyncStorage.getItem;
    jest.spyOn(AsyncStorage, 'getItem').mockImplementation(async (key: string) => {
      if (key === STORAGE_KEYS.DEAD_LETTER_QUEUE) for (let i = 0; i < 10; i++) await later();
      return realGet(key);
    });
    q.setOnlineStatus(true);
    await q.enqueue(payload('purchase', 'purchase'));
    for (let i = 0; i < 80; i++) await later();
    expect([...parkedIds(), ...storedIds()]).toContain('purchase');
  });

  it('a page that cannot be read in two launches is still there for the third', async () => {
    const { client } = makeClient();
    const first = await offlineQueue(client);
    for (let i = 0; i < 200; i++) await first.enqueue(payload(`e${i}`));
    const realGet = AsyncStorage.getItem;
    const broken = jest.spyOn(AsyncStorage, 'getItem').mockImplementation(async (key: string) => {
      if (key === `${STORAGE_KEYS.EVENT_QUEUE}:2`) throw new Error('disk I/O error');
      return realGet(key);
    });
    for (const id of ['x1', 'x2']) {
      queues.splice(0).forEach((q) => q.destroy());
      (EventQueue as any).latest = null;
      const q = await offlineQueue(client);
      // Page 1 was delivered, so the list of pages is written again.
      (q as any).queue = (q as any).queue.filter((e: any) => !/^e[5-9].$/.test(e.payload.eventId));
      await q.enqueue(payload(id));
    }
    broken.mockRestore();
    expect(storedIds()).toEqual(expect.arrayContaining(['e100', 'e149', 'x1', 'x2']));
  });

  it('a phone short of memory while reading does not lose the stored events', async () => {
    const { client } = makeClient();
    const first = await offlineQueue(client);
    for (let i = 0; i < 120; i++) await first.enqueue(payload(`e${i}`));
    first.destroy();
    (EventQueue as any).latest = null;
    const broken = jest.spyOn(AsyncStorage, 'getItem').mockRejectedValue(
      new Error("Could not allocate CursorWindow '/data/user/0/x/databases/RKStorage' of size 2097152 due to error -12."));
    const second = await offlineQueue(client);
    await second.enqueue(payload('new'));
    broken.mockRestore();
    await second.enqueue(payload('newer'));
    expect(storedIds()).toHaveLength(122);
  });

  it('a kill while a replayed event moves to another page leaves it stored', async () => {
    const { client } = makeClient();
    const q = await offlineQueue(client, { maxQueueSize: 60 });
    const realSet = AsyncStorage.setItem;
    const full = jest.spyOn(AsyncStorage, 'setItem').mockImplementation(async (key: string, value: string) => {
      if (key === STORAGE_KEYS.DEAD_LETTER_QUEUE) throw new Error('full');
      return realSet(key, value);
    });
    for (let i = 0; i < 61; i++) await q.enqueue(payload(`e${i}`));
    expect(storedIds()).toContain('e0'); // it made room, and waits with the queue
    q.updateConfig({ maxQueueSize: 100 });
    full.mockRestore();
    const seen: boolean[] = [];
    jest.spyOn(AsyncStorage, 'setItem').mockImplementation(async (key: string, value: string) => {
      if (key === STORAGE_KEYS.DEAD_LETTER_QUEUE) throw new Error('full');
      await realSet(key, value);
      seen.push(storedIds().includes('e0'));
    });
    q.setOnlineStatus(true);
    for (let i = 0; i < 20; i++) await later();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(false);
  });

  it('events survive AsyncStorage.clear() followed by a new initialize()', async () => {
    const { client } = makeClient();
    const first = await offlineQueue(client);
    for (let i = 0; i < 30; i++) await first.enqueue(payload(`e${i}`));
    await (AsyncStorage as any).clear();
    first.destroy();
    expect((await offlineQueue(client)).getStats().queueSize).toBe(30);
  });

  it('counts an event that is too large, and keeps the counts when they cannot be read', async () => {
    disk.set(STORAGE_KEYS.DROPPED_EVENT_COUNTS, '{"dead_letter_full":40,"rejected":2}');
    const { client } = makeClient();
    client.sendEvent = async () => ({ success: false, payloadTooLarge: true, status: 413 });
    const q = await offlineQueue(client);
    q.setOnlineStatus(true);
    await q.enqueue(payload('big'));
    for (let i = 0; i < 10; i++) await later();
    expect(parkedIds()).toEqual(['big']);
    const realGet = AsyncStorage.getItem;
    const broken = jest.spyOn(AsyncStorage, 'getItem').mockImplementation(async (key: string) => {
      if (key === STORAGE_KEYS.DROPPED_EVENT_COUNTS) throw new Error('locked');
      return realGet(key);
    });
    q.networkRestored();
    for (let i = 0; i < 10; i++) await later();
    broken.mockRestore();
    expect(await q.getDroppedCounts()).toEqual({ dead_letter_full: 40, rejected: 3 });
  });
});
