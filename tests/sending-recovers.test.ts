// Things that used to stop sending for hours: the phone's clock set back, an answer whose
// body never ends, and a "not reachable" verdict from the phone's own network check.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { EventQueue } from '../src/event-queue';
import { HttpClient } from '../src/http-client';
import { networkStatusManager } from '../src/network-status';
import { DatalyrSDK } from '../src/datalyr-sdk';

const START = Date.parse('2026-12-01T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const payload = (eventId: string) => ({ eventId, eventName: 'click', sessionId: 's', eventData: {} }) as any;
const ok = () => ({ ok: true, status: 200, statusText: '', headers: { get: () => null }, json: async () => ({ success: true }) });
const answer = (status: number) => ({ ...ok(), ok: false, status });
const clientConfig = { maxRetries: 0, retryDelay: 1, timeout: 15000, apiKey: 'dk_test', debug: false, useServerTracking: true };
const queueConfig = { maxQueueSize: 100, batchSize: 10, flushInterval: 30_000, maxRetryCount: 3 };

let queue: EventQueue | null = null;
beforeEach(async () => {
  jest.useFakeTimers({ now: START });
  await (AsyncStorage as any).clear();
});
afterEach(() => {
  queue?.destroy();
  queue = null;
  networkStatusManager.destroy();
  jest.useRealTimers();
});

const sentIds = (fetchMock: jest.Mock) => fetchMock.mock.calls.map((c) => JSON.parse(c[1].body).eventId);

describe('the phone clock is set back', () => {
  it('a backoff does not last until the clock catches up', async () => {
    const fetchMock = jest.fn(async () => answer(503) as any);
    global.fetch = fetchMock as any;
    queue = new EventQueue(new HttpClient('', clientConfig), queueConfig);
    await jest.advanceTimersByTimeAsync(0);
    await queue.enqueue(payload('a'));
    await jest.advanceTimersByTimeAsync(0);
    expect(queue.getStats().retryInMs).toBeGreaterThan(0);

    jest.setSystemTime(START - DAY);
    expect(queue.getStats().retryInMs).toBe(0);
    fetchMock.mockImplementation(async () => ok() as any);
    await jest.advanceTimersByTimeAsync(31_000); // one flush

    expect(queue.getStats().queueSize).toBe(0);
  });

  it('the 100-per-minute limit does not wait until the clock catches up', async () => {
    const fetchMock = jest.fn(async () => ok() as any);
    global.fetch = fetchMock as any;
    const client = new HttpClient('', clientConfig);
    for (let i = 0; i < 100; i++) await client.sendEvent(payload(`e${i}`));

    jest.setSystemTime(START - DAY);
    let delivered = false;
    void client.sendEvent(payload('after')).then((r) => { delivered = r.success; });
    await jest.advanceTimersByTimeAsync(61_000);
    expect(delivered).toBe(true);
  });

  it('a refused key is not held for longer than its 10 minutes', async () => {
    global.fetch = jest.fn(async () => answer(401) as any) as any;
    const client = new HttpClient('', clientConfig);
    expect((await client.sendEvent(payload('a'))).authPending).toBe(true);
    jest.setSystemTime(START - DAY);
    expect((await client.sendEvent(payload('a'))).authPending).toBe(true);
    jest.setSystemTime(START - DAY + 11 * 60_000);
    expect((await client.sendEvent(payload('a'))).authPending).toBeUndefined();
  });
});

describe('an answer whose body never ends', () => {
  it('counts as delivered and the queue goes on', async () => {
    const fetchMock = jest.fn(async () => ok() as any);
    fetchMock.mockImplementationOnce(async () => ({ ...ok(), json: () => new Promise(() => {}) }) as any);
    global.fetch = fetchMock as any;
    queue = new EventQueue(new HttpClient('', clientConfig), queueConfig);
    await jest.advanceTimersByTimeAsync(0);
    void queue.enqueue(payload('a'));
    void queue.enqueue(payload('b'));
    await jest.advanceTimersByTimeAsync(60_000);

    expect(sentIds(fetchMock)).toEqual(['a', 'b']);
    expect(queue.getStats().queueSize).toBe(0);
  });
});

describe('connected, but the phone says the internet is not reachable', () => {
  it('events are still sent', async () => {
    const fetchMock = jest.fn(async () => ok() as any);
    global.fetch = fetchMock as any;
    const sdk = new DatalyrSDK();
    const init = sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false } as any);
    await jest.advanceTimersByTimeAsync(1000);
    await init;
    (networkStatusManager as any).updateStateFromNetInfo({ isConnected: true, isInternetReachable: false, type: 'wifi' });
    await sdk.track('click', { event_id: 'blocked_check' });
    await jest.advanceTimersByTimeAsync(1000);
    expect(sentIds(fetchMock)).toContain('blocked_check');

    // Without a connection nothing is tried, and the event waits.
    (networkStatusManager as any).updateStateFromNetInfo({ isConnected: false, isInternetReachable: false, type: 'none' });
    await sdk.track('click', { event_id: 'offline' });
    await jest.advanceTimersByTimeAsync(1000);
    expect(sentIds(fetchMock)).not.toContain('offline');

    (networkStatusManager as any).updateStateFromNetInfo({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    await jest.advanceTimersByTimeAsync(1000);
    expect(sentIds(fetchMock)).toContain('offline');
    sdk.destroy();
  });

  it('a send that was backing off is tried at once when the internet is reachable again', async () => {
    const fetchMock = jest.fn(async () => { throw new TypeError('Network request failed'); });
    global.fetch = fetchMock as any;
    const sdk = new DatalyrSDK();
    const init = sdk.initialize({ apiKey: 'dk_test', enableAutoEvents: false } as any);
    await jest.advanceTimersByTimeAsync(20_000);
    await init;
    (networkStatusManager as any).updateStateFromNetInfo({ isConnected: true, isInternetReachable: false, type: 'wifi' });
    await sdk.track('click', { event_id: 'portal' });
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    fetchMock.mockImplementation((async () => ok()) as any);

    (networkStatusManager as any).updateStateFromNetInfo({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    await jest.advanceTimersByTimeAsync(1000);
    expect(sentIds(fetchMock as any)).toContain('portal');
    expect((sdk.getStatus() as any).queueStats.queueSize).toBe(0);
    sdk.destroy();
  });
});
