import { errorLog } from './utils';

/**
 * `data` as it is when it can be written as JSON; otherwise a copy without the properties
 * that cannot (circular objects such as an error or a press event, BigInt, a getter that
 * throws), so one bad property never costs the event it came with.
 */
export function serialisable<T extends Record<string, any>>(data: T, what: string): T {
  try {
    JSON.stringify(data);
    return data;
  } catch {
    const kept: Record<string, any> = {};
    const leftOut: string[] = [];
    for (const key of Object.keys(data)) {
      try {
        const value = data[key];
        JSON.stringify(value);
        kept[key] = value;
      } catch {
        leftOut.push(key);
      }
    }
    errorLog(`${what}: left out ${leftOut.join(', ')} (circular, BigInt or unreadable values cannot be sent)`);
    return kept as T;
  }
}
