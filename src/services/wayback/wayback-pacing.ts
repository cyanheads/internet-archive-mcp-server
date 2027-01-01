/**
 * @fileoverview Process-wide scheduling for the replay and CDX routes on web.archive.org.
 * @module services/wayback/wayback-pacing
 */
import { JsonRpcErrorCode, McpError, rateLimited } from '@cyanheads/mcp-ts-core/errors';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import type { CallDeadline } from '../call-deadline.js';

/** The Python wayback client uses 8 replays/s and 24 CDX queries/min. */
const CDX_GAP_MS = 2500;
const PAUSE_SECONDS = 300;
const shared = createPacer({
  name: 'wayback',
  maxConcurrent: 4,
  maxQueueDepth: 64,
  minStartGapMs: 125,
  cooldown: { baseMs: 0, maxMs: 3_600_000 },
});
const cdx = createPacer({ name: 'wayback-cdx', minStartGapMs: CDX_GAP_MS, maxQueueDepth: 64 });
let nextCdxStart = 0;
let queuedCdx = new AbortController();

function refused(error: unknown): boolean {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    if ('code' in error && (error.code === 'ECONNREFUSED' || error.code === 'ConnectionRefused'))
      return true;
    error = 'cause' in error ? error.cause : undefined;
  }
  return false;
}

function busy(message: string, retryAfter: number, cause?: unknown) {
  return rateLimited(
    message,
    {
      reason: 'wayback_busy',
      retryable: true,
      retryAfter,
      recovery: {
        hint: `Wait ${retryAfter} ${retryAfter === 1 ? 'second' : 'seconds'} before retrying. Send fewer requests at once.`,
      },
    },
    { cause },
  );
}

/** The additional CDX queue must never hold up replay traffic. */
export const waybackQueue = {
  async run<T>(
    route: 'cdx' | 'replay',
    remainingMs: () => number,
    signal: AbortSignal,
    task: () => Promise<T>,
  ): Promise<T> {
    // A call deadline treats its final millisecond as spent. Leave time to send.
    const wait = () => Math.max(0, remainingMs() - 2);
    const requeue = Symbol();
    const send = async () => {
      if (remainingMs() <= 1) {
        // The event loop may dispatch a waiter after its shed timer was due.
        throw rateLimited('The Wayback queue wait expired.', {
          reason: 'pacer_shed',
          retryAfter: 1,
        });
      }
      if (route === 'cdx') {
        // Replay congestion can bunch previously spaced CDX admissions together.
        const now = Date.now();
        if (now < nextCdxStart) return requeue;
        nextCdxStart = now + CDX_GAP_MS;
      }
      return await task();
    };
    const dispatch = () => shared.run(send, { signal, maxWaitMs: wait() });
    for (;;) {
      signal.throwIfAborted();
      const pause = shared.cooldown.remainingMs;
      if (pause > 0) throw busy('Wayback requests are paused.', Math.ceil(pause / 1000));
      const result =
        route === 'cdx'
          ? await cdx.run(dispatch, {
              signal: AbortSignal.any([signal, queuedCdx.signal]),
              maxWaitMs: wait(),
            })
          : await dispatch();
      if (result !== requeue) return result;
    }
  },
};

/** Run one HTTP exchange, including body consumption. The task computes its timeouts at dispatch. */
export async function paceWayback<T>(
  route: 'cdx' | 'replay',
  deadline: CallDeadline,
  signal: AbortSignal,
  task: () => Promise<T>,
  remainingMs = deadline.remainingMs,
): Promise<T> {
  try {
    return await waybackQueue.run(route, remainingMs, signal, async () => {
      deadline.assertTimeLeft();
      try {
        return await task();
      } catch (error) {
        if (signal.aborted) throw error;
        if (refused(error)) throw busy('Wayback refused the connection.', PAUSE_SECONDS, error);
        /** Only live 429s reach here as status 429 with ServiceUnavailable. Restore
         * their existing per-tool error once the pacer has recorded the cooldown. */
        if (
          error instanceof McpError &&
          error.code === JsonRpcErrorCode.ServiceUnavailable &&
          error.data?.status === 429
        ) {
          throw rateLimited(
            error.message,
            { retryAfter: error.data.retryAfter ?? PAUSE_SECONDS },
            { cause: error },
          );
        }
        throw error;
      }
    });
  } catch (error) {
    if (
      signal.aborted ||
      !(error instanceof McpError) ||
      error.code !== JsonRpcErrorCode.RateLimited
    )
      throw error;
    const pause = Math.ceil(shared.cooldown.remainingMs / 1000);
    // The shared pacer drains its own queue. Wake callers still waiting at CDX too.
    if (pause && error.cause !== undefined) {
      queuedCdx.abort(busy('Wayback requests are paused.', pause));
      queuedCdx = new AbortController();
    }
    if (error.data?.reason === 'pacer_shed') {
      throw busy(
        'No Wayback request slot is available in time.',
        Math.max(pause, Number(error.data.retryAfter), 1),
        error,
      );
    }
    if (error.cause instanceof McpError && error.cause.data?.status === 429) throw error.cause;
    throw error;
  }
}
