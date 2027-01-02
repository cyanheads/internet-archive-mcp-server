/**
 * @fileoverview Wayback Machine service wrapping the Availability and CDX APIs.
 * @module services/wayback/wayback-service
 */

import { isDeepStrictEqual } from 'node:util';
import { type Context, z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  requestCancelled,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createHistogram,
  fetchWithTimeout,
  httpErrorFromResponse,
  isRecord,
  logger,
  withExtra,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { getUserAgent } from '@/config/server-config.js';
import type { CallDeadline } from '../call-deadline.js';
import {
  bodyReadError,
  isHtmlPage,
  isRetriedFailure,
  rateLimitError,
  statusOf,
  transportError,
  transportFailure,
  unansweredRequestError,
  waitPhrase,
} from '../upstream-errors.js';
import { CdxRecord, readCdxPage } from './cdx-page.js';
import { cdxPathFilter, isCdxPathSibling } from './cdx-path-filter.js';
import {
  applyRevisitResolution,
  buildConflictMatchParams,
  buildDigestFollowUpParams,
  buildPositiveMatchParams,
  cdxMimetypeFilter,
  cdxStatusFilter,
  collectUnknownDigests,
  type DigestInfo,
  digestFilter,
  FOLLOWUP_CDX_LIMIT,
  fillTimeGroups,
  indexNonRevisitDigests,
  isAmbiguousForConfig,
  isIncompleteForConfig,
  isMismatchForConfig,
  isRevisitRecord,
  joinNotices,
  MAX_FOLLOWUP_DIGESTS,
  MAX_RESCUE_QUERIES,
  MAX_SETTLE_RETRIES,
  originalOnlyFilterNotice,
  pickCdxClosest,
  REVISIT_FETCH_CUSHION,
  REVISIT_MIMETYPE,
  type RevisitFilterConfig,
  revisitFilterConfig,
  unresolvedRevisitsNotice,
} from './cdx-revisits.js';
import { extractPdfSnapshot, pdfDownloadExpired, readPdfBytes } from './pdf-snapshot.js';
import { type ReplayOptions, readReplay } from './read-replay.js';
import type { ReplayResult } from './replay-page.js';
import type {
  ArchivedRedirect,
  CdxHistoryResult,
  ClosestSnapshot,
  RedirectDeadEnd,
  SnapshotContent,
} from './types.js';
import { captureOf, WAYBACK_HOSTS } from './wayback-capture-url.js';
import { paceWayback } from './wayback-pacing.js';

/** Parameters for fetching CDX capture history. */
export interface FetchHistoryParams {
  collapse?: string | undefined;
  from?: string | undefined;
  limit?: number | undefined;
  /** A lowercased media type, `type/subtype` or `unk`, sent as a CDX `mimetype` filter. */
  mimetypeFilter?: string | undefined;
  order?: 'oldest' | 'newest' | undefined;
  resumeKey?: string | undefined;
  statusFilter?: string | undefined;
  to?: string | undefined;
  url: string;
}

/**
 * A Wayback upstream, the declared reason its failures surface as, and what a caller can
 * check when it refuses a request with a 4xx no retry fixes. The replay fetch has neither:
 * `ia_get_snapshot` and `findClosest` map its failures onto their own reasons.
 */
interface UpstreamApi {
  name: string;
  reason?: 'availability_unavailable' | 'cdx_unavailable';
  refusalCheck?: string;
}

const AVAILABILITY_API: UpstreamApi = {
  name: 'Availability API',
  reason: 'availability_unavailable',
  refusalCheck: 'check url and timestamp',
};
const CDX_API: UpstreamApi = {
  name: 'CDX API',
  reason: 'cdx_unavailable',
  refusalCheck: 'check url, from, to, and resume_key',
};
const REPLAY: UpstreamApi = { name: 'Wayback Machine' };

/**
 * Statuses with which the Wayback Machine declines to serve a URL at all — 403 is its
 * answer for a site excluded from the archive — so no timestamp can help. The replay and
 * both lookup APIs answer them alike.
 */
export const NOT_SERVED = new Set([403, 410, 451]);

/** The recovery for a URL the Wayback Machine does not serve: no retry or timestamp helps. */
export const NOT_SERVED_HINT =
  'No capture of this URL can be read from the Wayback Machine at any timestamp, so another timestamp or a retry will not help; look for the content under a different URL.';

/** The message for a URL the Wayback Machine answered with a `NOT_SERVED` status. */
export function notServedMessage(url: string, status: number): string {
  return `The Wayback Machine does not serve captures of ${url} (HTTP ${status}${status === 403 ? ', its answer for a site excluded from the archive' : ''}).`;
}

/**
 * The header only an archived representation carries (RFC 7089 §2.1.1). A replay non-2xx
 * with it is a capture of the site's own error page; without it, Wayback itself failed.
 */
const MEMENTO_DATETIME = 'memento-datetime';

/**
 * The statuses a replay redirects with: Wayback's own redirect to the nearest capture, or the
 * replay of a capture that is itself an archived redirect, carrying the status the site sent.
 */
const REDIRECT_STATUSES = new Set([300, 301, 302, 303, 307, 308]);

/** 4xx statuses treated as transient rather than refusals (429 still waits rather than retrying). */
const TRANSIENT_4XX = new Set([408, 425, 429]);

/** Expected non-2xx statuses on a replay request, logged at debug rather than error. */
const REPLAY_EXPECTED_STATUSES = [...NOT_SERVED, 404, ...REDIRECT_STATUSES];
const REPLAY_EXPECTED_STATUS_SET = new Set(REPLAY_EXPECTED_STATUSES);

/** Notice returned when closest mode falls back from the replay to the 2xx-preferring lookup. */
const CLOSEST_LOOKUP_FALLBACK_NOTICE =
  'The Wayback replay did not return a capture, so this lookup fell back to the Availability API (and CDX), which prefers 2xx captures; a nearer non-2xx capture may exist.';

/** Statuses defined as carrying a null body (Fetch Standard); `new Response(stream, { status })` throws on Node for these. */
const NULL_BODY_STATUS = new Set([204, 205, 304]);

/** An absolute `http:`/`https:` URL inside runtime error text, up to the first quote, bracket, or space. */
const EMBEDDED_URL = /https?:\/\/[^\s"'`<>]+/gi;

/**
 * The most redirects one replay request follows; the next ends it without a capture. Observed
 * archived-redirect chains run to 3, and an archived redirect usually costs two (its own, then
 * Wayback's to the target's nearest capture), so 10 admits five stacked archived redirects.
 */
export const MAX_REPLAY_REDIRECTS = 10;

/** The URL schemes a replay redirect is followed to. */
const HTTP_PROTOCOLS = new Set(['http:', 'https:']);

const AVAILABILITY_BASE = 'https://archive.org/wayback/available';
const CDX_BASE = 'https://web.archive.org/cdx/search/cdx';
const WAYBACK_ORIGIN = 'https://web.archive.org';
const WAYBACK_FETCH_BASE = `${WAYBACK_ORIGIN}/web`;
const CDX_FIELDS = 'timestamp,statuscode,mimetype,original,digest,length';
const replayDuration = createHistogram(
  'http.client.request.duration',
  'Duration of outbound HTTP requests',
  's',
);

/** Cursor keys use the tenant-scoped store; expiry is in seconds. */
const HISTORY_CURSOR_PREFIX = 'ia-history-v1/';
const HISTORY_CURSOR_TTL = 3_600;
/** Each repeat may expose another non-matching revisit in the same time group. */
const MAX_COLLAPSE_RETRIES = 2;
const INCOMPLETE_COLLAPSE =
  'The time grouping may hide matching captures behind omitted revisits. Narrow the date range or try collapse "timestamp:14".';
const INCOMPLETE_SECOND_COLLAPSE =
  'The time grouping may hide matching captures behind omitted revisits. Narrow the date range.';
/** The continuation notice for an exact URL paged by a CDX key the server did not issue. */
const LEGACY_HISTORY_NOTICE =
  'CDX raw continuation can omit captures at page boundaries. Restarting without resume_key pages an exact URL through server resume keys, which omit none on a stable index.';
/**
 * The continuation notice for a wildcard url, which pages by CDX's own key whether or not a
 * server cursor holds it.
 */
const WILDCARD_HISTORY_NOTICE =
  'CDX raw continuation pages a wildcard url and can omit the row at each page boundary or return it as a later capture of the same URL; a limit that holds the whole listing (up to 10,000 rows) avoids both.';

/**
 * The typed storage failures a cursor write degrades on, returning CDX's own key instead. Cursor
 * values are generated and JSON-safe, so any other failure is a fault and propagates.
 */
const STORAGE_OUTAGES: readonly JsonRpcErrorCode[] = [
  JsonRpcErrorCode.InternalError,
  JsonRpcErrorCode.ConfigurationError,
  JsonRpcErrorCode.ServiceUnavailable,
  JsonRpcErrorCode.Timeout,
];

/**
 * Where a resumed `digest` page starts within the second it resumes at: the digest of the
 * lookahead row it resumes on, and how many rows of the listing at that second earlier pages
 * returned (`resumedDigestRows`).
 */
const DigestResume = z.object({
  digest: z.string().optional(),
  returned: z.number().int().min(0),
});
type DigestResume = z.infer<typeof DigestResume>;

/** The query a server history cursor continues. A missing order means oldest, including legacy keys. */
const HistoryQuery = z.object({
  order: z.enum(['oldest', 'newest']).optional(),
  url: z.string(),
  collapse: z.string(),
  from: z.string().optional(),
  to: z.string().optional(),
  statusFilter: z.string().optional(),
  mimetypeFilter: z.string().optional(),
});
type HistoryQuery = z.infer<typeof HistoryQuery>;

/**
 * A server history cursor: the query it continues and where it resumes. An exact URL resumes at
 * the unreturned lookahead row's timestamp, inclusively, and only its `digest` cursor carries
 * `digestResume`. Wildcard pages carry the lookahead itself and, if present, the CDX key
 * following it. Key-only cursors also cover older versions and short CDX pages.
 */
const HistoryCursor = z.union([
  HistoryQuery.extend({
    nextTimestamp: z.string().regex(/^\d{14}$/),
    digestResume: DigestResume.optional(),
  }),
  HistoryQuery.extend({ carried: CdxRecord, cdxResumeKey: z.string().min(1).optional() }),
  HistoryQuery.extend({ cdxResumeKey: z.string().min(1) }),
]);
type HistoryCursor = z.infer<typeof HistoryCursor>;

/** Each field a server cursor binds, and the `ia_find_snapshots` input that sets it. */
const BOUND_FIELDS = [
  ['url', 'url'],
  ['collapse', 'collapse'],
  ['from', 'from'],
  ['to', 'to'],
  ['statusFilter', 'status_filter'],
  ['mimetypeFilter', 'mimetype_filter'],
  ['order', 'order'],
] as const satisfies readonly (readonly [keyof HistoryQuery, string])[];

/** The query a cursor stores, preserving the original bounds apart from the seek. */
function historyQuery(query: FetchHistoryParams): HistoryQuery {
  return {
    url: query.url,
    ...(query.order && { order: query.order }),
    collapse: query.collapse ?? 'timestamp:8',
    ...(query.from && { from: query.from }),
    ...(query.to && { to: query.to }),
    ...(query.statusFilter && { statusFilter: query.statusFilter }),
    ...(query.mimetypeFilter && { mimetypeFilter: query.mimetypeFilter }),
  };
}

/**
 * The cursor `token` names, once it is a server key this caller can read and no field the call
 * sets differs from the one it binds. Throws `invalid_resume_key` for a malformed, expired, or
 * unreadable key, and `resume_key_conflict` naming the first differing input.
 */
async function readHistoryCursor(
  token: string,
  params: FetchHistoryParams,
  ctx: Context,
): Promise<HistoryCursor> {
  const id = token.slice(HISTORY_CURSOR_PREFIX.length);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ||
    !ctx.state
  ) {
    throw validationError('resume_key is not a usable history cursor.', {
      reason: 'invalid_resume_key',
      ...ctx.recoveryFor('invalid_resume_key'),
    });
  }
  const stored = await ctx.state.get(token, HistoryCursor);
  if (!stored)
    throw validationError('resume_key has expired or is unavailable for this caller.', {
      reason: 'invalid_resume_key',
      ...ctx.recoveryFor('invalid_resume_key'),
    });
  for (const [field, input] of BOUND_FIELDS) {
    const bound = field === 'order' ? (stored.order ?? 'oldest') : stored[field];
    if (params[field] !== undefined && params[field] !== bound) {
      throw validationError(`resume_key conflicts with ${input}.`, {
        reason: 'resume_key_conflict',
        ...ctx.recoveryFor('resume_key_conflict'),
      });
    }
  }
  return stored;
}

/**
 * Stores `cursor` under a new server resume key and returns the key, or `undefined` when the
 * store is down (`STORAGE_OUTAGES`). A caller cancellation and any other failure propagate.
 */
async function storeHistoryCursor(
  cursor: HistoryCursor,
  ctx: Context,
): Promise<string | undefined> {
  const key = `${HISTORY_CURSOR_PREFIX}${crypto.randomUUID()}`;
  try {
    await ctx.state.set(key, cursor, { ttl: HISTORY_CURSOR_TTL });
    return key;
  } catch (error) {
    if (!(error instanceof McpError) || !STORAGE_OUTAGES.includes(error.code)) throw error;
    ctx.signal.throwIfAborted();
    return;
  }
}

/** An optional CDX read may fail without invalidating the last verified page. */
function checkHistoryFallback(error: unknown, signal: AbortSignal): asserts error is McpError {
  if (
    !(error instanceof McpError) ||
    error.code === JsonRpcErrorCode.RequestCancelled ||
    (error.data?.reason !== 'cdx_unavailable' &&
      error.data?.reason !== 'no_snapshot_available' &&
      error.data?.reason !== 'wayback_busy')
  )
    throw error;
  signal.throwIfAborted();
}

/** An optional lookup can leave useful rows on a page even while Wayback is paused. */
function historyWait(error: McpError): string | undefined {
  if (error.data?.reason !== 'wayback_busy' && error.data?.status !== 429) return;
  return `${error.message} Please ${waitPhrase(error.data.retryAfter)} before retrying.`;
}

/**
 * The notice for a page returned with CDX's own key because its cursor could not be stored. That
 * key holds no query, so the notice names the fields to send beside it, quoting the values as
 * sent to CDX — never the URL, since a notice renders as live Markdown — then what CDX's
 * continuation can omit.
 */
function storageFallbackNotice(query: HistoryQuery, omission: string): string {
  return `History cursor storage is unavailable, so resume_key is CDX's own key, which holds no query: pass it with the same url and ${historyFields(query)}. ${omission}`;
}

/** Bound fields needed to repeat the query when a server cursor cannot be issued. */
function historyFields(query: HistoryQuery): string {
  return BOUND_FIELDS.flatMap(([field, input]) =>
    field === 'url' || query[field] === undefined ? [] : [`${input} "${query[field]}"`],
  ).join(', ');
}

/**
 * How CDX reads a `url`: a leading `*.` asks for a domain and its subdomains, a trailing `*` for
 * every URL under a prefix, and anything else is one exact URL — a `*` elsewhere in it included,
 * which CDX matches literally. The closest-capture lookup reads a url the same way and answers a
 * wildcard with a capture of any URL it matches, so `ia_find_snapshots` closest mode and
 * `ia_get_snapshot` without a 14-digit timestamp refuse a url that is not `exact` as
 * `wildcard_url` before any request; history mode and the replay keep their own readings.
 */
export function cdxMatchType(url: string): 'domain' | 'exact' | 'prefix' {
  if (url.startsWith('*.')) return 'domain';
  return url.endsWith('*') ? 'prefix' : 'exact';
}

/** How the closest-capture lookup reads each wildcard form of `cdxMatchType`, as the rest of a sentence naming the url. */
export const WILDCARD_READING = {
  prefix:
    'ends in "*", which the closest-capture lookup reads as a wildcard for every URL under that prefix',
  domain:
    'starts with "*.", which the closest-capture lookup reads as a wildcard for that domain and its subdomains',
} as const;

/**
 * The rows of a resumed `digest` page from its lookahead row on. CDX restarts the collapse at the
 * page's seek bound, the lookahead's second, so it first re-lists the rows of the listing at that second
 * which earlier pages returned, preceded by a capture the unpaged listing collapsed whenever one
 * shares that second: the lookahead's digest, which differs from the row before it in the listing,
 * tells whether that capture is there. Dropping by count rather than by the first row carrying the
 * digest keeps a second whose digests run A, B, A from resuming on its first A again.
 */
function resumedDigestRows(
  records: CdxRecord[],
  { timestamp, digest, returned }: DigestResume & { timestamp: string },
): CdxRecord[] {
  const atResume = (i: number) => records[i]?.timestamp === timestamp;
  let drop = 0;
  while (drop < returned && atResume(drop)) drop++;
  if (
    atResume(drop + 1) &&
    records[drop]?.digest !== digest &&
    records[drop + 1]?.digest === digest
  )
    drop++;
  return records.slice(drop);
}

/** CDX rows read around the requested timestamp when the Availability API cannot answer. */
const CDX_CLOSEST_WINDOW = 10;

/**
 * The most the CDX closest-capture fallback's single attempt gets, when the request timeout
 * and what remains of the call deadline both allow more. Measured `sort=closest` latencies
 * ran 2.5–23 s for about half the URLs tried and 31 s to over 60 s for the rest, so 25 s
 * keeps every answer the default 30 s request timeout could have allowed while leaving
 * headroom under it.
 */
const CDX_FALLBACK_CEILING_MS = 25_000;

/** A closest-capture lookup: what it resolves, and the call deadline its requests run under. */
interface ClosestLookup {
  deadline: CallDeadline;
  timestamp: string | undefined;
  url: string;
}

/** What one request is sent under: the abort signal it honors and its timeout. */
interface RequestLimits {
  signal: AbortSignal;
  timeoutMs: number;
}

/** A replay whose redirects ended on a served response (2xx, or 400–599 when `asArchived`): the response, the URL that served it, and the archived redirects passed. */
interface ServedReplay {
  redirects: ArchivedRedirect[];
  replayUrl: string;
  response: Response;
}

/**
 * An as-archived replay that ended on an archived redirect, the capture itself: the URL that
 * served it, its status, its 14-digit capture timestamp when `Memento-Datetime` named one, and
 * where its `Location` points (`locationTarget`).
 */
interface ArchivedRedirectReplay {
  captureTimestamp?: string | undefined;
  replayUrl: string;
  status: number;
  target: string | undefined;
}

/** A replay 3xx: its status, its `Location`, and its capture timestamp when it is an archived redirect. */
interface ReplayRedirect {
  captureTimestamp: string | undefined;
  location: string | undefined;
  status: number;
}

/**
 * Where a caller can go when the closest-capture lookup cannot answer: captures listed in
 * history mode, then read by an exact timestamp, which needs no lookup. History rows run
 * oldest first and a URL's latest capture can predate this year, so the latest-capture
 * route names no fixed year and says to step back when a year lists nothing.
 */
function nearbyCaptures(timestamp: string | undefined): string {
  const list =
    timestamp === undefined
      ? 'list captures with ia_find_snapshots in history mode and status_filter "200", from a recent year (rows run oldest first; pass an earlier year when none are listed)'
      : 'list nearby captures with ia_find_snapshots in history mode, passing from and to around the timestamp';
  return `${list}, then read one with ia_get_snapshot and its exact 14-digit timestamp, which needs no lookup`;
}

/** How messages name a lookup's target: near its timestamp, or nothing more for the latest capture. */
function near(timestamp: string | undefined): string {
  return timestamp === undefined ? '' : ` near ${timestamp}`;
}

export class WaybackService {
  private readonly headers: Record<string, string>;

  constructor(config: AppConfig, _storage: StorageService) {
    this.headers = { 'User-Agent': getUserAgent(config.mcpServerVersion) };
  }

  /**
   * Find the capture nearest `timestamp`, a 1–14 digit Wayback timestamp, or the latest
   * capture when it is undefined, regardless of HTTP status. Probes the Wayback replay first
   * with `HEAD` to `web/<digits>/<url>` (or `web/2/<url>` when omitted) — one attempt, no
   * retries, so a failing replay does not burn the call deadline ahead of the fallback —
   * following Wayback's own redirects without `Memento-Datetime` (up to `MAX_REPLAY_REDIRECTS`,
   * `WAYBACK_HOSTS` only) to the first answer carrying `Memento-Datetime`. If the replay
   * answers 405 or 501 without `Memento-Datetime` on `HEAD`, retries that hop (and later ones)
   * with `GET`, cancelling any body unread.
   *
   * A replay 404, 403/410/451 (keeping `NOT_SERVED_HINT`), other 4xx without `Memento-Datetime`,
   * or a redirect dead end without `Memento-Datetime` fails as `no_snapshot_available` without
   * falling back. When the replay answers 408, 425, 429, or 5xx without `Memento-Datetime`, a
   * 2xx without `Memento-Datetime`, times out, has a transient network failure, or raises
   * `wayback_busy` from an active pause, refused connection, or immediate `queue_full` /
   * `wait_projected` shed while more than 2 ms remain in the call deadline, falls back to the
   * Availability API and then CDX (`findAvailable`) within the remaining call deadline,
   * attaching `CLOSEST_LOOKUP_FALLBACK_NOTICE` on success. Caller cancellation, call-deadline
   * expiry, and `wait_elapsed` queue sheds (leaving ≤ 2 ms) propagate untouched without fallback.
   */
  async findClosest(
    url: string,
    timestamp: string | undefined,
    ctx: Context,
    deadline: CallDeadline,
  ): Promise<ClosestSnapshot> {
    const lookup: ClosestLookup = { url, timestamp, deadline };
    const replayDeadlineError = (cause: unknown): McpError =>
      serviceUnavailable(
        `The closest-capture lookup for ${url}${near(timestamp)} did not finish within the ${deadline.budgetSeconds} s call deadline: the Wayback replay did not return a capture in time, leaving no time for the Availability API fallback.`,
        {
          reason: AVAILABILITY_API.reason,
          recovery: { hint: `Retry later, or ${nearbyCaptures(timestamp)}.` },
        },
        { cause },
      );
    try {
      const probed = await this.probeReplay(lookup, ctx);
      if (probed) return probed;
    } catch (err) {
      if (deadline.isExpiry(err)) throw replayDeadlineError(err);
      if (!shouldFallbackFromReplay(err, ctx, deadline)) throw err;
    }
    try {
      deadline.assertTimeLeft();
    } catch (err) {
      throw replayDeadlineError(err);
    }
    const fallback = await this.findAvailable(lookup, ctx);
    return { ...fallback, notice: CLOSEST_LOOKUP_FALLBACK_NOTICE };
  }

  /**
   * Find the latest 2xx-preferring capture of `url` through the Availability API, then CDX,
   * without probing the replay first. Used by `ia_get_snapshot` when `timestamp` is omitted or
   * blank, because a URL's very latest capture can be an error page.
   */
  findLatestAvailable(url: string, ctx: Context, deadline: CallDeadline): Promise<ClosestSnapshot> {
    return this.findAvailable({ url, timestamp: undefined, deadline }, ctx);
  }

  /**
   * Resolve `lookup` through the Availability API, falling back to CDX (`queryCdxClosest`,
   * preferring a 200 within `CDX_CLOSEST_WINDOW`) when Availability answers without a usable
   * capture, or answers with a failure — a 429, a 5xx, 408, or 425 after its retries, an HTML
   * or unparseable body, or an `error` in place of a capture, which is not retried. No answer
   * at all (a timeout, a network error, or a redirect chain `fetchWithTimeout` refused to
   * follow), a 4xx refusal, and a caller cancellation never fall back.
   */
  private async findAvailable(lookup: ClosestLookup, ctx: Context): Promise<ClosestSnapshot> {
    const { url, timestamp, deadline } = lookup;
    let answer: ClosestSnapshot | undefined;
    let failure: McpError | undefined;
    try {
      const answered = await this.attempts(ctx, deadline, (limits) =>
        this.queryAvailability(lookup, limits, ctx),
      );
      if (answered instanceof McpError) failure = answered;
      else answer = answered;
    } catch (err) {
      failure = failedAnswer(err, lookup, ctx);
      if (!failure) throw this.availabilityError(err, lookup, ctx);
    }
    const closest = answer ?? (await this.closestFromCdx(lookup, ctx, failure));
    if (closest) return closest;

    throw notFound(`No snapshot available for ${url}${near(timestamp)}.`, {
      reason: 'no_snapshot_available',
      url,
      timestamp,
      ...ctx.recoveryFor('no_snapshot_available'),
    });
  }

  /**
   * Probe the Wayback replay for the capture nearest `lookup.timestamp` (or `2` when omitted),
   * following Wayback's own redirects without `Memento-Datetime` to the first answer carrying
   * `Memento-Datetime`. Returns `undefined` when the replay gives a 2xx (or a fallback-eligible
   * short-URL answer) without a usable 14-digit capture timestamp, signaling a fallback to
   * `findAvailable`.
   */
  private async probeReplay(
    { url, timestamp, deadline }: ClosestLookup,
    ctx: Context,
  ): Promise<ClosestSnapshot | undefined> {
    const start = this.buildReplayUrl(timestamp ?? '2', url);
    const requested = new Set<string>();
    let current = withoutFragment(new URL(start));
    let method: 'HEAD' | 'GET' = 'HEAD';
    let followed = 0;
    const snapshotAt = (
      status: number,
      fallbackTs: () => string | undefined,
    ): ClosestSnapshot | undefined => {
      const snapshotUrl = waybackUrl(current) ?? current;
      const resolvedTs = captureTimestamp(snapshotUrl) ?? fallbackTs();
      return resolvedTs === undefined
        ? undefined
        : { snapshotUrl, timestamp: resolvedTs, status: String(status) };
    };
    for (;;) {
      requested.add(current);
      deadline.assertTimeLeft();
      let outcome: { response: Response } | { redirect: ReplayRedirect };
      try {
        outcome = {
          response: await paceWayback('replay', deadline, ctx.signal, () =>
            this.fetchUpstream(current, REPLAY, ctx, {
              signal: ctx.signal,
              timeoutMs: deadline.nextTimeoutMs(),
              method,
              acceptArchivedError: true,
              discardBody: true,
            }),
          ),
        };
      } catch (err) {
        const redirect = redirectOf(err);
        if (!redirect) {
          const status =
            err instanceof McpError && typeof err.data?.status === 'number'
              ? err.data.status
              : statusOf(err);
          if (method === 'HEAD' && (status === 405 || status === 501)) {
            method = 'GET';
            continue;
          }
          if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
            const rawTs = err.data?.captureTimestamp;
            if (typeof rawTs === 'string' && status !== undefined) {
              const found = snapshotAt(status, () => valid14(rawTs));
              if (found) return found;
              throw this.closestNotFound(url, timestamp, 404, ctx, err);
            }
            if (status !== undefined) throw this.closestNotFound(url, timestamp, status, ctx, err);
          }
          throw err;
        }
        outcome = { redirect };
      }

      if ('response' in outcome) {
        const { response } = outcome;
        const datetime = response.headers.get(MEMENTO_DATETIME);
        if (datetime === null) return;
        const found = snapshotAt(response.status, () => validMementoTimestamp(datetime));
        if (found) return found;
        if (
          response.status >= 400 &&
          response.status < 500 &&
          !TRANSIENT_4XX.has(response.status)
        ) {
          throw this.closestNotFound(url, timestamp, 404, ctx);
        }
        return;
      }

      const { status, location, captureTimestamp: rawCaptureTs } = outcome.redirect;
      if (rawCaptureTs !== undefined) {
        const found = snapshotAt(status, () => valid14(rawCaptureTs));
        if (found) return found;
        throw this.closestNotFound(url, timestamp, 404, ctx);
      }
      if (location === undefined) {
        throw this.closestDeadEnd(
          url,
          timestamp,
          `the Wayback Machine answered HTTP ${status} with no Location header`,
          ctx,
        );
      }
      const hop = resolveWaybackLocation(location, current);
      if ('location' in hop) {
        throw this.closestDeadEnd(
          url,
          timestamp,
          `the Wayback Machine redirected to ${hop.location}, which is not an http(s) Wayback Machine URL, so it is not followed`,
          ctx,
        );
      }
      if (requested.has(hop.nextUrl)) {
        throw this.closestDeadEnd(
          url,
          timestamp,
          `the next redirect returns to ${hop.nextUrl}, which was already requested`,
          ctx,
        );
      }
      if (followed === MAX_REPLAY_REDIRECTS) {
        throw this.closestDeadEnd(
          url,
          timestamp,
          `the redirects continue past ${MAX_REPLAY_REDIRECTS}, the most this server follows`,
          ctx,
        );
      }
      followed++;
      current = hop.nextUrl;
    }
  }

  /** A non-fallback replay 4xx in closest mode, as `no_snapshot_available`. */
  private closestNotFound(
    url: string,
    timestamp: string | undefined,
    status: number,
    ctx: Context,
    cause?: unknown,
  ): McpError {
    const opts = cause === undefined ? undefined : { cause };
    if (NOT_SERVED.has(status)) {
      return notFound(
        notServedMessage(url, status),
        { reason: 'no_snapshot_available', status, recovery: { hint: NOT_SERVED_HINT } },
        opts,
      );
    }
    if (status === 404) {
      return notFound(
        `Wayback replay did not identify a capture for ${url}${near(timestamp)}.`,
        {
          reason: 'no_snapshot_available',
          url,
          timestamp,
          ...ctx.recoveryFor('no_snapshot_available'),
        },
        opts,
      );
    }
    return notFound(
      `The Wayback Machine refused the replay request for ${url}${near(timestamp)} with HTTP ${status}.`,
      { reason: 'no_snapshot_available', status, ...ctx.recoveryFor('no_snapshot_available') },
      opts,
    );
  }

  /** A non-fallback replay redirect dead end in closest mode, as `no_snapshot_available`. */
  private closestDeadEnd(
    url: string,
    timestamp: string | undefined,
    clause: string,
    ctx: Context,
  ): McpError {
    return notFound(`No snapshot available for ${url}${near(timestamp)}: ${clause}.`, {
      reason: 'no_snapshot_available',
      url,
      timestamp,
      ...ctx.recoveryFor('no_snapshot_available'),
    });
  }

  /**
   * Fetch paginated capture history from the CDX API. Every CDX request — the page, and the
   * re-query a cursor-storage outage falls back to — runs under what remains of the call's
   * `deadline`. A page with no `records` is CDX listing no rows for the query, and nothing
   * else. Throws `cdx_unavailable` on an HTTP 5xx or network error (after retries), a 429, a
   * timeout, or a redirect chain `fetchWithTimeout` refused to follow (after one request), an
   * HTML page, an unparseable body or JSON that is not a list of rows (after retries), or the
   * deadline running out, mid-request or mid-backoff.
   *
   * An exact URL pages through server cursors under every collapse: each page asks CDX for one
   * row past `limit`, and the next page resumes at that unreturned lookahead row's timestamp,
   * inclusively, sending no CDX key. A resumed `digest` page also drops what CDX re-lists ahead
   * of the lookahead (`resumedDigestRows`), asking for that many more rows. A wildcard url pages
   * by CDX's own key, which a server cursor stores beside the query (`wildcardHistory`). Either
   * cursor binds the query: `resume_key` alone continues it. A resume key the server did not
   * issue, or a context with no store, pages by CDX's key with the parameters as sent. Paging by
   * CDX's key carries a notice of what that can omit whenever a key is returned or consumed.
   * When a cursor cannot be stored, keep the verified page and name the fields to repeat.
   * Only return a CDX key when it continues those same rows.
   */
  async fetchHistory(
    params: FetchHistoryParams,
    ctx: Context,
    deadline: CallDeadline,
  ): Promise<CdxHistoryResult> {
    let query = params;
    let original = params;
    let digestResume: (DigestResume & { timestamp: string }) | undefined;
    let resumedViaRawKey = false;
    const token = params.resumeKey;
    const serverCursor = token?.startsWith(HISTORY_CURSOR_PREFIX);
    if (token && serverCursor) {
      const stored = await readHistoryCursor(token, params, ctx);
      if (!('nextTimestamp' in stored) && cdxMatchType(stored.url) !== 'exact') {
        return this.wildcardHistory(
          { ...stored, limit: params.limit, resumeKey: stored.cdxResumeKey },
          ctx,
          deadline,
          'carried' in stored ? stored.carried : undefined,
        );
      }
      original = stored;
      if ('nextTimestamp' in stored) {
        if (stored.digestResume)
          digestResume = { ...stored.digestResume, timestamp: stored.nextTimestamp };
        query = {
          ...stored,
          limit: params.limit,
          [stored.order === 'newest' ? 'to' : 'from']: stored.nextTimestamp,
        };
      } else {
        resumedViaRawKey = true;
        query = {
          ...stored,
          limit: params.limit,
          resumeKey: stored.cdxResumeKey,
        };
      }
    }
    const collapse = query.collapse ?? 'timestamp:8';
    const exact = cdxMatchType(query.url) === 'exact';
    if (!exact && query.order === 'newest') {
      throw validationError(
        'Newest-first history requires an exact URL because wildcard listings sort by URL first.',
        { reason: 'wildcard_url', ...ctx.recoveryFor('wildcard_url') },
      );
    }
    const revisitConfig = revisitFilterConfig(query, exact);
    const originalOnlyNotice = originalOnlyFilterNotice(query, exact);
    if ((token && !serverCursor) || !ctx.state) {
      const {
        page,
        records,
        notice: revisitNotice,
      } = await this.readHistorySlice(
        query,
        revisitConfig,
        Number.POSITIVE_INFINITY,
        ctx,
        deadline,
      );
      const baseNotice = exact ? LEGACY_HISTORY_NOTICE : WILDCARD_HISTORY_NOTICE;
      if (!ctx.state && page.resumeKey) {
        return {
          ...page,
          records,
          notice: joinNotices(
            storageFallbackNotice(historyQuery(query), baseNotice),
            revisitNotice,
            originalOnlyNotice,
          ),
        };
      }
      const notice = joinNotices(
        token || page.resumeKey ? baseNotice : undefined,
        revisitNotice,
        originalOnlyNotice,
      );
      return {
        ...page,
        records,
        ...(notice && { notice }),
        ...(revisitNotice && !records.length && { unconfirmed: true }),
      };
    }
    if (!exact) return this.wildcardHistory(query, ctx, deadline, undefined, originalOnlyNotice);
    const limit = query.limit ?? 100;
    // At most the rows earlier pages returned at the resumed second, and one collapsed capture.
    const droppable = digestResume ? digestResume.returned + 1 : 0;
    const cushion = revisitConfig ? REVISIT_FETCH_CUSHION : 0;
    const resolved = await this.readHistorySlice(
      { ...query, limit: limit + 1 + droppable + cushion },
      revisitConfig,
      limit + 1,
      ctx,
      deadline,
      digestResume,
    );
    const { page, rawRecords, records, notice: revisitNotice } = resolved;
    const dropped = page.records.length - rawRecords.length;
    const lookahead = records[limit];
    const bound = historyQuery(original);
    if (!lookahead) {
      if (revisitConfig && page.resumeKey) {
        const key = await storeHistoryCursor({ ...bound, cdxResumeKey: page.resumeKey }, ctx);
        if (key) {
          return {
            records,
            resumeKey: key,
            notice: joinNotices(LEGACY_HISTORY_NOTICE, revisitNotice),
          };
        }
        return {
          records,
          resumeKey: page.resumeKey,
          notice: joinNotices(storageFallbackNotice(bound, LEGACY_HISTORY_NOTICE), revisitNotice),
        };
      }
      const notice = joinNotices(
        resumedViaRawKey || page.resumeKey ? LEGACY_HISTORY_NOTICE : undefined,
        revisitNotice,
        originalOnlyNotice,
      );
      return {
        ...page,
        records,
        ...(revisitNotice && !records.length && { unconfirmed: true }),
        ...(notice && { notice }),
      };
    }
    const lookaheadRawIndex = resolved.rawIndices?.[limit] ?? limit;
    const returned = records.slice(0, limit);
    // Preserve original bounds in the cursor, separately from the inclusive seek bound.
    const key = await storeHistoryCursor(
      {
        ...bound,
        nextTimestamp: lookahead.timestamp,
        ...(collapse === 'digest' && {
          digestResume: {
            digest: lookahead.digest,
            // Raw CDX rows at the lookahead's second ahead of lookahead (including any dropped
            // revisits), plus those earlier pages returned when this page resumed at that second.
            returned:
              rawRecords
                .slice(0, lookaheadRawIndex)
                .filter((r) => r.timestamp === lookahead.timestamp).length +
              (digestResume?.timestamp === lookahead.timestamp ? digestResume.returned : 0),
          } satisfies DigestResume,
        }),
      },
      ctx,
    );
    const pageNotice = joinNotices(
      resumedViaRawKey ? LEGACY_HISTORY_NOTICE : undefined,
      revisitNotice,
      originalOnlyNotice,
    );
    if (key)
      return { records: returned, resumeKey: key, ...(pageNotice && { notice: pageNotice }) };
    // Re-query at the raw prefix preceding lookahead (including digest-dropped rows and dropped
    // revisits) so CDX's key points directly to lookahead without skipping or repeating rows.
    return this.recoverHistoryKey(
      query,
      bound,
      returned,
      page.records.slice(0, lookaheadRawIndex + dropped),
      ctx,
      deadline,
      joinNotices(revisitNotice, originalOnlyNotice),
      resolved.exclusions,
    );
  }

  /**
   * Wildcard pages sort by URL before time. Save the extra row itself, since seeking by its
   * timestamp could skip a later URL with an earlier capture. The raw key follows that row.
   */
  private async wildcardHistory(
    query: FetchHistoryParams,
    ctx: Context,
    deadline: CallDeadline,
    carried?: CdxRecord,
    originalOnlyNotice = originalOnlyFilterNotice(query, false),
  ): Promise<CdxHistoryResult> {
    const prefix = carried && !isCdxPathSibling(query.url, carried.original) ? [carried] : [];
    if (carried && !query.resumeKey) {
      return {
        records: prefix,
        notice: joinNotices(WILDCARD_HISTORY_NOTICE, originalOnlyNotice),
      };
    }

    const slots = (query.limit ?? 100) - prefix.length;
    const page = await this.historyPage({ ...query, limit: slots + 1 }, ctx, deadline);
    const extra = page.records[slots];
    const records = prefix.concat(page.records.slice(0, slots));
    const bound = historyQuery(query);
    let cursor: HistoryCursor;
    if (extra) cursor = { ...bound, carried: extra, cdxResumeKey: page.resumeKey };
    else if (page.resumeKey) cursor = { ...bound, cdxResumeKey: page.resumeKey };
    else {
      const notice = joinNotices(
        query.resumeKey ? WILDCARD_HISTORY_NOTICE : undefined,
        originalOnlyNotice,
      );
      return { records, ...(notice && { notice }) };
    }
    const key = await storeHistoryCursor(cursor, ctx);
    if (key) {
      return {
        records,
        resumeKey: key,
        notice: joinNotices(WILDCARD_HISTORY_NOTICE, originalOnlyNotice),
      };
    }

    // The key past an unstored lookahead skips that row. At zero slots the incoming key already
    // points to it. Otherwise request exactly the visible rows under the same call deadline.
    const resumeKey = !extra ? page.resumeKey : slots === 0 ? query.resumeKey : undefined;
    if (resumeKey) {
      return {
        records,
        resumeKey,
        notice: joinNotices(
          storageFallbackNotice(bound, WILDCARD_HISTORY_NOTICE),
          originalOnlyNotice,
        ),
      };
    }
    return this.recoverHistoryKey(
      query,
      bound,
      records,
      page.records.slice(0, slots),
      ctx,
      deadline,
      originalOnlyNotice,
    );
  }

  /**
   * A re-query can recover a key, never replace a verified page. Its CDX prefix includes
   * any rows dropped for digest collapse and excludes a row carried by a wildcard cursor.
   */
  private async recoverHistoryKey(
    query: FetchHistoryParams,
    bound: HistoryQuery,
    records: CdxRecord[],
    expected: CdxRecord[],
    ctx: Context,
    deadline: CallDeadline,
    extraNotice?: string,
    exclusions?: readonly string[],
  ): Promise<CdxHistoryResult> {
    const wildcard = cdxMatchType(query.url) !== 'exact';
    let failure = 'CDX did not return a matching key.';
    try {
      const raw = await this.historyPage(
        { ...query, limit: expected.length },
        ctx,
        deadline,
        exclusions,
      );
      if (raw.resumeKey && isDeepStrictEqual(raw.records, expected)) {
        return {
          records,
          resumeKey: raw.resumeKey,
          notice: joinNotices(
            storageFallbackNotice(
              bound,
              wildcard ? WILDCARD_HISTORY_NOTICE : LEGACY_HISTORY_NOTICE,
            ),
            extraNotice,
          ),
        };
      }
    } catch (error) {
      checkHistoryFallback(error, ctx.signal);
      failure = deadline.isExpiry(error.cause)
        ? `The key request ran out of time at the ${deadline.budgetSeconds} s call deadline.`
        : (historyWait(error) ?? 'The CDX key request failed.');
    }
    const warning = wildcard && query.resumeKey ? ` ${WILDCARD_HISTORY_NOTICE}` : '';
    return {
      records,
      notice: joinNotices(
        `CDX listed another capture, but cursor storage is unavailable and this page has no continuation. ${failure} Restart later with the same url and ${historyFields(bound)}.${warning}`,
        extraNotice,
      ),
    };
  }

  /**
   * CDX applies collapse after its own filters, before we can tell whether a revisit
   * qualified. Re-run the same listing without proven mismatches so the next capture
   * in each affected time group can compete. Keep indices and continuation from the
   * same listing. Digest grouping has no alternate digest within a group.
   */
  private async readHistorySlice(
    params: FetchHistoryParams,
    config: RevisitFilterConfig | undefined,
    targetCount: number,
    ctx: Context,
    deadline: CallDeadline,
    resume?: DigestResume & { timestamp: string },
  ) {
    /** Fully settled digest outcomes reused across repeat rounds within this call only. */
    const settled: { resolved: Map<string, DigestInfo>; missing: Set<string> } = {
      resolved: new Map(),
      missing: new Set(),
    };
    const read = async (exclusions: string[], optional = false) => {
      const page = await this.historyPage(params, ctx, deadline, exclusions, optional);
      const rawRecords = resume ? resumedDigestRows(page.records, resume) : page.records;
      const resolution = config
        ? await this.resolveRevisits(
            params,
            page.records,
            rawRecords,
            config,
            targetCount,
            ctx,
            deadline,
            settled,
          )
        : undefined;
      return { page, rawRecords, exclusions, resolution };
    };
    let current = await read([]);
    const grouped = params.collapse !== 'digest';
    const collapseWidth = grouped
      ? Number((params.collapse ?? 'timestamp:8').slice('timestamp:'.length))
      : undefined;
    let repeatFailed = false;
    let wait = current.resolution?.wait;
    const excluded = new Set<string>();
    for (let round = 0; grouped && current.resolution?.mismatches.size; round++) {
      if (wait || current.resolution.lookupFailed) break;
      for (const digest of current.resolution.mismatches) excluded.add(digest);
      if (
        round === MAX_COLLAPSE_RETRIES ||
        excluded.size > MAX_FOLLOWUP_DIGESTS ||
        excluded.size === current.exclusions.length ||
        deadline.remainingMs() <= 1
      )
        break;
      try {
        const next = await read([...excluded], true);
        // The index can change between requests. A short re-read must retain known matches.
        if (!next.resolution || next.resolution.lookupFailed) {
          wait = next.resolution?.wait;
          repeatFailed = true;
          break;
        }
        if (next.resolution.kept.length < targetCount) {
          const times = new Set(next.resolution.kept.map(({ record }) => record.timestamp));
          if (current.resolution.kept.some(({ record }) => !times.has(record.timestamp))) break;
        }
        current = next;
      } catch (error) {
        checkHistoryFallback(error, ctx.signal);
        wait = historyWait(error);
        repeatFailed = true;
        break;
      }
    }
    const { resolution, rawRecords } = current;
    if (!resolution || !config) {
      return { ...current, records: rawRecords, rawIndices: undefined, notice: undefined };
    }
    const { kept, unresolved, mismatches } = resolution;
    const firstGap = unresolved[0];
    const lastGap = unresolved.at(-1);
    let recovered = 0;
    if (
      grouped &&
      collapseWidth !== undefined &&
      firstGap &&
      lastGap &&
      !repeatFailed &&
      !resolution.lookupFailed &&
      params.mimetypeFilter !== REVISIT_MIMETYPE &&
      deadline.remainingMs() > 1
    ) {
      try {
        /** Matching originals occupy a subset of the primary time groups. Include the
         * entire first and last gap, clipped to the caller's range. A raw key belongs
         * to the primary filters, so keep its exact seek position instead. */
        const newest = params.order === 'newest';
        const from = (newest ? lastGap : firstGap).timestamp.slice(0, collapseWidth);
        const to = (newest ? firstGap : lastGap).timestamp.slice(0, collapseWidth);
        const query = {
          ...params,
          resumeKey: undefined,
          limit: lastGap.rawIndex - firstGap.rawIndex + 1,
          from: from && !params.from?.startsWith(from) ? from : params.from,
          to: to && !params.to?.startsWith(to) ? to : params.to,
        };
        if (params.resumeKey) query[newest ? 'to' : 'from'] = firstGap.timestamp;
        const originals = await this.historyPage(query, ctx, deadline, 'originals', true);
        recovered = fillTimeGroups(resolution, originals.records, collapseWidth, config);
      } catch (error) {
        checkHistoryFallback(error, ctx.signal);
        wait = historyWait(error);
      }
    }
    const selected = kept.slice(0, targetCount);
    const incomplete = grouped && (mismatches.size || recovered < unresolved.length);
    const incompleteNotice = !incomplete
      ? undefined
      : collapseWidth !== undefined && collapseWidth >= 14
        ? INCOMPLETE_SECOND_COLLAPSE
        : INCOMPLETE_COLLAPSE;
    return {
      page: current.page,
      rawRecords,
      exclusions: current.exclusions,
      records: selected.map(({ record }) => record),
      rawIndices: selected.map(({ rawIndex }) => rawIndex),
      notice: joinNotices(
        unresolvedRevisitsNotice(unresolved.length, resolution),
        incompleteNotice,
        wait,
      ),
    };
  }

  /**
   * Resolve revisit records on an exact-URL filtered page from settled digests and on-page
   * non-revisit rows first, then one bounded unfiltered CDX follow-up for remaining unknown
   * digests. When that follow-up reaches the 1,000-row cap, runs bounded unseen-digest rescue
   * queries and bounded positive-match settlement queries for candidate mismatches so heavy
   * redirects neither starve sibling revisits nor hide confirmed exclusions while mixed digests
   * stay unresolved. Transient follow-up failures degrade remaining unknown revisits to
   * unresolved with a notice; caller cancellation always propagates.
   */
  private async resolveRevisits(
    params: FetchHistoryParams,
    allPageRows: readonly CdxRecord[],
    sliceRows: readonly CdxRecord[],
    config: RevisitFilterConfig,
    targetCount: number,
    ctx: Context,
    deadline: CallDeadline,
    settled: { resolved: Map<string, DigestInfo>; missing: Set<string> },
  ) {
    const { url } = params;
    const digestMap = new Map<string, DigestInfo>();
    for (const [digest, info] of settled.resolved) {
      digestMap.set(digest, { ...info });
    }
    indexNonRevisitDigests(allPageRows, digestMap, { skipEmptyBody: true });
    const unknown = collectUnknownDigests(sliceRows, digestMap, config, targetCount).filter(
      (digest) => !settled.missing.has(digest),
    );
    const toQuery = unknown.slice(0, MAX_FOLLOWUP_DIGESTS);
    const overflow =
      unknown.length > MAX_FOLLOWUP_DIGESTS
        ? new Set(unknown.slice(MAX_FOLLOWUP_DIGESTS))
        : undefined;
    let lookupFailed = false;
    let wait: string | undefined;
    const unsettledCapped = new Set<string>();

    const isCapped = (page: CdxHistoryResult) =>
      page.records.length >= FOLLOWUP_CDX_LIMIT || Boolean(page.resumeKey);

    const seenDigestsIn = (records: readonly CdxRecord[], targets: readonly string[]) => {
      const targetSet = new Set(targets);
      const seen = new Set<string>();
      for (const record of records) {
        if (record.digest && !isRevisitRecord(record) && targetSet.has(record.digest)) {
          seen.add(record.digest);
        }
      }
      return seen;
    };

    const settleResolved = (digest: string) => {
      const info = digestMap.get(digest);
      if (info) settled.resolved.set(digest, { ...info });
    };

    const recordSettled = (digests: readonly string[]) => {
      for (const digest of digests) {
        const info = digestMap.get(digest);
        if (info) {
          settled.resolved.set(digest, { ...info });
          settled.missing.delete(digest);
        } else {
          settled.missing.add(digest);
        }
      }
    };

    const runOptionalLookup = async (
      qp: URLSearchParams,
      digestCount: number,
    ): Promise<CdxHistoryResult | undefined> => {
      try {
        deadline.assertTimeLeft();
        return await this.retry(CDX_API, ctx, deadline, ({ signal }) =>
          this.queryCdx(qp, ctx, deadline, signal, undefined, true),
        );
      } catch (err) {
        if (err instanceof McpError && err.code === JsonRpcErrorCode.RequestCancelled) {
          throw err;
        }
        ctx.signal.throwIfAborted();
        if (!(err instanceof McpError)) {
          throw err;
        }
        lookupFailed = true;
        wait = historyWait(err);
        ctx.log.warning('Revisit digest follow-up failed; omitting unresolved revisits', {
          url,
          digestCount,
          reason: err.data?.reason,
        });
        return undefined;
      }
    };

    const settleCandidates = async (
      initial: readonly string[],
      buildParams: (batch: readonly string[]) => URLSearchParams,
    ): Promise<{ clean: string[]; unsettled: string[] }> => {
      let batch = [...initial];
      const clean: string[] = [];
      for (
        let attempt = 0;
        attempt <= MAX_SETTLE_RETRIES && batch.length > 0 && !lookupFailed;
        attempt++
      ) {
        if (deadline.remainingMs() <= 1) break;
        const singleDigest = batch.length === 1 ? batch[0] : undefined;
        const res = await runOptionalLookup(buildParams(batch), batch.length);
        if (!res) break;
        indexNonRevisitDigests(res.records, digestMap);
        if (singleDigest !== undefined) {
          if (res.records.length === 0 && !res.resumeKey) {
            clean.push(singleDigest);
            batch = [];
          } else if (isAmbiguousForConfig(digestMap.get(singleDigest), config)) {
            settleResolved(singleDigest);
            batch = [];
          }
          break;
        }
        const seen = seenDigestsIn(res.records, batch);
        if (!isCapped(res)) {
          const stillUnsettled: string[] = [];
          for (const digest of batch) {
            if (!seen.has(digest)) {
              clean.push(digest);
            } else if (isAmbiguousForConfig(digestMap.get(digest), config)) {
              settleResolved(digest);
            } else {
              stillUnsettled.push(digest);
            }
          }
          batch = stillUnsettled;
          break;
        }
        const nextBatch: string[] = [];
        let madeProgress = false;
        for (const digest of batch) {
          if (seen.has(digest) && isAmbiguousForConfig(digestMap.get(digest), config)) {
            settleResolved(digest);
            madeProgress = true;
          } else {
            nextBatch.push(digest);
          }
        }
        batch = nextBatch;
        if (!madeProgress) break;
      }
      return { clean, unsettled: batch };
    };

    if (toQuery.length > 0) {
      const followUp = await runOptionalLookup(
        buildDigestFollowUpParams(url, toQuery),
        toQuery.length,
      );
      if (followUp) {
        indexNonRevisitDigests(followUp.records, digestMap);
        if (!isCapped(followUp)) {
          recordSettled(toQuery);
        } else {
          const cappedSeen = seenDigestsIn(followUp.records, toQuery);
          const cappedWithPeers = new Set<string>(toQuery.length > 1 ? cappedSeen : []);
          let unseen = toQuery.filter((digest) => !cappedSeen.has(digest));

          // Rescue digests that got zero rows because another digest filled the capped batch.
          for (
            let attempt = 0;
            attempt < MAX_RESCUE_QUERIES && unseen.length > 0 && !lookupFailed;
            attempt++
          ) {
            if (deadline.remainingMs() <= 1) break;
            const rescue = await runOptionalLookup(
              buildDigestFollowUpParams(url, unseen),
              unseen.length,
            );
            if (!rescue) break;
            indexNonRevisitDigests(rescue.records, digestMap);
            if (!isCapped(rescue)) {
              recordSettled(unseen);
              unseen = [];
              break;
            }
            const seenNow = seenDigestsIn(rescue.records, unseen);
            if (seenNow.size === 0) break;
            for (const digest of seenNow) {
              cappedSeen.add(digest);
              if (unseen.length > 1) cappedWithPeers.add(digest);
            }
            unseen = unseen.filter((digest) => !seenNow.has(digest));
          }
          for (const digest of unseen) unsettledCapped.add(digest);

          const mismatchCandidates: string[] = [];
          let matchCandidates: string[] = [];
          for (const digest of cappedSeen) {
            const info = digestMap.get(digest);
            if (isAmbiguousForConfig(info, config)) {
              settleResolved(digest);
            } else if (isMismatchForConfig(info, config)) {
              mismatchCandidates.push(digest);
            } else if (isIncompleteForConfig(info, config)) {
              unsettledCapped.add(digest);
            } else {
              matchCandidates.push(digest);
            }
          }

          // Settle candidate mismatches by querying for any matching non-revisit original.
          if (mismatchCandidates.length > 0) {
            const res = await settleCandidates(mismatchCandidates, (batch) =>
              buildPositiveMatchParams(url, batch, config),
            );
            for (const digest of res.clean) settleResolved(digest);
            for (const digest of res.unsettled) unsettledCapped.add(digest);
          }

          // Verify candidate matches seen inside a capped batch before accepting or caching them.
          const starvedMatches = matchCandidates.filter((digest) => cappedWithPeers.has(digest));
          if (
            starvedMatches.length > 0 &&
            starvedMatches.length < toQuery.length &&
            !lookupFailed &&
            deadline.remainingMs() > 1
          ) {
            const isolated = await runOptionalLookup(
              buildDigestFollowUpParams(url, starvedMatches),
              starvedMatches.length,
            );
            if (isolated) {
              indexNonRevisitDigests(isolated.records, digestMap);
              if (!isCapped(isolated)) {
                recordSettled(starvedMatches);
                const settledSet = new Set(starvedMatches);
                matchCandidates = matchCandidates.filter((digest) => !settledSet.has(digest));
              } else {
                const seenIsolated = seenDigestsIn(isolated.records, starvedMatches);
                const nextMatches: string[] = [];
                for (const digest of matchCandidates) {
                  if (!cappedWithPeers.has(digest)) {
                    nextMatches.push(digest);
                    continue;
                  }
                  if (isAmbiguousForConfig(digestMap.get(digest), config)) {
                    settleResolved(digest);
                  } else if (!seenIsolated.has(digest)) {
                    unsettledCapped.add(digest);
                  } else {
                    nextMatches.push(digest);
                  }
                }
                matchCandidates = nextMatches;
              }
            }
          }

          if (matchCandidates.length > 0) {
            if (lookupFailed || deadline.remainingMs() <= 1) {
              for (const digest of matchCandidates) unsettledCapped.add(digest);
            } else {
              const statusGroups = new Map<string, string[]>();
              const survivingForMime: string[] = [];
              for (const digest of matchCandidates) {
                const status = digestMap.get(digest)?.status;
                if (status && status !== 'ambiguous') {
                  const group = statusGroups.get(status);
                  if (group) group.push(digest);
                  else statusGroups.set(status, [digest]);
                } else {
                  survivingForMime.push(digest);
                }
              }
              let groupCount = 0;
              for (const [status, group] of statusGroups) {
                if (
                  groupCount >= MAX_RESCUE_QUERIES ||
                  lookupFailed ||
                  deadline.remainingMs() <= 1
                ) {
                  for (const digest of group) unsettledCapped.add(digest);
                  continue;
                }
                groupCount++;
                const res = await settleCandidates(group, (batch) =>
                  buildConflictMatchParams(url, batch, { field: 'status', value: status }),
                );
                for (const digest of res.clean) survivingForMime.push(digest);
                for (const digest of res.unsettled) unsettledCapped.add(digest);
              }
              if (config.resolvedMimetypeFilter !== undefined) {
                if (survivingForMime.length > 0) {
                  const expectedMime = config.resolvedMimetypeFilter;
                  const res = await settleCandidates(survivingForMime, (batch) =>
                    buildConflictMatchParams(url, batch, {
                      field: 'mimetype',
                      value: expectedMime,
                    }),
                  );
                  for (const digest of res.clean) settleResolved(digest);
                  for (const digest of res.unsettled) unsettledCapped.add(digest);
                }
              } else {
                for (const digest of survivingForMime) settleResolved(digest);
              }
            }
          }
        }
      }
    }

    const resolved = applyRevisitResolution(
      sliceRows,
      digestMap,
      config,
      targetCount,
      overflow,
      unsettledCapped.size > 0 ? unsettledCapped : undefined,
    );
    return {
      ...resolved,
      lookupFailed,
      wait,
    };
  }

  /** One CDX page, retaining the raw trailer for legacy paging and storage fallback. */
  private historyPage(
    params: FetchHistoryParams,
    ctx: Context,
    deadline: CallDeadline,
    exclusions: readonly string[] | 'originals' = [],
    optional = false,
  ): Promise<CdxHistoryResult> {
    const exact = cdxMatchType(params.url) === 'exact';
    const revisitConfig =
      exclusions === 'originals' ? undefined : revisitFilterConfig(params, exact);
    const qp = new URLSearchParams({
      url: params.url,
      output: 'json',
      fl:
        params.collapse === 'urlkey'
          ? `${CDX_FIELDS},endtimestamp,groupcount,uniqcount`
          : CDX_FIELDS,
      collapse: params.collapse ?? 'timestamp:8',
      limit: String(params.limit ?? 100),
      showResumeKey: 'true',
    });
    if (params.from) qp.set('from', params.from);
    if (params.to) qp.set('to', params.to);
    if (params.order === 'newest') qp.set('sort', 'reverse');
    // CDX ANDs its filters, so each is a separate `filter` parameter.
    if (params.statusFilter) {
      qp.append('filter', cdxStatusFilter(params.statusFilter, revisitConfig !== undefined));
    }
    if (params.mimetypeFilter) {
      qp.append(
        'filter',
        cdxMimetypeFilter(
          params.mimetypeFilter,
          revisitConfig?.resolvedMimetypeFilter !== undefined,
        ),
      );
    }
    if (exclusions !== 'originals' && exclusions.length)
      qp.append('filter', `!${digestFilter(exclusions)}`);
    const pathFilter = cdxPathFilter(params.url);
    if (pathFilter) qp.append('filter', pathFilter);
    if (params.resumeKey) qp.set('resumeKey', params.resumeKey);

    return this.retry(CDX_API, ctx, deadline, ({ signal }) =>
      this.queryCdx(qp, ctx, deadline, signal, undefined, optional),
    );
  }

  /**
   * Fetch archived content for a snapshot URL and extract readable text. Reports the
   * capture Wayback served and the HTTP status it replayed that capture with. The replay's
   * redirects are followed by `followReplay`: the served capture differs from the requested
   * one when Wayback redirects a timestamp that is not itself a capture to the nearest one,
   * and when the capture requested is an archived redirect, which `redirects` then lists.
   *
   * The replay's `Content-Type` decides the read before any body byte is taken. An HTML
   * page, or a capture with no media type, is read from the replay itself and stripped to
   * its text. A PDF (`application/pdf`, `application/x-pdf`) is downloaded directly from the
   * served response up to 25 MiB (checking `Content-Length` pre-read and streamed bytes) and
   * parsed page by page behind a single-flight lock outside the retry loop. Any other text
   * type — `text/*`, JSON, XML, JavaScript, a `+xml` or `+json`
   * type — has its replay body cancelled unread, because that form rewrites the URLs inside
   * it, and is read as stored from the capture's `id_` form in a second request with the
   * same retries, within what remains of the call's `deadline`. A body of any other type is
   * cancelled unread and throws `NotFound` with `mediaType`, `replayUrl`, and the archived
   * `redirects` passed, when there were any. The opening 4 MiB determine the charset.
   * A page or phrase beyond them extends the scan until lookahead or EOF.
   *
   * With `options.links`, `links` lists an HTML page's links, read from the
   * same bytes, and so the same scan, as its text; a capture read as another text type has
   * none, `[]`. Without it no link is read and `links` is absent.
   *
   * With `options.asArchived`, the capture is read as archived: the request goes to the `id_`
   * form of `snapshotUrl` (`rawReplayUrl`), whose body Wayback serves as stored, and
   * `followReplay` still follows Wayback's own redirects (keeping the `id_` form, as Wayback
   * writes them) but ends at an archived redirect, which is then the capture: its status,
   * empty text, and `redirectTarget` from its `Location` (`locationTarget`), with no further
   * request and no `redirects`. Another text type is read from that one response, with no
   * second request. An HTML page also gets `redirectTarget` from its meta refresh
   * as written. The `id_` response carries no guessed charset, so an HTML or text body
   * that declares none is decoded as UTF-8 when it is valid, else as windows-1252.
   * `replayUrl` is the `id_` URL. Without the option no `redirectTarget` is read.
   *
   * With `options.asArchived`, a 4xx or 5xx carrying `Memento-Datetime` (including 408, 425,
   * 429, and 5xx) is returned immediately with no retry and read like a 200 (still failing as
   * `non_text_capture` for non-text media types). Without `options.asArchived`, a non-2xx
   * carrying `Memento-Datetime` is an archived error page, not a Wayback failure: it is not
   * retried and throws `NotFound` with `status`, `captureTimestamp`, and `replayUrl`. Any other
   * 4xx but a 404, 408, 425, or 429 is Wayback refusing the request — a 403 is its answer
   * for a site excluded from the archive — and throws `NotFound` with `status` alone,
   * after one request. Redirects that reach no readable capture throw `NotFound` with
   * `deadEnd` (see `followReplay`), after one attempt. Otherwise a 5xx, 408, 425, or network
   * error other than a refused connection is retried, the chain starting again, and a 429 or a
   * timeout answered after one attempt, each as `ServiceUnavailable` (a 429 with a hint to
   * wait), which `ia_get_snapshot` remaps onto its declared `content_fetch_failed`; so is the
   * call's `deadline` running out, mid-request, mid-backoff, or before a request, its message
   * naming the deadline. A 404 and a caller cancellation propagate as the fetch threw them.
   * No error carries the replay's body.
   */
  async fetchContent(
    snapshotUrl: string,
    ctx: Context,
    deadline: CallDeadline,
    options: ReplayOptions = {},
  ): Promise<SnapshotContent> {
    const { asArchived = false, links = false } = options;
    const start = asArchived ? rawReplayUrl(snapshotUrl) : snapshotUrl;
    // The retry clock can expire before readPdfBytes rejects. Retain only the current attempt's headers.
    let download: { replayUrl: string; headers: Headers } | undefined;
    const readCapture = async (replay: ServedReplay | ArchivedRedirectReplay) => {
      if (!('response' in replay)) {
        const { replayUrl, status, target } = replay;
        const body: ReplayResult = {
          text: '',
          ...(target !== undefined && { redirectTarget: target }),
        };
        return {
          replayUrl,
          timestamp: captureTimestamp(replayUrl) ?? replay.captureTimestamp,
          status: String(status),
          redirects: [],
          body,
        };
      }
      const { response, replayUrl, redirects } = replay;
      const guessedCharset = response.headers.get('x-archive-guessed-charset');
      const timestamp =
        captureTimestamp(replayUrl) ??
        validMementoTimestamp(response.headers.get(MEMENTO_DATETIME));
      const capture = {
        replayUrl,
        timestamp,
        status: String(response.status),
        guessedCharset,
        redirects,
      };
      const mediaType = mediaTypeOf(response.headers.get('content-type'));
      const kind = bodyKind(mediaType);
      if (kind === 'html' || (kind === 'text' && asArchived)) {
        return {
          ...capture,
          body: await readReplay(
            response,
            kind === 'html',
            replayUrl,
            guessedCharset,
            options,
            deadline,
            ctx.signal,
          ),
        };
      }
      if (kind === 'pdf') {
        download = { replayUrl, headers: response.headers };
        const pdfBytes = await readPdfBytes(
          response,
          { mediaType: mediaType as string, replayUrl, redirects },
          deadline,
          ctx.signal,
        );
        return {
          ...capture,
          pdf: { bytes: pdfBytes, mediaType: mediaType as string },
        };
      }
      await response.body?.cancel();
      if (kind === 'other') {
        throw notFound(`The capture at ${replayUrl} is ${mediaType}, not text.`, {
          mediaType,
          replayUrl,
          ...(redirects.length > 0 && { redirects }),
        });
      }
      return capture;
    };
    const served = await this.attempts(ctx, deadline, ({ signal }) => {
      download = undefined;
      return this.followReplay(start, ctx, deadline, signal, { read: readCapture, asArchived });
    }).catch((err: unknown) => {
      if (download && deadline.isExpiry(err)) {
        throw pdfDownloadExpired(download.replayUrl, download.headers, deadline, err);
      }
      throw transportError(err, REPLAY.name, deadline, declaredReason(REPLAY, ctx));
    });
    const read =
      'body' in served
        ? { body: served.body, timestamp: undefined }
        : 'pdf' in served
          ? {
              body: await extractPdfSnapshot(
                served.pdf.bytes,
                {
                  mediaType: served.pdf.mediaType,
                  replayUrl: served.replayUrl,
                  redirects: served.redirects,
                },
                options,
                deadline,
                ctx.signal,
              ),
              timestamp: undefined,
            }
          : await this.readRawText(served.replayUrl, served.guessedCharset, ctx, deadline, options);

    return {
      ...read.body,
      replayUrl: served.replayUrl,
      timestamp: served.timestamp ?? read.timestamp,
      status: served.status,
      ...(served.redirects.length > 0 && { redirects: served.redirects }),
      ...(links && { links: read.body.links ?? [] }),
    };
  }

  /** Build the Wayback replay URL for a resolved timestamp+url. */
  buildReplayUrl(timestamp: string, url: string): string {
    return `${WAYBACK_FETCH_BASE}/${timestamp}/${url}`;
  }

  /**
   * A text capture's body as stored, from the `id_` form of `replayUrl`, under the same
   * retries as the replay request and within what remains of the call's `deadline`. The
   * `id_` response carries no guessed charset, so the one Wayback sent with the replay stands
   * in for it. Its redirects are followed as the replay's are. The replay already served this
   * capture, so an `id_` 4xx — a refusal, a 404, or an archived error page — or redirects that
   * reach no readable capture say nothing about the capture: each is `ServiceUnavailable`
   * marked `retryable: false`, with a hint naming the replay URL, never the `NotFound`
   * `ia_get_snapshot` reads as no capture.
   */
  private readRawText(
    replayUrl: string,
    guessedCharset: string | null,
    ctx: Context,
    deadline: CallDeadline,
    options: ReplayOptions,
  ): Promise<{ body: ReplayResult; timestamp?: string | undefined }> {
    const rawUrl = rawReplayUrl(replayUrl);
    const readText = async ({ response, replayUrl: rawServedUrl }: ServedReplay) => {
      const body = await readReplay(
        response,
        false,
        replayUrl,
        guessedCharset,
        options,
        deadline,
        ctx.signal,
      );
      const timestamp =
        captureTimestamp(rawServedUrl) ??
        validMementoTimestamp(response.headers.get(MEMENTO_DATETIME));
      return { body, ...(timestamp !== undefined && { timestamp }) };
    };
    return this.retry(REPLAY, ctx, deadline, ({ signal }) => {
      return this.followReplay(rawUrl, ctx, deadline, signal, { read: readText }).catch(
        (err: unknown) => {
          if (!(err instanceof McpError) || err.code !== JsonRpcErrorCode.NotFound) throw err;
          // A dead end's status is its chain's last answer, which a later hop may have given.
          throw serviceUnavailable(
            err.data?.deadEnd === undefined
              ? `The Wayback Machine replayed this capture but answered its unmodified form, ${rawUrl}, with HTTP ${err.data?.status ?? statusOf(err)}.`
              : `The Wayback Machine replayed this capture but the redirects of its unmodified form, ${rawUrl}, reached no readable capture.`,
            {
              retryable: false,
              recovery: {
                hint: `Wayback replayed this capture but refused its unmodified form, so a retry is unlikely to help; open ${replayUrl} to read the capture, or pick another one with ia_find_snapshots in history mode.`,
              },
            },
            { cause: err },
          );
        },
      );
    });
  }

  /**
   * The replay of `url` with its redirects followed here, not by the runtime's `fetch`, which
   * under Bun refuses a relative `Location` that embeds a scheme — the root-relative
   * `/web/<timestamp>/http://…` form Wayback writes for many archived redirects. Runs within
   * one retry attempt, so a retried attempt starts the chain again from `url`.
   *
   * Each 3xx's `Location` is resolved against the URL that answered it, and the next request
   * goes only to an http(s) URL on a `WAYBACK_HOSTS` host the chain has not requested, for at
   * most `MAX_REPLAY_REDIRECTS` redirects. Every URL the chain requests, compares, records, and
   * reports — `url` included — is the parsed form without its fragment, which is what a request
   * sends on either runtime. Each hop holds one slot through the body read and starts only
   * while the call `deadline` has time left, with the request timeout or what remains,
   * whichever is less. A 3xx carrying `Memento-Datetime` replays a capture that is itself an
   * archived redirect, and is recorded in `redirects`; one without it is Wayback's own
   * redirect to the nearest capture. With `asArchived`, an archived redirect is not followed
   * but returned as the capture the chain ended on, sending nothing more.
   *
   * A chain that cannot reach a readable capture throws `NotFound`, which the retry loop does
   * not retry, carrying `deadEnd`, the archived `redirects` passed, and the last answer's
   * `status` — so does a 404, a refusal, or an archived error page after an archived
   * redirect, which concerns its target rather than the URL requested. Every other failure
   * propagates as `fetchUpstream` threw it.
   */
  private async followReplay<T>(
    url: string,
    ctx: Context,
    deadline: CallDeadline,
    signal: AbortSignal,
    mode:
      | { read: (replay: ServedReplay) => Promise<T>; asArchived?: never }
      | {
          read: (replay: ServedReplay | ArchivedRedirectReplay) => Promise<T>;
          asArchived: boolean;
        },
  ): Promise<T> {
    const requested = new Set<string>();
    const redirects: ArchivedRedirect[] = [];
    let current = withoutFragment(new URL(url));
    for (let followed = 0; ; followed++) {
      requested.add(current);
      let redirect: ReplayRedirect;
      try {
        return await paceWayback('replay', deadline, signal, async () => {
          const response = await this.fetchUpstream(current, REPLAY, ctx, {
            signal,
            timeoutMs: deadline.nextTimeoutMs(),
            // readRawText omits asArchived. Its second request is always a text read.
            ...(mode.asArchived !== undefined && { pdfTimeoutMs: deadline.remainingMs() }),
            ...(mode.asArchived && { acceptArchivedError: true }),
          });
          return mode.read({ response, replayUrl: waybackUrl(current) ?? current, redirects });
        });
      } catch (err) {
        const answer = redirectOf(err);
        if (!answer) throw redirects.length > 0 ? targetFailure(err, redirects) : err;
        redirect = answer;
      }

      const { status, location, captureTimestamp: rawCaptureTs } = redirect;
      if (mode.asArchived && rawCaptureTs !== undefined) {
        const target = location === undefined ? undefined : locationTarget(location, current);
        return mode.read({
          replayUrl: waybackUrl(current) ?? current,
          status,
          target,
          captureTimestamp: valid14(rawCaptureTs),
        });
      }
      const archived = rawCaptureTs === undefined ? {} : { captureTimestamp: rawCaptureTs };
      if (location === undefined) {
        throw deadEnd(status, redirects, { kind: 'no_location', status, ...archived });
      }
      const hop = resolveWaybackLocation(location, current);
      if ('location' in hop) {
        throw deadEnd(status, redirects, {
          kind: 'bad_location',
          status,
          location: hop.location,
          ...archived,
        });
      }
      const { nextUrl } = hop;
      if (rawCaptureTs !== undefined) {
        const target = captureOf(nextUrl)?.original ?? nextUrl;
        redirects.push({ status, captureTimestamp: rawCaptureTs, target });
      }
      if (requested.has(nextUrl)) {
        throw deadEnd(status, redirects, { kind: 'loop', url: nextUrl });
      }
      if (followed === MAX_REPLAY_REDIRECTS) {
        throw deadEnd(status, redirects, { kind: 'too_many_redirects' });
      }
      deadline.assertTimeLeft();
      current = nextUrl;
    }
  }

  /**
   * One attempt at the Availability API's closest capture, sent under `limits` — the retry
   * loop's signal, which the call deadline and the caller's cancellation abort, and the
   * request timeout or what remains of the deadline. Undefined when the API names no capture
   * on web.archive.org; the declared `availability_unavailable` failure, returned for the CDX
   * fallback to stand in for, when it answers with an `error` in place of a capture.
   */
  private async queryAvailability(
    { url, timestamp }: ClosestLookup,
    limits: RequestLimits,
    ctx: Context,
  ): Promise<ClosestSnapshot | McpError | undefined> {
    // Without a timestamp the API answers with the latest capture; a blank one draws HTTP 500.
    const params = new URLSearchParams({ url, ...(timestamp !== undefined && { timestamp }) });
    const response = await this.fetchUpstream(
      `${AVAILABILITY_BASE}?${params}`,
      AVAILABILITY_API,
      ctx,
      { ...limits, target: url },
    );
    const raw = await readJson(response, AVAILABILITY_API, ctx);
    if (!isRecord(raw)) return;
    const snapshots = raw.archived_snapshots;
    const closest = isRecord(snapshots) ? snapshots.closest : undefined;
    if (
      isRecord(closest) &&
      closest.available !== false &&
      typeof closest.url === 'string' &&
      typeof closest.timestamp === 'string' &&
      /^\d{14}$/.test(closest.timestamp)
    ) {
      const snapshotUrl = waybackUrl(closest.url);
      if (snapshotUrl && captureOf(snapshotUrl)?.digits === closest.timestamp) {
        return {
          snapshotUrl,
          timestamp: closest.timestamp,
          ...(typeof closest.status === 'string' &&
            closest.status.trim() && { status: closest.status }),
        };
      }
    }
    /**
     * An HTTP 200 whose body carries an `error` — the API's own lookup timing out, as
     * `{"code": "timeout"}` — is a failed answer, not an empty one. It is returned rather
     * than thrown, so the retry loop leaves it alone: a lookup the API could not finish in
     * its own time is what the CDX fallback's longer ceiling is for.
     */
    if (raw?.error == null) return;
    const code = isRecord(raw.error) ? raw.error.code : undefined;
    return serviceUnavailable(
      `${AVAILABILITY_API.name} answered with an error${code === 'timeout' ? ' (its own lookup timed out)' : ''} in place of a capture.`,
      declaredReason(AVAILABILITY_API, ctx),
    );
  }

  /**
   * The CDX fallback, after an empty Availability answer or a `failure`: one attempt, no
   * retries, under `CDX_FALLBACK_CEILING_MS`, the request timeout, or what remains of the
   * call deadline, whichever is least. With 1 ms or less remaining it sends nothing, since
   * the request could only time out — unless the caller has already left, when the fetch
   * fails at once as the cancellation it is. Any upstream failure or timeout becomes
   * `lookupFailed`'s declared failure, never a miss: a timeout, a network error, or a
   * redirect chain `fetchWithTimeout` refused to follow is first named by what CDX did
   * (`unansweredRequestError`), a timeout by the limit the attempt was sent under, while the
   * call deadline running out stays for `lookupFailed` to name. A URL the Wayback Machine
   * does not serve and a caller cancellation pass through untouched.
   */
  private async closestFromCdx(
    lookup: ClosestLookup,
    ctx: Context,
    failure?: McpError,
  ): Promise<ClosestSnapshot | undefined> {
    try {
      lookup.deadline.assertTimeLeft();
    } catch {
      throw this.lookupFailed(lookup, failure);
    }
    const timeoutMs = Math.min(CDX_FALLBACK_CEILING_MS, lookup.deadline.nextTimeoutMs());
    try {
      return await this.queryCdxClosest(lookup, timeoutMs, ctx);
    } catch (err) {
      if (
        !(err instanceof McpError) ||
        ctx.signal.aborted ||
        err.code === JsonRpcErrorCode.RequestCancelled ||
        err.data?.reason === 'wayback_busy' ||
        err.data?.reason === 'no_snapshot_available'
      ) {
        throw err;
      }
      const answer = lookup.deadline.isExpiry(err)
        ? err
        : unansweredRequestError(err, CDX_API.name, timeoutMs, declaredReason(CDX_API, ctx));
      throw this.lookupFailed(lookup, failure, answer);
    }
  }

  /**
   * A closest-capture lookup whose CDX fallback did not answer — `fallbackErr` when it
   * failed, none when no time remained to send it — as its callers' declared reason. After
   * an empty Availability answer that is `cdx_unavailable`. After a `failure` it stays
   * `availability_unavailable`, keeping that answer's status and attempts, and names the
   * lookup rather than either API. The hint names the route that needs no lookup, after the
   * wait the first rate-limited answer asked for, and promises no retry only when every
   * answer refused the request outright.
   */
  private lookupFailed(
    { url, timestamp, deadline }: ClosestLookup,
    failure?: McpError,
    fallbackErr?: McpError,
  ): McpError {
    const answers = [failure, fallbackErr].filter((err) => err !== undefined);
    const limited = answers.find((err) => err.data?.status === 429);
    const { retryAfter } =
      (limited ?? answers.find((err) => err.data?.retryAfter !== undefined))?.data ?? {};
    const refused = answers.length > 0 && answers.every((err) => err.data?.retryable === false);
    const nearby = nearbyCaptures(timestamp);
    const hint = limited
      ? `The Wayback Machine is rate-limiting the closest-capture lookup; ${waitPhrase(retryAfter)}, then ${nearby}.`
      : refused
        ? `A retry will not help; ${nearby}.`
        : `Retry later, or ${nearby}.`;
    // The CDX check went unsent, was cut off by the call deadline, or failed on its own.
    const within = `within the ${deadline.budgetSeconds} s call deadline.`;
    const cutOff = fallbackErr !== undefined && deadline.isExpiry(fallbackErr);
    const afterFailure =
      fallbackErr === undefined
        ? `No time remained for the CDX closest-capture check ${within}`
        : cutOff
          ? `The CDX closest-capture check it fell back to did not finish ${within}`
          : `The CDX closest-capture check it fell back to did not complete either: ${fallbackErr.message}`;
    const afterEmpty =
      fallbackErr === undefined
        ? `no time remained for the CDX closest-capture check ${within}`
        : cutOff
          ? `the CDX closest-capture check did not finish ${within}`
          : `the CDX closest-capture check did not complete: ${fallbackErr.message}`;
    const message = failure
      ? `The closest-capture lookup for ${url}${near(timestamp)} did not complete: ${failure.message} ${afterFailure}`
      : `The Availability API found no capture of ${url}${near(timestamp)}, and ${afterEmpty}`;
    const { status, retryAttempts } = failure?.data ?? {};
    return serviceUnavailable(
      message,
      {
        reason: failure ? 'availability_unavailable' : 'cdx_unavailable',
        ...(status !== undefined && { status }),
        ...(retryAttempts !== undefined && { retryAttempts }),
        ...(retryAfter !== undefined && { retryAfter }),
        ...(refused && { retryable: false }),
        recovery: { hint },
      },
      { cause: fallbackErr ?? failure },
    );
  }

  /**
   * An Availability failure the CDX fallback does not stand in for, as callers see it: the
   * call deadline expiring mid-request, mid-backoff, or before a request, which leaves the
   * fallback no time, or a timeout, a network error, or a refused redirect chain under the
   * declared reason (`transportError`). A refusal, a URL the Wayback Machine does not serve,
   * and a cancellation leave as thrown — a refusal that completed as the deadline ran out
   * included.
   */
  private availabilityError(
    err: unknown,
    { url, timestamp, deadline }: ClosestLookup,
    ctx: Context,
  ): unknown {
    const mapped = transportError(
      err,
      AVAILABILITY_API.name,
      deadline,
      declaredReason(AVAILABILITY_API, ctx),
    );
    if (!deadline.isExpiry(err) || mapped === (err as McpError).cause) return mapped;
    const { retryAttempts } = (err as McpError).data ?? {};
    return serviceUnavailable(
      `The closest-capture lookup for ${url}${near(timestamp)} did not finish within the ${deadline.budgetSeconds} s call deadline: the Availability API did not answer in time.`,
      {
        reason: AVAILABILITY_API.reason,
        ...(retryAttempts !== undefined && { retryAttempts }),
        recovery: { hint: `Retry later, or ${nearbyCaptures(timestamp)}.` },
      },
      { cause: err },
    );
  }

  /**
   * The capture CDX ranks nearest `timestamp`, preferring a 200 within the first rows, in one
   * request on the caller's signal under `timeoutMs`, the fallback's limit. CDX reads a blank
   * `closest` as the latest capture.
   */
  private async queryCdxClosest(
    { url, timestamp, deadline }: ClosestLookup,
    timeoutMs: number,
    ctx: Context,
  ): Promise<ClosestSnapshot | undefined> {
    const { records } = await this.queryCdx(
      new URLSearchParams({
        url,
        closest: timestamp ?? '',
        sort: 'closest',
        limit: String(CDX_CLOSEST_WINDOW),
        output: 'json',
        fl: 'timestamp,original,statuscode,digest',
      }),
      ctx,
      deadline,
      ctx.signal,
      timeoutMs,
    );

    const capture = pickCdxClosest(records);
    if (!capture) return;
    return {
      snapshotUrl: this.buildReplayUrl(capture.timestamp, capture.original),
      timestamp: capture.timestamp,
      ...(capture.statuscode && { status: capture.statuscode }),
    };
  }

  /**
   * Rows of a CDX JSON query, empty only when CDX listed none. Throws `cdx_unavailable` on a
   * 5xx, a 429, another 4xx, an HTML page, unparseable text, or JSON that is not a list of
   * rows of strings with usable capture identities, and `no_snapshot_available` on a `NOT_SERVED` status.
   */
  private async queryCdx(
    params: URLSearchParams,
    ctx: Context,
    deadline: CallDeadline,
    signal: AbortSignal,
    ceilingMs?: number,
    optional = false,
  ): Promise<CdxHistoryResult> {
    // URLSearchParams leaves `*` unencoded; CDX serves `%2A` reliably while literal `*` frequently stalls or 503s.
    const serialized = params.toString().replaceAll('*', '%2A');
    const end = ceilingMs === undefined ? undefined : Date.now() + ceilingMs;
    const remainingMs =
      end === undefined
        ? deadline.remainingMs
        : () => Math.min(end - Date.now(), deadline.remainingMs());
    let current = `${CDX_BASE}?${serialized}`;
    let rows: unknown;
    for (let hops = 0; ; hops++) {
      try {
        rows = await paceWayback(
          'cdx',
          deadline,
          signal,
          async () => {
            const response = await this.fetchUpstream(current, CDX_API, ctx, {
              signal,
              timeoutMs: remainingMs(),
              target: params.get('url') ?? '',
            });
            return readJson(response, CDX_API, ctx);
          },
          remainingMs,
          optional ? { optional: true } : undefined,
        );
        break;
      } catch (error) {
        const redirect = redirectOf(error);
        if (!redirect?.location) throw error;
        // Preserve the framework's 127-hop ceiling while charging each send separately.
        if (hops === 127)
          throw validationError('Too many CDX redirects.', {
            reason: 'too_many_redirects',
            maxRedirects: 127,
          });
        const next = URL.parse(redirect.location, current);
        if (!next || !HTTP_PROTOCOLS.has(next.protocol))
          throw validationError('Invalid CDX redirect.', { reason: 'invalid_url' });
        if (next.origin !== new URL(CDX_BASE).origin || next.username || next.password) {
          throw serviceUnavailable('CDX API redirected outside its origin.', {
            ...declaredReason(CDX_API, ctx),
            retryable: false,
          });
        }
        current = withoutFragment(next);
      }
    }
    if (
      !Array.isArray(rows) ||
      !rows.every(
        (row): row is string[] =>
          Array.isArray(row) && row.every((cell) => typeof cell === 'string'),
      )
    ) {
      throw serviceUnavailable(
        `${CDX_API.name} returned JSON that is not a list of rows.`,
        declaredReason(CDX_API, ctx),
      );
    }
    const page = readCdxPage(rows, params);
    if (!page) {
      throw serviceUnavailable(
        `${CDX_API.name} returned an unreadable listing. Each capture needs a 14-digit timestamp and a nonblank original URL.`,
        declaredReason(CDX_API, ctx),
      );
    }
    return page;
  }

  /**
   * `fetchWithTimeout` for lookups or `fetchReplay` for replays, with
   * an upstream 5xx, 408, 425, or 429 rethrown as `api`'s declared
   * reason. It runs inside the caller's retry closure. A 5xx, 408, or 425 keeps the fields
   * the retry loop reads (`retryAfter`, `retryable`) and is retried like a 5xx, so the error
   * surfacing after the last attempt carries the reason and its recovery hint.
   * A 429 carries a hint to wait and is answered after one request by the retry predicate —
   * the upstream asked the client to slow down. A replay request is sent with
   * `redirect: 'manual'`, capturing `Memento-Datetime` and `Location` on a non-2xx: its 3xx
   * propagates untouched, for `followReplay` to follow, and a replay non-2xx carrying
   * `Memento-Datetime` is an archived error page — returned directly on 400–599 when
   * `acceptArchivedError` is true, otherwise thrown as `NotFound`. Any other replay 4xx
   * except a 404 is `replayRefusal`; any other lookup 4xx is `lookupRefusal`, about the
   * looked-up `target` URL. Every other failure, timeouts and caller cancellation included,
   * propagates untouched. A `NOT_SERVED` status, a replay 404, and a replay redirect are
   * expected answers, so the fetch logs them at debug rather than error.
   */
  private async fetchUpstream(
    url: string,
    api: UpstreamApi,
    ctx: Context,
    {
      timeoutMs,
      signal,
      target = url,
      method,
      pdfTimeoutMs,
      acceptArchivedError = false,
      discardBody = false,
    }: RequestLimits & {
      acceptArchivedError?: boolean;
      discardBody?: boolean;
      method?: 'GET' | 'HEAD';
      pdfTimeoutMs?: number;
      target?: string;
    },
  ): Promise<Response> {
    try {
      return api === REPLAY
        ? await this.fetchReplay(url, ctx, {
            timeoutMs,
            signal,
            method: method ?? 'GET',
            pdfTimeoutMs,
            acceptArchivedError,
            discardBody,
          })
        : await fetchWithTimeout(url, timeoutMs, ctx, {
            headers: this.headers,
            signal,
            expectedStatuses: [...NOT_SERVED],
            ...(api === CDX_API && { redirect: 'manual', errorHeaders: ['location'] }),
          });
    } catch (err) {
      const status = statusOf(err);
      if (status === undefined || (api === REPLAY && REDIRECT_STATUSES.has(status))) throw err;
      if (api === CDX_API && status !== 300 && redirectOf(err)?.location) throw err;
      const archived =
        api === REPLAY
          ? archivedCaptureError(err as McpError, status, waybackUrl(url) ?? url)
          : undefined;
      if (archived) throw archived;
      if (status === 429) throw rateLimitError(err, api.name, `The ${api.name}`, api.reason);
      if (status < 500 && !TRANSIENT_4XX.has(status)) {
        if (api !== REPLAY) throw lookupRefusal(err as McpError, status, api, target);
        throw status !== 404 ? replayRefusal(err as McpError, status) : err;
      }
      const { retryAfter, retryable } = (err as McpError).data ?? {};
      throw serviceUnavailable(
        `${api.name} returned HTTP ${status}.`,
        {
          ...declaredReason(api, ctx),
          status,
          ...(retryAfter !== undefined && { retryAfter }),
          ...(retryable !== undefined && { retryable }),
        },
        { cause: err },
      );
    }
  }

  /**
   * Ordinary replays keep the framework's compressed-body checks. The service timer bounds
   * headers and non-PDF bodies, while the framework timer bounds the entire exchange.
   * Direct `fetch` handles closest-mode probes (which discard bodies) and `asArchived` replays (which return
   * 400–599 responses carrying `Memento-Datetime` without throwing). Preserves `User-Agent`,
   * `redirect: 'manual'`, an `AbortController` + `unref?.()` `setTimeout` composed with `signal`
   * via `AbortSignal.any` (avoiding `AbortSignal.timeout()` for Bun stdio compatibility), a
   * `ReadableStream` passthrough keeping the timeout armed across returned non-null bodies
   * (skipping `204`, `205`, `304`), `fetchWithTimeout`'s exact `errorSource` tags, and
   * `httpErrorFromResponse` classification with unread body cancellation on every rejected non-2xx.
   */
  private async fetchReplay(
    url: string,
    ctx: Context,
    {
      timeoutMs,
      signal,
      method,
      pdfTimeoutMs,
      acceptArchivedError,
      discardBody,
    }: RequestLimits & {
      acceptArchivedError: boolean;
      discardBody: boolean;
      method: 'GET' | 'HEAD';
      pdfTimeoutMs: number | undefined;
    },
  ): Promise<Response> {
    const redacted = redactUrl(url);
    const operation = `fetch ${method} ${redacted}`;
    const controller = new AbortController();
    const timeoutReason = new DOMException(
      `${operation} timed out after ${timeoutMs}ms.`,
      'TimeoutError',
    );
    const timeoutId = setTimeout(() => controller.abort(timeoutReason), timeoutMs);
    const fetchSignal = AbortSignal.any([controller.signal, signal]);

    const timeoutFailure = () => {
      logger.info(
        `${operation} timed out after ${timeoutMs}ms.`,
        withExtra(ctx, { errorSource: 'FetchTimeout' }),
      );
      return timeout(`${operation} timed out.`, { errorSource: 'FetchTimeout' });
    };
    const abortedFailure = () => {
      const reason: unknown = signal.reason;
      if (
        typeof reason === 'object' &&
        reason !== null &&
        readStringField(reason, 'name') === 'TimeoutError'
      ) {
        const reasonMessage = readStringField(reason, 'message')?.trim();
        const message = reasonMessage
          ? `${operation}: ${reasonMessage.replace(EMBEDDED_URL, redactUrl)}`
          : `${operation} timed out.`;
        logger.info(message, withExtra(ctx, { errorSource: 'FetchSignalTimeout' }));
        return timeout(message, { errorSource: 'FetchSignalTimeout' });
      }
      logger.info(
        `${operation} aborted by caller.`,
        withExtra(ctx, { errorSource: 'FetchAborted' }),
      );
      return requestCancelled(`${operation} was aborted.`, { errorSource: 'FetchAborted' });
    };
    const networkFailure = (error: unknown) => {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const errorMessage = rawMessage.replace(EMBEDDED_URL, redactUrl);
      const cause =
        error instanceof Error && !(error instanceof McpError)
          ? withRedactedMessage(error, errorMessage)
          : error;
      const originalErrorName = error instanceof Error ? error.name : 'UnknownError';
      logger.info(
        `Network error during ${operation}: ${errorMessage}`,
        withExtra(ctx, { originalErrorName, errorSource: 'FetchNetworkError' }),
      );
      if (error instanceof McpError) return error;
      return serviceUnavailable(
        `Network error during ${operation}: ${errorMessage}`,
        { originalErrorName, errorSource: 'FetchNetworkErrorWrapper' },
        cause instanceof Error ? { cause } : undefined,
      );
    };

    let deadlineFollowsBody = false;
    let responseFailure: McpError | undefined;
    const classify = (error: unknown): McpError => {
      if (error instanceof McpError && !controller.signal.aborted) return error;
      if (fetchSignal.aborted) {
        return fetchSignal.reason === timeoutReason ? timeoutFailure() : abortedFailure();
      }
      return networkFailure(error);
    };
    const started = performance.now();
    const direct = acceptArchivedError || discardBody;
    let statusCode: number | undefined;
    try {
      const init = {
        method,
        headers: this.headers,
        redirect: 'manual' as const,
        signal: fetchSignal,
      };
      const response = direct
        ? await fetch(url, init)
        : await fetchWithTimeout(url, pdfTimeoutMs ?? timeoutMs, ctx, {
            ...init,
            expectedStatuses: REPLAY_EXPECTED_STATUSES,
            errorHeaders: [MEMENTO_DATETIME, 'location'],
          });
      const { status } = response;
      statusCode = status;
      const isArchivedError =
        acceptArchivedError &&
        status >= 400 &&
        status <= 599 &&
        response.headers.has(MEMENTO_DATETIME);
      if (!response.ok && !isArchivedError) {
        await response.body?.cancel().catch(() => undefined);
        if (fetchSignal.aborted && fetchSignal.reason !== timeoutReason) {
          responseFailure = abortedFailure();
          throw responseFailure;
        }
        const logMessage = `Fetch failed for ${redacted} with status ${status}.`;
        const logPayload = withExtra(ctx, { statusCode: status, errorSource: 'FetchHttpError' });
        if (REPLAY_EXPECTED_STATUS_SET.has(status)) logger.debug(logMessage, logPayload);
        else logger.error(logMessage, logPayload);
        responseFailure = await httpErrorFromResponse(response, {
          service: REPLAY.name,
          captureBody: false,
          errorHeaders: [MEMENTO_DATETIME, 'location'],
          data: { errorSource: 'FetchHttpError' },
        });
        throw responseFailure;
      }
      if (direct) logger.debug(`Successfully fetched ${redacted}. Status: ${status}`, ctx);
      if (discardBody) {
        await response.body?.cancel().catch(() => undefined);
        if (fetchSignal.aborted && fetchSignal.reason !== timeoutReason) {
          responseFailure = abortedFailure();
          throw responseFailure;
        }
        return response;
      }
      if (!response.body || NULL_BODY_STATUS.has(status)) return response;
      // Only a confirmed PDF can outlive the request timer.
      if (
        pdfTimeoutMs !== undefined &&
        bodyKind(mediaTypeOf(response.headers.get('content-type'))) === 'pdf'
      ) {
        return response;
      }
      deadlineFollowsBody = true;
      timeoutId.unref?.();
      return withBodyDeadline(response, response.body, {
        settle: () => clearTimeout(timeoutId),
        classify,
      });
    } catch (error) {
      if (responseFailure && error === responseFailure) throw error;
      throw classify(error);
    } finally {
      if (!deadlineFollowsBody) clearTimeout(timeoutId);
      if (direct) {
        replayDuration.record((performance.now() - started) / 1000, {
          'http.request.method': method,
          'server.address': new URL(url).hostname,
          ...(statusCode && { 'http.response.status_code': statusCode }),
        });
      }
    }
  }

  /**
   * Run `fn` under `attempts`. A timeout, a network error once its retries are spent, a
   * redirect chain `fetchWithTimeout` refused to follow, or the call `deadline` running out
   * surfaces as `api`'s declared reason (`transportError`); everything else leaves as it was
   * thrown.
   */
  private retry<T>(
    api: UpstreamApi,
    ctx: Context,
    deadline: CallDeadline,
    fn: (limits: RequestLimits) => Promise<T>,
  ): Promise<T> {
    return this.attempts(ctx, deadline, fn).catch((err: unknown) => {
      throw transportError(err, api.name, deadline, declaredReason(api, ctx));
    });
  }

  /**
   * Run `fn` under the framework retry loop for what remains of the call's `deadline`, every
   * attempt, backoff, and honored `Retry-After` included. An attempt is sent only while more
   * than 1 ms remains, with the request timeout or what remains, whichever is less, and the
   * loop's signal, which the deadline and the caller's cancellation abort; the loop itself
   * takes only the caller's signal, so it tells the two apart. A timeout, 429 or
   * `wayback_busy` ends the loop. Failures leave as thrown. No `operation` label is passed:
   * `withRetry` copies it into an exhausted error's `data`, which reaches the caller.
   */
  private attempts<T>(
    ctx: Context,
    deadline: CallDeadline,
    fn: (limits: RequestLimits) => Promise<T>,
  ): Promise<T> {
    return withRetry(
      ({ signal }) => {
        deadline.assertTimeLeft();
        return fn({ signal, timeoutMs: deadline.nextTimeoutMs() });
      },
      {
        context: ctx,
        baseDelayMs: 1_000,
        signal: ctx.signal,
        deadlineMs: deadline.remainingMs(),
        isTransient: (error) =>
          !(error instanceof McpError && error.data?.reason === 'wayback_busy') &&
          isRetriedFailure(error),
      },
    );
  }
}

