/**
 * @fileoverview Search the Archive's TV caption and radio transcript indexes.
 * @module services/archive-search/broadcasts
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import {
  invalidParams,
  McpError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import type { CallDeadline } from '../call-deadline.js';
import { stringOrList } from '../string-or-list.js';
import {
  bodyReadError,
  rateLimitError,
  statusOf,
  unansweredRequestError,
} from '../upstream-errors.js';
import { stripHighlightMarkers } from './full-text.js';
import {
  dateBoundary,
  prepareLuceneQuery,
  solrEscape,
  BROADCAST_UPSTREAM as UPSTREAM,
} from './search-query.js';

const ORIGIN = 'https://archive.org';

/** One page with its effective size, after server-side clamping. */
export interface BroadcastSearchParams {
  channel?: string | undefined;
  date_from?: string | undefined;
  date_to?: string | undefined;
  limit: number;
  medium: 'tv' | 'radio';
  page: number;
  query: string;
  sort: 'relevance' | 'date:asc' | 'date:desc';
}

function searchUrl(params: BroadcastSearchParams, ctx: Context) {
  const filters: string[] = [];
  const channel = params.channel?.trim();
  if (channel) {
    if (params.medium !== 'tv' || !/[\p{L}\p{N}]/u.test(channel)) {
      throw invalidParams('channel requires a TV channel code such as CSPAN.', {
        reason: 'invalid_channel',
        ...ctx.recoveryFor('invalid_channel'),
      });
    }
    filters.push(`creator:"${solrEscape(channel)}"`);
  }
  const from = dateBoundary(params.date_from, 'date_from', ctx);
  const to = dateBoundary(params.date_to, 'date_to', ctx);
  if (from !== '*' && to !== '*' && from > to) {
    throw validationError('date_from falls after date_to.', {
      reason: 'invalid_date_range',
      ...ctx.recoveryFor('invalid_date_range'),
    });
  }
  if (from !== '*' || to !== '*') filters.push(`date:[${from} TO ${to}]`);
  const url = new URL('/services/search/beta/page_production/', ORIGIN);
  url.search = new URLSearchParams({
    service_backend: params.medium === 'tv' ? 'tvs' : 'rcs',
    user_query: prepareLuceneQuery(params.query, filters, UPSTREAM, ctx),
    hits_per_page: String(params.limit),
    page: String(params.page),
    ...(params.sort !== 'relevance' && { sort: params.sort }),
    aggregations: 'false',
  }).toString();
  return { url: url.href, canExtendDate: to !== '*' && to !== '9999-12-31' };
}

const row = z.object({
  fields: z.object({
    identifier: z
      .string()
      .regex(/\S/)
      .refine((id) => id.isWellFormed()),
    title: z.unknown().optional(),
    creator: z.unknown().optional(),
    date: z.unknown().optional(),
    start: z.unknown().optional(),
    __href__: z.string().optional(),
  }),
  highlight: z.object({ text: z.array(z.string()).optional() }).optional(),
});

const envelope = z.object({
  response: z.object({
    header: z.object({ succeeded: z.literal(true) }),
    body: z.object({ hits: z.object({ total: z.int().nonnegative(), hits: z.array(row) }) }),
  }),
});
const failure = z.object({
  response: z.object({ error: z.object({ message: z.string().trim().min(1) }) }),
});

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function detail(value: unknown) {
  const result = failure.safeParse(value);
  return result.success
    ? result.data.response.error.message.replace(/\s+/g, ' ').slice(0, 500)
    : undefined;
}

/** The player link is the only timing source on radio. Never follow links from search results. */
function mapHit(
  { fields, highlight }: z.infer<typeof row>,
  medium: BroadcastSearchParams['medium'],
) {
  const { identifier, __href__: href } = fields;
  const url = href ? URL.parse(href, ORIGIN) : null;
  if (href) {
    if (!url || url.origin !== ORIGIN || url.username || url.password) return;
    const path = `/details/${encodeURIComponent(identifier)}`;
    if (!url.pathname.startsWith(path)) return;
    const suffix = url.pathname.slice(path.length);
    if (suffix && (medium !== 'tv' || !/^\/start\/\d+(?:\.\d+)?\/end\/\d+(?:\.\d+)?$/.test(suffix)))
      return;
  }
  const raw = medium === 'tv' ? fields.start : url?.searchParams.get('start');
  const seconds = typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
  const title = stringOrList(fields.title);
  const channel = stringOrList(fields.creator);
  const date = stringOrList(fields.date);
  return {
    identifier,
    ...(title && { title }),
    ...(channel && { channel }),
    ...(date && { date }),
    ...(url && { clip_url: url.href }),
    ...(typeof seconds === 'number' &&
      Number.isFinite(seconds) &&
      seconds >= 0 && { start_seconds: seconds }),
    snippets: highlight?.text?.map(stripHighlightMarkers) ?? [],
  };
}

/** One request under the whole call deadline, with only the public error message exposed. */
export async function searchBroadcasts(
  params: BroadcastSearchParams,
  ctx: Context,
  deadline: CallDeadline,
  headers: Record<string, string>,
) {
  const { url, canExtendDate } = searchUrl(params, ctx);
  const outage = { reason: 'search_unavailable', ...ctx.recoveryFor('search_unavailable') };
  let payload: unknown;
  try {
    deadline.assertTimeLeft();
    const response = await fetchWithTimeout(url, deadline.remainingMs(), ctx, {
      headers,
      signal: ctx.signal,
      redirect: 'error',
      expectedStatuses: [400],
      exposeErrorBody: false,
      errorBodyLimit: 4096,
    });
    const body = await response.text().catch((err: unknown) => {
      throw bodyReadError(err, UPSTREAM);
    });
    payload = parseJson(body);
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    const status = statusOf(err);
    if (status === 429) throw rateLimitError(err, UPSTREAM, UPSTREAM, 'search_unavailable');
    if (status !== undefined) {
      const body = err instanceof McpError ? err.data?.body : undefined;
      const message = typeof body === 'string' ? detail(parseJson(body)) : undefined;
      if (status === 400 && message) {
        throw invalidParams(`${UPSTREAM} rejected the request: ${message}`, {
          reason: 'invalid_query',
          ...ctx.recoveryFor('invalid_query'),
        });
      }
      throw serviceUnavailable(
        `${UPSTREAM} returned HTTP ${status}.${message ? ` ${message}` : ''}`,
        { ...outage, status, retryable: status >= 500 },
      );
    }
    if (deadline.isExpiry(err))
      throw serviceUnavailable(`${UPSTREAM} exceeded the call deadline.`, outage);
    throw unansweredRequestError(err, UPSTREAM, deadline.budgetSeconds * 1000, outage);
  }
  const result = envelope.safeParse(payload);
  if (!result.success) {
    throw serviceUnavailable(
      `${UPSTREAM} failed: ${detail(payload) ?? 'invalid response.'}`,
      outage,
    );
  }
  const { total, hits } = result.data.response.body.hits;
  const remaining = total - (params.page - 1) * params.limit;
  if (hits.length > Math.min(params.limit, Math.max(0, remaining))) {
    throw serviceUnavailable(`${UPSTREAM} returned inconsistent page counts.`, outage);
  }
  return {
    canExtendDate,
    total_found: total,
    hits: hits.map((hit) => {
      const record = mapHit(hit, params.medium);
      if (!record) throw serviceUnavailable(`${UPSTREAM} returned an invalid item link.`, outage);
      return record;
    }),
  };
}
