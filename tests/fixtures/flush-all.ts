/**
 * flush(), then wait for the send it (or an earlier track()) started: flush() itself returns
 * at once when a send is already running.
 */
export async function flushAll(sdk: any): Promise<void> {
  await sdk.flush();
  while (sdk.eventQueue.getStats().isProcessing) await new Promise((resolve) => setImmediate(resolve));
}
