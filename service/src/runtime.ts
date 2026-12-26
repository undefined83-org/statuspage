import { setTimeout as delay } from 'node:timers/promises';
import { explain } from './explain-err.ts';
import { log } from './log.ts';
async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  const start = performance.now();
  // Node wraps larger timeout values to 1 ms. Rust accepts u64-second mail
  // polling intervals, so wait in bounded chunks rather than polling early.
  do {
    await delay(
      Math.min(2147483647, Math.max(0, ms - (performance.now() - start))),
      undefined,
      { signal },
    );
  } while (performance.now() - start < ms);
}
export async function loop(
  action: () => Promise<void>,
  periodMs: number,
  signal: AbortSignal,
): Promise<void> {
  // Immediate first tick and skip missed ticks; never overlap a loop's batches.
  let next = performance.now();
  while (!signal.aborted) {
    try {
      await sleep(next - performance.now(), signal);
    } catch {
      return;
    }
    const now = performance.now();
    next += periodMs;
    if (next <= now)
      next += (Math.floor((now - next) / periodMs) + 1) * periodMs;
    try {
      await action();
    } catch (err) {
      log.error({ err: explain('background_pass', err) }, 'background_pass_failed');
    }
  }
}
export async function dispatchLoop(
  action: () => Promise<{ claimed: number }>,
  pollMs: number,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    let idle = true;
    try {
      idle = (await action()).claimed === 0;
    } catch (err) {
      log.error({ err: explain('outbox_pass', err) }, 'outbox_pass_failed');
    }
    if (idle)
      try {
        await sleep(pollMs, signal);
      } catch {
        return;
      }
  }
}