/**
 * Whether a closest-mode replay probe failure falls back to the Availability API / CDX lookup:
 * 408, 425, 429, or 5xx without `Memento-Datetime`, a request timeout or network error, or
 * `wayback_busy` (active pause, connection refusal, or immediate `queue_full` / `wait_projected`
 * shed) while more than 2 ms remain in the call deadline. Never a caller cancellation, a
 * caller-side deadline (`FetchSignalTimeout`), a call-deadline expiry (handled before calling
 * this helper), a `wait_elapsed` queue shed (leaving ≤ 2 ms), or a `NotFound` answer (404,
 * 403/410/451, other 4xx, dead end).
 */
function shouldFallbackFromReplay(err: unknown, ctx: Context, deadline: CallDeadline): boolean {
  if (ctx.signal.aborted) return false;
  if (transportFailure(err) !== undefined) return true;
  if (!(err instanceof McpError)) return false;
  if (err.code === JsonRpcErrorCode.RateLimited && err.data?.reason === 'wayback_busy') {
    const shedKind = err.cause instanceof McpError ? err.cause.data?.shedKind : undefined;
    return shedKind !== 'wait_elapsed' && deadline.remainingMs() > 2;
  }
  if (err.code !== JsonRpcErrorCode.ServiceUnavailable) return false;
  const status = err.data?.status;
  return typeof status === 'number' && (status >= 500 || TRANSIENT_4XX.has(status));
}

