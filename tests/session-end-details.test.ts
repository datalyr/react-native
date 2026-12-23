// session_end must say how long the session was, and belong to the session that ended.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DatalyrSDK } from '../src/datalyr-sdk';
import { networkStatusManager } from '../src/network-status';

const RN = require('react-native');
const START = Date.parse('2026-12-01T12:00:00Z');
const MINUTE = 60_000;

let sent: any[];
let appState: (state: string) => void;
const sdks: DatalyrSDK[] = [];

/** One app launch. */
const launch = async () => {
  const sdk = new DatalyrSDK();
  sdks.push(sdk);
  const init = sdk.initialize({ apiKey: 'dk_test' });
  await jest.advanceTimersByTimeAsync(1000);
  await init;
  return sdk;
};
/** The app is killed: nothing of it runs again. */
const kill = () => { jest.clearAllTimers(); networkStatusManager.destroy(); };

beforeEach(async () => {
  jest.useFakeTimers({ now: START });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(RN.AppState, 'addEventListener').mockImplementation(((_: string, l: any) => { appState = l; return { remove() {} }; }) as any);
  await (AsyncStorage as any).clear();
  sent = [];
  (global as any).fetch = async (_url: string, init: any) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
  };
});
afterEach(() => { kill(); sdks.length = 0; jest.useRealTimers(); jest.restoreAllMocks(); });
const all = (event: string) => sent.filter((e) => e.event === event);

it('a session ended by an app kill in the background reports its real length and counts', async () => {
  const sdk = await launch();
  await jest.advanceTimersByTimeAsync(4 * MINUTE);
  await sdk.track('click');
  await sdk.screen('Home');
  await jest.advanceTimersByTimeAsync(MINUTE);
  appState('background');
  await jest.advanceTimersByTimeAsync(100);
  kill();

  jest.setSystemTime(START + 24 * 60 * MINUTE);
  await launch();
  const [end] = all('session_end');
  expect(Math.abs(end.properties.duration_seconds - 300)).toBeLessThanOrEqual(2);
  expect(end.properties.pageviews).toBe(1);
  expect(end.properties.events).toBeGreaterThanOrEqual(2);
});

it('a session ended by a crash in use reports its length to within half a minute', async () => {
  const sdk = await launch();
  for (let i = 0; i < 20; i++) {
    await jest.advanceTimersByTimeAsync(10_000);
    await sdk.track('click');
  }
  kill();
  jest.setSystemTime(START + 24 * 60 * MINUTE);
  await launch();
  const [end] = all('session_end');
  expect(end.properties.duration_seconds).toBeGreaterThanOrEqual(170);
  expect(end.properties.duration_seconds).toBeLessThanOrEqual(201);
});

it('session_end carries the id and time of the session that ended, not of the new one', async () => {
  await launch();
  await jest.advanceTimersByTimeAsync(5 * MINUTE);
  appState('background');
  await jest.advanceTimersByTimeAsync(100);
  const backgroundedAt = Date.now() - 100;
  jest.setSystemTime(START + 3 * 60 * MINUTE);
  appState('active');
  await jest.advanceTimersByTimeAsync(1000);

  const [firstStart, secondStart] = all('session_start');
  const [end] = all('session_end');
  expect(secondStart.context.session_id).not.toBe(firstStart.context.session_id);
  expect(end.context.session_id).toBe(firstStart.context.session_id);
  expect(end.properties.sessionId).toBe(firstStart.context.session_id);
  expect(Date.parse(end.timestamp)).toBe(backgroundedAt);
});

it('an app cannot set the time or session of its own events this way', async () => {
  const sdk = await launch();
  await sdk.track('click', { timestamp: 1 });
  await jest.advanceTimersByTimeAsync(100);
  expect(Date.parse(all('click')[0].timestamp)).toBeGreaterThanOrEqual(START);
});

it('activity saves the session at most every 30 seconds', async () => {
  const sdk = await launch();
  const write = jest.spyOn(AsyncStorage, 'setItem');
  for (let i = 0; i < 60; i++) { await sdk.track('click'); await jest.advanceTimersByTimeAsync(1000); }
  expect(write.mock.calls.filter(([key]) => key === '@datalyr/current_session').length).toBeLessThanOrEqual(3);
});

