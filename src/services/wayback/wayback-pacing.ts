/**
 * @fileoverview Process-wide scheduling for the replay and CDX routes on web.archive.org.
 * @module services/wayback/wayback-pacing
 */
import { JsonRpcErrorCode, McpError, rateLimited } from '@cyanheads/mcp-ts-core/errors';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import type { CallDeadline } from '../call-deadline.js';

/** The Python wayback client uses 8 replays/s and 24 CDX queries/min. */
const MAX_CONCURRENT = 4;
const MAX_QUEUE_DEPTH = 64;
const MIN_START_GAP_MS = 125;
const CDX_GAP_MS = 2500;
const PAUSE_SECONDS = 300;
/** Optional background CDX lookups share at most half the Wayback slots, leaving headroom for required calls. */
const MAX_OPTIONAL_CONCURRENT = 2;

const shared = createPacer({
  name: 'wayback',
  maxConcurrent: MAX_CONCURRENT,
  maxQueueDepth: MAX_QUEUE_DEPTH,
  minStartGapMs: MIN_START_GAP_MS,
  cooldown: { baseMs: 0, maxMs: 3_600_000 },
});
const cdx = createPacer({
  name: 'wayback-cdx',
  minStartGapMs: CDX_GAP_MS,
  maxQueueDepth: MAX_QUEUE_DEPTH,
});
let nextCdxStart = 0;
let nextSharedStart = 0;
let activeShared = 0;
let activeOptional = 0;
let pendingOptionalCdx = 0;
let requiredWaitingShared = 0;
let requiredWaitingCdx = 0;
let queuedCdx = new AbortController();

type WaybackRoute = 'cdx' | 'replay';

interface OptionalWaiter {
  admit: () => void;
  deadline: number;
  enqueuedAt: number;
  onAbort?: (() => void) | undefined;
  reject: (error: unknown) => void;
  remainingMs: () => number;
  route: WaybackRoute;
  shedTimer?: ReturnType<typeof setTimeout> | undefined;
  signal: AbortSignal;
}

const optionalQueue: OptionalWaiter[] = [];
let optionalTimer: ReturnType<typeof setTimeout> | undefined;
let pumpingOptional = false;
let repumpOptional = false;

/** Options controlling Wayback queue scheduling. */
export interface WaybackPaceOptions {
  /**
   * Optional background history work (revisit follow-ups, repeat exclusion rounds, originals
   * recovery) yields to queued required calls and caps its own concurrency below `MAX_CONCURRENT`.
   */
  optional?: boolean;
}

function clearOptionalTimer() {
  if (optionalTimer === undefined) return;
  clearTimeout(optionalTimer);
  optionalTimer = undefined;
}

function detachOptional(entry: OptionalWaiter) {
  if (entry.shedTimer !== undefined) {
    clearTimeout(entry.shedTimer);
    entry.shedTimer = undefined;
  }
  if (entry.onAbort) {
    entry.signal.removeEventListener('abort', entry.onAbort);
    entry.onAbort = undefined;
  }
}

function removeOptional(entry: OptionalWaiter): boolean {
  const index = optionalQueue.indexOf(entry);
  if (index === -1) return false;
  optionalQueue.splice(index, 1);
  detachOptional(entry);
  return true;
}

function failOptionalForPause(pauseSeconds: number) {
  if (optionalQueue.length === 0) return;
  clearOptionalTimer();
  for (const entry of optionalQueue.splice(0, optionalQueue.length)) {
    detachOptional(entry);
    entry.reject(busy('Wayback requests are paused.', pauseSeconds));
  }
}

function earliestOptionalStart(route: WaybackRoute): number {
  return route === 'cdx' ? Math.max(nextSharedStart, nextCdxStart) : nextSharedStart;
}

function projectedOptionalStart(
  route: WaybackRoute,
  now: number,
  cdxAhead: number,
  sharedAhead: number,
): number {
  const sharedStart =
    Math.max(now, nextSharedStart) + (requiredWaitingShared + sharedAhead) * MIN_START_GAP_MS;
  if (route !== 'cdx') return sharedStart;
  const pendingCdx = requiredWaitingCdx + pendingOptionalCdx;
  const cdxBase =
    pendingCdx === 0 ? Math.max(now, nextSharedStart, nextCdxStart) : Math.max(now, nextCdxStart);
  const cdxStart = cdxBase + (pendingCdx + cdxAhead) * CDX_GAP_MS;
  return Math.max(cdxStart, sharedStart);
}