/**
 * Resolve a replay redirect's `Location` against `current`. Returns `{ nextUrl }` (fragment
 * dropped) only when it is an http(s) URL on a `WAYBACK_HOSTS` host; otherwise `{ location }`
 * for the dead-end message.
 */
function resolveWaybackLocation(
  location: string,
  current: string,
): { nextUrl: string } | { location: string } {
  const next = URL.parse(location, current);
  if (!next || !HTTP_PROTOCOLS.has(next.protocol) || !WAYBACK_HOSTS.has(next.hostname)) {
    return { location: next?.href ?? location };
  }
  return { nextUrl: withoutFragment(next) };
}

/** Names a URL by origin only for logs and error messages, matching `fetchWithTimeout`. */
function redactUrl(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return '[unparseable URL]';
  return `${parsed.origin}${parsed.pathname === '/' ? '' : '/…'}${parsed.search ? '?…' : ''}`;
}

/** Reads a string property safely from an untrusted abort reason whose getter may throw. */
function readStringField(obj: object, key: string): string | undefined {
  try {
    const value = (obj as Record<string, unknown>)[key];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return;
  }
}

/** Replaces `error.message` with `message`, preserving identity and `code` where writable. */
function withRedactedMessage(error: Error, message: string): Error {
  if (error.message === message) return error;
  try {
    error.message = message;
  } catch {
    // A read-only `message` throws; the stand-in below takes over.
  }
  if (error.message === message) return error;
  const standIn = new Error(
    message,
    error.cause === undefined ? undefined : { cause: error.cause },
  );
  standIn.name = error.name;
  const { code } = error as { code?: unknown };
  return typeof code === 'string' ? Object.assign(standIn, { code }) : standIn;
}