it('a slow start-up does not move a recovered session_end to the new session', async () => {
  const { playInstallReferrerIntegration } = require('../src/integrations');
  await launch();
  await jest.advanceTimersByTimeAsync(5 * MINUTE);
  appState('background');
  await jest.advanceTimersByTimeAsync(100);
  const backgroundedAt = Date.now() - 100;
  kill();

  jest.setSystemTime(START + 24 * 60 * MINUTE);
  jest.spyOn(playInstallReferrerIntegration, 'initialize').mockImplementation(() => new Promise<void>((resolve) => { setTimeout(resolve, 500); }));
  await launch();
  const [end] = all('session_end');
  expect(end.context.session_id).toBe(all('session_start')[0].context.session_id);
  expect(Date.parse(end.timestamp)).toBe(backgroundedAt);
});

it('an account switch ends the session as the first user, and the second gets their own', async () => {
  const sdk = await launch();
  await sdk.identify('user_a');
  await jest.advanceTimersByTimeAsync(5 * MINUTE);
  await sdk.identify('user_b');
  await jest.advanceTimersByTimeAsync(1000);

  const [end, ...moreEnds] = all('session_end');
  const [first, second, ...moreStarts] = all('session_start');
  expect([moreEnds, moreStarts]).toEqual([[], []]);
  expect(end.userId).toBe('user_a');
  expect([end.context.session_id, end.anonymousId]).toEqual([first.context.session_id, first.anonymousId]);
  expect(second.anonymousId).not.toBe(first.anonymousId);
  const [identifyB] = all('$identify').filter((e) => e.userId === 'user_b');
  expect(second.context.session_id).toBe(identifyB.context.session_id);
});

it('two "active" events close together end and start the session once', async () => {
  await launch();
  jest.setSystemTime(START + 3 * 60 * MINUTE);
  appState('active');
  appState('active');
  await jest.advanceTimersByTimeAsync(1000);
  expect([all('session_end').length, all('session_start').length]).toEqual([1, 2]);
});

it('a session that got a new id in the background is ended and started', async () => {
  await launch();
  await jest.advanceTimersByTimeAsync(29 * MINUTE);
  appState('background');
  await jest.advanceTimersByTimeAsync(2 * MINUTE);
  appState('active');
  await jest.advanceTimersByTimeAsync(1000);
  const [first, second] = all('session_start');
  expect(second.context.session_id).not.toBe(first.context.session_id);
  expect(all('session_end')[0].context.session_id).toBe(first.context.session_id);
});

it('a session_end sent again after a kill has the same event id', async () => {
  await launch();
  const stored = await AsyncStorage.getItem('@datalyr/current_session');
  const session = JSON.parse(stored!);
  kill();
  jest.setSystemTime(START + 24 * 60 * MINUTE);
  await launch();
  kill();
  await AsyncStorage.setItem('@datalyr/current_session', JSON.stringify(session)); // the removal was lost
  jest.setSystemTime(START + 48 * 60 * MINUTE);
  await launch();
  const ends = all('session_end').filter((e) => e.context.session_id === session.sessionId);
  expect(ends).toHaveLength(2);
  expect(ends[1].eventId).toBe(ends[0].eventId);
});

it('trackSessions: false sends no session events, also after the background', async () => {
  const sdk = new DatalyrSDK();
  const init = sdk.initialize({ apiKey: 'dk_test', autoEventConfig: { trackSessions: false } } as any);
  await jest.advanceTimersByTimeAsync(1000);
  await init;
  appState('active');
  await jest.advanceTimersByTimeAsync(1000);
  expect([...all('session_start'), ...all('session_end')]).toEqual([]);
});