function optionalShedRetryAfter(route: WaybackRoute, now: number, enqueuedAt: number): number {
  let queuedCdxCount = 0;
  for (const entry of optionalQueue) {
    if (entry.route === 'cdx') queuedCdxCount++;
  }
  const rejoinAt = projectedOptionalStart(
    route,
    now,
    route === 'cdx' ? queuedCdxCount : 0,
    optionalQueue.length,
  );
  let retryAfter = Math.ceil(Math.max(0, rejoinAt - now) / 1000);
  if (activeOptional >= MAX_OPTIONAL_CONCURRENT || activeShared >= MAX_CONCURRENT) {
    const oldest = Math.min(enqueuedAt, optionalQueue[0]?.enqueuedAt ?? enqueuedAt);
    retryAfter = Math.max(retryAfter, Math.ceil((now - oldest) / 1000), 1);
  }
  return Math.max(1, retryAfter);
}

function hasOptionalCapacity(route: WaybackRoute): boolean {
  return (
    shared.cooldown.remainingMs <= 0 &&
    activeOptional < MAX_OPTIONAL_CONCURRENT &&
    activeShared < MAX_CONCURRENT &&
    requiredWaitingShared === 0 &&
    (route !== 'cdx' || (requiredWaitingCdx === 0 && pendingOptionalCdx === 0))
  );
}

function canAdmitOptional(route: WaybackRoute, now: number): boolean {
  return hasOptionalCapacity(route) && now >= earliestOptionalStart(route);
}

function reserveOptionalSlot(route: WaybackRoute, now: number) {
  activeOptional++;
  nextSharedStart = Math.max(nextSharedStart, now + MIN_START_GAP_MS);
  if (route === 'cdx') {
    pendingOptionalCdx++;
  }
}

function shedOptionalPastDeadline(now: number) {
  const expired: OptionalWaiter[] = [];
  const late: OptionalWaiter[] = [];
  for (const entry of optionalQueue) {
    if (entry.remainingMs() <= 1) {
      expired.push(entry);
    } else if (earliestOptionalStart(entry.route) > entry.deadline) {
      late.push(entry);
    }
  }
  if (expired.length === 0 && late.length === 0) return;
  for (const entry of expired) removeOptional(entry);
  for (const entry of late) removeOptional(entry);
  const queueDepth = optionalQueue.length;
  for (const entry of expired) {
    entry.reject(
      pacerShed(
        'The Wayback queue wait expired.',
        'wait_elapsed',
        optionalShedRetryAfter(entry.route, now, entry.enqueuedAt),
        queueDepth,
      ),
    );
  }
  for (const entry of late) {
    entry.reject(
      pacerShed(
        'No wayback request slot available within the caller’s wait budget.',
        'wait_projected',
        optionalShedRetryAfter(entry.route, now, entry.enqueuedAt),
        queueDepth,
      ),
    );
  }
}

function pumpOptional() {
  if (pumpingOptional) {
    repumpOptional = true;
    return;
  }
  pumpingOptional = true;
  try {
    do {
      repumpOptional = false;
      clearOptionalTimer();
      if (optionalQueue.length === 0) return;
      const pause = shared.cooldown.remainingMs;
      if (pause > 0) {
        failOptionalForPause(Math.ceil(pause / 1000));
        return;
      }
      shedOptionalPastDeadline(Date.now());
      let earliestFuture = Number.POSITIVE_INFINITY;
      for (let i = 0; i < optionalQueue.length; ) {
        const entry = optionalQueue[i];
        if (!entry) break;
        const now = Date.now();
        if (entry.remainingMs() <= 1) {
          optionalQueue.splice(i, 1);
          detachOptional(entry);
          entry.reject(
            pacerShed(
              'The Wayback queue wait expired.',
              'wait_elapsed',
              optionalShedRetryAfter(entry.route, now, entry.enqueuedAt),
              optionalQueue.length,
            ),
          );
          continue;
        }
        if (hasOptionalCapacity(entry.route)) {
          const target = earliestOptionalStart(entry.route);
          if (now >= target) {
            optionalQueue.splice(i, 1);
            detachOptional(entry);
            reserveOptionalSlot(entry.route, now);
            entry.admit();
            continue;
          }
          if (target < earliestFuture) earliestFuture = target;
        }
        i++;
      }
      if (!repumpOptional && optionalQueue.length > 0 && Number.isFinite(earliestFuture)) {
        const delay = Math.max(0, earliestFuture - Date.now());
        optionalTimer = setTimeout(() => {
          optionalTimer = undefined;
          pumpOptional();
        }, delay);
        optionalTimer.unref?.();
      }
    } while (repumpOptional);
  } finally {
    pumpingOptional = false;
  }
}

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