/**
 * Re-wraps a returned `Response` so the per-request timeout stays armed across body reading
 * and disarms only when the body closes, errors, or is cancelled, mirroring `fetchWithTimeout`.
 */
function withBodyDeadline(
  response: Response,
  body: ReadableStream<Uint8Array>,
  deadline: { settle: () => void; classify: (error: unknown) => McpError },
): Response {
  const source = body.getReader();
  let cancelled = false;
  // The framework stream already buffers a chunk. Pull only on demand to keep the same
  // read-ahead bound when the caller discards a body or stops at a page boundary.
  const monitored = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await source.read();
          if (cancelled) return;
          if (done) {
            deadline.settle();
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (error) {
          if (cancelled) return;
          deadline.settle();
          controller.error(deadline.classify(error));
        }
      },
      cancel(reason) {
        cancelled = true;
        deadline.settle();
        return source.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  const wrapped = new Response(monitored, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  Object.defineProperty(wrapped, 'url', { value: response.url, configurable: true });
  Object.defineProperty(wrapped, 'redirected', { value: response.redirected, configurable: true });
  Object.defineProperty(wrapped, 'type', { value: response.type, configurable: true });
  return wrapped;
}

/**
 * The failed Availability answer the CDX closest query stands in for: a 429, a 5xx, 408, or
 * 425 after its retries, or an HTML page or unparseable body — including one the call
 * deadline overtook before the retry loop could report it. Before `transportError` maps
 * them, the only other Availability failures declared `availability_unavailable` are 4xx
 * refusals; a timeout, a network error, a URL the Wayback Machine does not serve, and a
 * cancellation carry no such reason. Undefined for all of those, and once the caller left.
 */
function failedAnswer(
  err: unknown,
  { deadline }: ClosestLookup,
  ctx: Context,
): McpError | undefined {
  if (ctx.signal.aborted) return;
  const answer = deadline.isExpiry(err) ? (err as McpError).cause : err;
  if (!(answer instanceof McpError) || answer.data?.reason !== AVAILABILITY_API.reason) return;
  const status = answer.data?.status;
  const refusal = typeof status === 'number' && status < 500 && !TRANSIENT_4XX.has(status);
  return refusal ? undefined : answer;
}

/**
 * A lookup API's JSON body. An HTML page or unparseable text — what the Wayback APIs
 * serve when overloaded — throws `api`'s declared reason as `ServiceUnavailable`, which
 * the retry loop retries like a 5xx.
 */
async function readJson(response: Response, api: UpstreamApi, ctx: Context): Promise<unknown> {
  const text = await response.text().catch((err: unknown) => {
    throw bodyReadError(err, api.name);
  });
  if (isHtmlPage(text)) {
    throw serviceUnavailable(
      `${api.name} returned HTML — likely overloaded.`,
      declaredReason(api, ctx),
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw serviceUnavailable(
      `${api.name} returned unparseable response.`,
      declaredReason(api, ctx),
    );
  }
}

/** `api`'s declared reason with the calling tool's recovery hint, as error `data` fields. */
function declaredReason(api: UpstreamApi, ctx: Context): Record<string, unknown> {
  return api.reason ? { reason: api.reason, ...ctx.recoveryFor(api.reason) } : {};
}

/**
 * A replay non-2xx carrying `Memento-Datetime` — Wayback replaying the error page the site
 * returned when it was captured — as a `NotFound` the retry loop does not retry, naming the
 * archived status, the capture's 14-digit timestamp, and its normalized `replayUrl`. Undefined
 * for any other failure.
 */
function archivedCaptureError(
  err: McpError,
  status: number,
  replayUrl: string,
): McpError | undefined {
  const headers = err.data?.headers as Record<string, string> | undefined;
  const datetime = headers?.[MEMENTO_DATETIME];
  if (typeof datetime !== 'string') return;
  const timestamp = mementoTimestamp(datetime);
  return notFound(
    `The capture at ${timestamp} is an archived HTTP ${status} page.`,
    { status, captureTimestamp: timestamp, replayUrl },
    { cause: err },
  );
}

/** `value` when it is strictly 14 ASCII digits, else undefined. */
function valid14(value: string): string | undefined {
  return /^\d{14}$/.test(value) ? value : undefined;
}

/** The 14-digit UTC timestamp of `datetime` when it parses as a valid HTTP date with a 4-digit year, else undefined. */
function validMementoTimestamp(datetime: string | null): string | undefined {
  if (datetime === null) return;
  const captured = Date.parse(datetime);
  if (Number.isNaN(captured)) return;
  const iso = new Date(captured).toISOString();
  return /^\d{4}-/.test(iso) ? iso.replace(/\D/g, '').slice(0, 14) : undefined;
}

/** The 14-digit timestamp a `Memento-Datetime` names, or the header as sent when it is not an HTTP date. */
function mementoTimestamp(datetime: string): string {
  return validMementoTimestamp(datetime) ?? datetime;
}

/** The redirect a replay failure is, when `fetchUpstream` passed on a 3xx; undefined for any other failure. */
function redirectOf(err: unknown): ReplayRedirect | undefined {
  const status = statusOf(err);
  if (status === undefined || !REDIRECT_STATUSES.has(status)) return;
  const headers = (err as McpError).data?.headers as Record<string, string> | undefined;
  const datetime = headers?.[MEMENTO_DATETIME];
  return {
    status,
    location: headers?.location,
    captureTimestamp: datetime === undefined ? undefined : mementoTimestamp(datetime),
  };
}

/**
 * A replay chain that reached no readable capture, as a `NotFound` the retry loop does not
 * retry: the last answer's `status`, the archived `redirects` passed, and how it ended.
 */
function deadEnd(
  status: number,
  redirects: ArchivedRedirect[],
  end: RedirectDeadEnd,
  cause?: unknown,
): McpError {
  return notFound(
    `The replay's redirects reached no readable capture (${end.kind}).`,
    { status, redirects, deadEnd: end },
    cause === undefined ? undefined : { cause },
  );
}

/**
 * A request for an archived redirect's target that failed as `NotFound` — replay returned
 * a 404 with no `Memento-Datetime`, the target's capture is an archived error
 * page, or Wayback refused the replay — as the dead end it is. Any other failure is returned
 * as it is.
 */
function targetFailure(err: unknown, redirects: ArchivedRedirect[]): unknown {
  if (!(err instanceof McpError) || err.code !== JsonRpcErrorCode.NotFound) return err;
  const { status, captureTimestamp, replayUrl } = err.data ?? {};
  if (typeof status !== 'number') return err;
  const end: RedirectDeadEnd =
    typeof captureTimestamp === 'string'
      ? {
          kind: 'archived_error',
          status,
          captureTimestamp,
          ...(typeof replayUrl === 'string' && { replayUrl }),
        }
      : status === 404
        ? { kind: 'replay_missing' }
        : { kind: 'refused', status };
  return deadEnd(status, redirects, end, err);
}

/**
 * A replay 4xx without `Memento-Datetime` — Wayback refusing the request rather than
 * replaying a capture, as with the 403 it answers for a site excluded from the archive —
 * as a `NotFound` the retry loop does not retry, carrying the status and never the
 * playback page Wayback sent as its body.
 */
function replayRefusal(err: McpError, status: number): McpError {
  return notFound(
    `The Wayback Machine answered the replay request with HTTP ${status} and no capture.`,
    { status },
    { cause: err },
  );
}

/**
 * A lookup API 4xx (not a 408, 425, or 429) about `target`, never carrying the upstream
 * body, and answered after one request. A `NOT_SERVED` status is the Wayback Machine
 * declining the URL itself, thrown as the declared `no_snapshot_available` with a hint that
 * no timestamp or retry helps. Any other is `api`'s declared reason marked
 * `retryable: false`, with a hint naming what the caller can check.
 */
function lookupRefusal(err: McpError, status: number, api: UpstreamApi, target: string): McpError {
  if (NOT_SERVED.has(status)) {
    return notFound(
      notServedMessage(target, status),
      { reason: 'no_snapshot_available', status, recovery: { hint: NOT_SERVED_HINT } },
      { cause: err },
    );
  }
  return serviceUnavailable(
    `${api.name} returned HTTP ${status}.`,
    {
      ...(api.reason && { reason: api.reason }),
      status,
      retryable: false,
      recovery: {
        hint: `The ${api.name} refused this request with HTTP ${status}, so repeating it unchanged will not help; ${api.refusalCheck}.`,
      },
    },
    { cause: err },
  );
}

/** `url` as a request sends it: serialized without its fragment, `#` included. */
function withoutFragment(url: URL): string {
  const sent = new URL(url);
  sent.hash = '';
  return sent.href;
}

/**
 * An http(s) URL on a `WAYBACK_HOSTS` host in its `https://web.archive.org` form, the rest of
 * it kept as written; undefined for any other URL. Every replay URL the service reports or
 * builds on takes this form, so `captureTimestamp` and `rawReplayUrl` read it.
 */
function waybackUrl(url: string): string | undefined {
  const scheme = /^https?:\/\//i.exec(url)?.[0];
  if (!scheme) return;
  const slash = url.indexOf('/', scheme.length);
  if (slash < 0 || !WAYBACK_HOSTS.has(url.slice(scheme.length, slash).toLowerCase())) return;
  return `${WAYBACK_ORIGIN}${url.slice(slash)}`;
}

/** A replay URL's `web/<timestamp><modifier>/` prefix, capturing strictly 14 digits. */
const REPLAY_PREFIX = /^https:\/\/web\.archive\.org\/web\/(\d{14})(?:[a-z]{2}_)?\//;

/** A replay URL's `web/<timestamp><modifier>/` prefix for `rawReplayUrl`, accepting 1–14 digits. */
const RAW_REPLAY_PREFIX = /^https:\/\/web\.archive\.org\/web\/(\d{1,14})(?:[a-z]{2}_)?\//;

/** The 14-digit capture timestamp in a Wayback replay URL. */
function captureTimestamp(replayUrl: string): string | undefined {
  return REPLAY_PREFIX.exec(replayUrl)?.[1];
}

/**
 * The `id_` form of a replay URL, which serves the capture's body as archived, without the
 * URL rewriting the replay applies. Accepts 1–14 digit Wayback timestamps while
 * `captureTimestamp` stays strictly 14 digits.
 */
function rawReplayUrl(replayUrl: string): string {
  const prefix = RAW_REPLAY_PREFIX.exec(replayUrl);
  if (!prefix) throw new Error(`Not a Wayback replay URL with a capture timestamp: ${replayUrl}`);
  return `${WAYBACK_FETCH_BASE}/${prefix[1]}id_/${replayUrl.slice(prefix[0].length)}`;
}

/** Media types outside `text/*`, `+xml`, and `+json` whose bodies are text. */
const TEXT_MEDIA_TYPES = new Set([
  'application/javascript',
  'application/json',
  'application/x-javascript',
  'application/xml',
]);

/**
 * The media type of a `Content-Type` value: the part before its parameters, trimmed and
 * lowercased. Undefined when there is none, or when it names no subtype — a type no
 * parser accepts, so it is read as an absent one.
 */
function mediaTypeOf(contentType: string | null): string | undefined {
  const type = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  return type?.includes('/') ? type : undefined;
}

/** Media types parsed as archived PDFs. */
const PDF_MEDIA_TYPES = new Set(['application/pdf', 'application/x-pdf']);

/**
 * How a replay body is read: an HTML page, or a capture with no media type, is
 * extracted as HTML; a PDF is extracted page by page; another text type is read
 * as stored; anything else holds no text.
 */
function bodyKind(mediaType: string | undefined): 'html' | 'text' | 'pdf' | 'other' {
  if (!mediaType || mediaType === 'text/html' || mediaType === 'application/xhtml+xml') {
    return 'html';
  }
  if (PDF_MEDIA_TYPES.has(mediaType)) {
    return 'pdf';
  }
  return mediaType.startsWith('text/') ||
    mediaType.endsWith('+xml') ||
    mediaType.endsWith('+json') ||
    TEXT_MEDIA_TYPES.has(mediaType)
    ? 'text'
    : 'other';
}

/**
 * Where an archived redirect's `Location` points, as an http(s) URL without its fragment;
 * undefined when it resolves to no such URL. A `Location` that resolves against `replayUrl`,
 * the URL that answered it, to a Wayback capture URL names the original inside it; any other
 * is the site's own and resolves against the URL the capture archives, as a browser resolves
 * it, so a root-relative or protocol-relative one names that site and its scheme, never
 * web.archive.org's; against `replayUrl` only when that URL does not parse (a scheme-less one).
 */
function locationTarget(location: string, replayUrl: string): string | undefined {
  const onWayback = URL.parse(location, replayUrl);
  const original = onWayback ? captureOf(withoutFragment(onWayback))?.original : undefined;
  const page = captureOf(replayUrl)?.original;
  const target =
    original === undefined
      ? URL.parse(location, (page !== undefined && URL.parse(page)) || replayUrl)
      : URL.parse(original);
  return target && HTTP_PROTOCOLS.has(target.protocol) ? withoutFragment(target) : undefined;
}

// --- Init/accessor pattern ---

let _service: WaybackService | undefined;

export function initWaybackService(config: AppConfig, storage: StorageService): void {
  _service = new WaybackService(config, storage);
}

export function getWaybackService(): WaybackService {
  if (!_service) {
    throw new Error('WaybackService not initialized — call initWaybackService() in setup()');
  }
  return _service;
}
