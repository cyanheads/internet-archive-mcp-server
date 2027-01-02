/**
 * @fileoverview Unit tests for FullTextCooldown timer lifecycle, unref(), early wakeups, and input guards.
 * @module tests/services/full-text-cooldown.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FTS_MAX_COOLDOWN_SECONDS, FullTextCooldown } from '@/services/archive-search/full-text.js';
import type { CallDeadline } from '@/services/call-deadline.js';

function fakeDeadline(remainingMs: () => number, budgetSeconds = 55): CallDeadline {
  return {
    budgetSeconds,
    requestTimeoutMs: 30_000,
    remainingMs,
    nextTimeoutMs: () => Math.min(30_000, remainingMs()),
    assertTimeLeft: () => {},
    isExpiry: () => false,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('FullTextCooldown', () => {
  it('calls unref() on wait timers and removes abort listeners on normal wake, extension, and abort', async () => {
    const cooldown = new FullTextCooldown();
    const unref = vi.fn();
    let scheduledCallback: (() => void) | undefined;
    const realClearTimeout = globalThis.clearTimeout;
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation((id) => {
      realClearTimeout(id);
    });
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void) => {
      scheduledCallback = cb;
      return { unref } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);

    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    cooldown.record(5);
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    const deadline = fakeDeadline(() => 55_000);

    // 1. Early timer wakeup re-checks clock and re-arms until cooldown actually elapses.
    const wait1 = cooldown.wait(deadline, controller.signal);
    expect(unref).toHaveBeenCalledTimes(1);
    now = 5_999; // 1 ms early
    scheduledCallback?.();
    await Promise.resolve();
    expect(unref).toHaveBeenCalledTimes(2);
    expect(removeSpy).toHaveBeenCalledTimes(1);

    now = 6_000;
    scheduledCallback?.();
    await wait1;
    expect(removeSpy).toHaveBeenCalledTimes(2);

    // 2. Abort during wait cleans up timer and listener and throws RequestCancelled.
    cooldown.record(10);
    const wait2 = cooldown.wait(deadline, controller.signal);
    expect(unref).toHaveBeenCalledTimes(3);
    controller.abort(new DOMException('Caller cancelled', 'AbortError'));
    await expect(wait2).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      message: 'Full-Text Search was aborted.',
    });
    expect(clearSpy).toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalledTimes(3);
  });

  it.each([undefined, null, '', '5', 0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'ignores non-positive or non-finite input %j',
    async (bad) => {
      vi.useFakeTimers({ now: 10_000 });
      const cooldown = new FullTextCooldown();
      cooldown.record(bad);
      const controller = new AbortController();
      await cooldown.wait(
        fakeDeadline(() => 55_000),
        controller.signal,
      );
      expect(Date.now()).toBe(10_000);
    },
  );

  it('caps recorded waits at FTS_MAX_COOLDOWN_SECONDS (1 hour) and computes exact ceil retryAfter', async () => {
    vi.useFakeTimers({ now: 0 });
    const cooldown = new FullTextCooldown();
    cooldown.record(FTS_MAX_COOLDOWN_SECONDS + 5_000);

    const controller = new AbortController();
    await expect(
      cooldown.wait(
        fakeDeadline(() => 55_000),
        controller.signal,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'search_unavailable',
        retryable: true,
        retryAfter: FTS_MAX_COOLDOWN_SECONDS,
        recovery: { hint: expect.stringContaining(`Wait ${FTS_MAX_COOLDOWN_SECONDS} seconds`) },
      },
    });

    // Sub-second remainder rounds up to 1 second with singular wording.
    vi.advanceTimersByTime(FTS_MAX_COOLDOWN_SECONDS * 1000 - 250);
    await expect(
      cooldown.wait(
        fakeDeadline(() => 251),
        controller.signal,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'search_unavailable',
        retryable: true,
        retryAfter: 1,
        recovery: { hint: expect.stringContaining('Wait 1 second before retrying') },
      },
    });
  });

  it('honors minUntil alone, overlaps it with shorter/longer cooldowns, and sheds immediately on extension', async () => {
    vi.useFakeTimers({ now: 10_000 });
    const cooldown = new FullTextCooldown();
    const controller = new AbortController();

    // 1. minUntil alone (no active cooldown) sleeps exactly until minUntil.
    const solo = cooldown.wait(
      fakeDeadline(() => 55_000),
      controller.signal,
      12_500,
    );
    await vi.advanceTimersByTimeAsync(2_499);
    let soloDone = false;
    solo.then(() => {
      soloDone = true;
    });
    await Promise.resolve();
    expect(soloDone).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await solo;
    expect(Date.now()).toBe(12_500);

    // 2. Active cooldown shorter than minUntil overlaps instead of summing.
    cooldown.record(1); // until 13_500
    const overlap = cooldown.wait(
      fakeDeadline(() => 55_000),
      controller.signal,
      15_000,
    );
    await vi.advanceTimersByTimeAsync(2_500);
    await overlap;
    expect(Date.now()).toBe(15_000);

    // 3. Extension recorded mid-minUntil wait wakes and sheds immediately when exceeding deadline.
    const endsAt = Date.now() + 5_000;
    let settledAt = -1;
    const doomed = cooldown
      .wait(
        fakeDeadline(() => Math.max(0, endsAt - Date.now())),
        controller.signal,
        Date.now() + 2_000,
      )
      .catch((err: unknown) => {
        settledAt = Date.now();
        return err;
      });
    await vi.advanceTimersByTimeAsync(500);
    cooldown.record(10); // 10 s > 4.5 s left
    const err = await doomed;
    expect(settledAt).toBe(15_500);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'search_unavailable', retryable: true, retryAfter: 10 },
    });
  });
});