function pacerShed(
  message: string,
  shedKind: 'queue_full' | 'wait_elapsed' | 'wait_projected',
  retryAfter: number,
  queueDepth?: number,
) {
  return rateLimited(message, {
    reason: 'pacer_shed',
    shedKind,
    retryAfter,
    ...(queueDepth !== undefined && { queueDepth }),
  });
}

/** The additional CDX queue must never hold up replay traffic, and optional calls yield to required calls. */
export const waybackQueue = {
  async run<T>(
    route: WaybackRoute,
    remainingMs: () => number,
    signal: AbortSignal,
    task: () => Promise<T>,
    options?: WaybackPaceOptions,
  ): Promise<T> {
    const optional = options?.optional === true;
    // A call deadline treats its final millisecond as spent. Leave time to send.
    const wait = () => Math.max(0, remainingMs() - 2);
    const requeue = Symbol();

    const runThroughPacers = async (): Promise<T> => {
      let holdingRequiredCdx = false;
      let holdingPendingOptionalCdx = route === 'cdx' && optional;
      if (route === 'cdx' && !optional) {
        requiredWaitingCdx++;
        holdingRequiredCdx = true;
      }
      try {
        for (;;) {
          signal.throwIfAborted();
          const pause = shared.cooldown.remainingMs;
          if (pause > 0) throw busy('Wayback requests are paused.', Math.ceil(pause / 1000));

          const dispatch = async (): Promise<T | typeof requeue> => {
            let holdingRequiredShared = false;
            let holdingActiveShared = false;
            if (!optional) {
              requiredWaitingShared++;
              holdingRequiredShared = true;
            }
            const send = async (): Promise<T | typeof requeue> => {
              if (holdingRequiredShared) {
                holdingRequiredShared = false;
                requiredWaitingShared--;
              }
              const now = Date.now();
              if (remainingMs() <= 1) {
                // The event loop may dispatch a waiter after its shed timer was due.
                throw pacerShed('The Wayback queue wait expired.', 'wait_elapsed', 1);
              }
              if (route === 'cdx') {
                // Replay congestion can bunch previously spaced CDX admissions together.
                if (now < nextCdxStart) return requeue;
                nextCdxStart = now + CDX_GAP_MS;
              }
              nextSharedStart = Math.max(nextSharedStart, now + MIN_START_GAP_MS);
              if (holdingRequiredCdx) {
                holdingRequiredCdx = false;
                requiredWaitingCdx--;
              }
              if (holdingPendingOptionalCdx) {
                holdingPendingOptionalCdx = false;
                pendingOptionalCdx--;
              }
              activeShared++;
              holdingActiveShared = true;
              pumpOptional();
              return await task();
            };
            try {
              return await shared.run(send, { signal, maxWaitMs: wait() });
            } finally {
              if (holdingRequiredShared) {
                holdingRequiredShared = false;
                requiredWaitingShared--;
              }
              if (holdingActiveShared) {
                holdingActiveShared = false;
                activeShared--;
              }
              pumpOptional();
            }
          };

          const result =
            route === 'cdx'
              ? await cdx.run(dispatch, {
                  signal: AbortSignal.any([signal, queuedCdx.signal]),
                  maxWaitMs: wait(),
                })
              : await dispatch();
          if (result !== requeue) return result;
        }
      } finally {
        if (holdingRequiredCdx) {
          holdingRequiredCdx = false;
          requiredWaitingCdx--;
        }
        if (holdingPendingOptionalCdx) {
          holdingPendingOptionalCdx = false;
          pendingOptionalCdx--;
        }
        if (optional) {
          activeOptional--;
        }
        pumpOptional();
      }
    };

    signal.throwIfAborted();
    const pause = shared.cooldown.remainingMs;
    if (pause > 0) throw busy('Wayback requests are paused.', Math.ceil(pause / 1000));
    if (remainingMs() <= 1) {
      throw pacerShed('The Wayback queue wait expired.', 'wait_elapsed', 1);
    }
    if (!optional) return await runThroughPacers();

    pumpOptional();
    const now = Date.now();
    const sameRouteQueued = optionalQueue.some((entry) => entry.route === route);
    if (!sameRouteQueued && canAdmitOptional(route, now)) {
      reserveOptionalSlot(route, now);
      return await runThroughPacers();
    }
    if (optionalQueue.length >= MAX_QUEUE_DEPTH) {
      const retryAfter = optionalShedRetryAfter(route, now, now);
      throw pacerShed(
        'No wayback request slot is open and the wait queue is full.',
        'queue_full',
        retryAfter,
        optionalQueue.length,
      );
    }
    const maxWaitMs = wait();
    let queuedOptionalCdx = 0;
    for (const entry of optionalQueue) {
      if (entry.route === 'cdx') queuedOptionalCdx++;
    }
    const projected = projectedOptionalStart(
      route,
      now,
      route === 'cdx' ? queuedOptionalCdx : 0,
      optionalQueue.length,
    );
    if (projected - now > maxWaitMs) {
      const retryAfter = optionalShedRetryAfter(route, now, now);
      throw pacerShed(
        'No wayback request slot available within the caller’s wait budget.',
        'wait_projected',
        retryAfter,
        optionalQueue.length,
      );
    }

    return await new Promise<T>((resolve, reject) => {
      const entry: OptionalWaiter = {
        deadline: now + maxWaitMs,
        enqueuedAt: now,
        remainingMs,
        route,
        signal,
        reject,
        admit: () => {
          runThroughPacers().then(resolve, reject);
        },
      };
      entry.shedTimer = setTimeout(() => {
        entry.shedTimer = undefined;
        pumpOptional();
        if (!removeOptional(entry)) return;
        const retryAfter = optionalShedRetryAfter(route, Date.now(), entry.enqueuedAt);
        reject(
          pacerShed(
            'The Wayback queue wait expired.',
            'wait_elapsed',
            retryAfter,
            optionalQueue.length,
          ),
        );
        pumpOptional();
      }, maxWaitMs);
      entry.shedTimer.unref?.();
      entry.onAbort = () => {
        if (!removeOptional(entry)) return;
        reject(signal.reason);
        pumpOptional();
      };
      signal.addEventListener('abort', entry.onAbort, { once: true });
      optionalQueue.push(entry);
      pumpOptional();
    });
  },
};

/** Run one HTTP exchange, including body consumption. The task computes its timeouts at dispatch. */
export async function paceWayback<T>(
  route: WaybackRoute,
  deadline: CallDeadline,
  signal: AbortSignal,
  task: () => Promise<T>,
  remainingMs = deadline.remainingMs,
  options?: WaybackPaceOptions,
): Promise<T> {
  try {
    return await waybackQueue.run(
      route,
      remainingMs,
      signal,
      async () => {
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
      },
      options,
    );
  } catch (error) {
    if (
      signal.aborted ||
      !(error instanceof McpError) ||
      error.code !== JsonRpcErrorCode.RateLimited
    )
      throw error;
    const pause = Math.ceil(shared.cooldown.remainingMs / 1000);
    // The shared pacer drains its own queue. Wake callers still waiting at CDX or in the optional gate too.
    if (pause && error.cause !== undefined) {
      queuedCdx.abort(busy('Wayback requests are paused.', pause));
      queuedCdx = new AbortController();
      failOptionalForPause(pause);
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