describe('an app that does not wait for reset()', () => {
  const next: Array<[string, (sdk: DatalyrSDK) => Promise<void>, string | undefined]> = [
    ['the same user again', (sdk) => sdk.identify('user_a', { plan: 'a' }), 'user_a'],
    ['another user', (sdk) => sdk.identify('user_b'), 'user_b'],
    ['a guest', (sdk) => sdk.identify('guest_1', undefined, { provisional: true }), 'guest_1'],
    ['nobody', async () => {}, undefined],
  ];
  it.each(next)('then %s', async (_name, identify, user) => {
    const sdk = await launch();
    await sdk.identify('user_a', { plan: 'a' });
    await jest.advanceTimersByTimeAsync(MINUTE);
    void sdk.reset();
    void identify(sdk);
    void sdk.track('right_after');
    await jest.advanceTimersByTimeAsync(3000);
    await sdk.track('later');
    await jest.advanceTimersByTimeAsync(1000);
    // A guest id is only used after storage was asked whether someone is signed in.
    expect(all('right_after')[0].userId).toBe(user === 'guest_1' ? undefined : user);
    expect(all('later')[0].userId).toBe(user);
    const stored = await AsyncStorage.getItem('@datalyr/user_id');
    expect(stored ? JSON.parse(stored) : undefined).toBe(user);
    expect(all('session_end').map((e) => e.userId)).toEqual(['user_a']);
  });

  it('an event tracked right before it stays with the user who leaves', async () => {
    const sdk = await launch();
    await sdk.identify('user_a');
    const { anonymousId } = sdk.getStatus();
    void sdk.track('last_click');
    void sdk.reset();
    await jest.advanceTimersByTimeAsync(3000);
    expect([all('last_click')[0].userId, all('last_click')[0].anonymousId]).toEqual(['user_a', anonymousId]);
  });
});

it.each([['before', true], ['after', false]])('the app becomes active just %s a reset(): no session of one user under the ids of the next', async (_name, first) => {
  const sdk = await launch();
  await sdk.identify('user_a');
  await jest.advanceTimersByTimeAsync(MINUTE);
  if (first) appState('active');
  void sdk.reset();
  if (!first) appState('active');
  await jest.advanceTimersByTimeAsync(3000);
  expect(all('session_end')).toHaveLength(1);
  const [one, two, ...more] = all('session_start');
  expect(more).toEqual([]);
  expect(all('session_end')[0].anonymousId).toBe(one.anonymousId);
  expect(two.anonymousId).not.toBe(one.anonymousId);
});

describe('a slow start', () => {
  const { playInstallReferrerIntegration } = require('../src/integrations');
  const startTakes = (ms: number) => jest.spyOn(playInstallReferrerIntegration, 'initialize')
    .mockImplementation(() => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const lastDay = async (user?: string) => {
    const sdk = await launch();
    if (user) await sdk.identify(user);
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    appState('background');
    await jest.advanceTimersByTimeAsync(100);
    kill();
    jest.setSystemTime(START + 24 * 60 * MINUTE);
  };

  it('an account switch during it: the last session ends as the first user, and nothing is lost', async () => {
    await lastDay('user_a');
    const [before] = all('session_start');
    sent = [];
    startTakes(2000);
    const sdk = new DatalyrSDK();
    void sdk.initialize({ apiKey: 'dk_test' });
    await jest.advanceTimersByTimeAsync(500);
    void sdk.track('early_click');
    void sdk.identify('user_b');
    await jest.advanceTimersByTimeAsync(5000);
    const [end] = all('session_end');
    expect([end.userId, end.anonymousId, end.context.session_id]).toEqual(['user_a', before.anonymousId, before.context.session_id]);
    expect([all('early_click')[0].userId, all('early_click')[0].anonymousId]).toEqual(['user_a', before.anonymousId]);
    expect(all('session_start')).toHaveLength(1);
    expect(all('session_start')[0].userId).toBe('user_b');
  });

  it('a kill during it does not lose the end of the last session', async () => {
    await lastDay();
    startTakes(8000);
    void new DatalyrSDK().initialize({ apiKey: 'dk_test' });
    await jest.advanceTimersByTimeAsync(5000);
    kill();
    startTakes(0);
    jest.setSystemTime(START + 48 * 60 * MINUTE);
    await launch();
    expect(all('session_end').map((e) => e.context.session_id)).toEqual([all('session_start')[0].context.session_id]);
  });

  it('the session starts when the app did, and the app becoming active does not start another', async () => {
    startTakes(4000);
    void new DatalyrSDK().initialize({ apiKey: 'dk_test' });
    await jest.advanceTimersByTimeAsync(1000);
    appState('active');
    await jest.advanceTimersByTimeAsync(5000);
    expect(all('session_start')).toHaveLength(1);
    expect(Date.parse(all('session_start')[0].timestamp) - START).toBeLessThan(500);
  });
});
