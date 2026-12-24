/**
 * @fileoverview Archive Search service wrapping the Internet Archive Advanced Search (Solr) API.
 * @module services/archive-search/archive-search-service
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  invalidParams,
  type McpError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { fetchWithTimeout, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { getUserAgent } from '@/config/server-config.js';
import type { CallDeadline } from '../call-deadline.js';
import { descriptionToText } from '../html-text.js';
import { normalizeQuotes } from '../normalize-quotes.js';
import { stringOrList } from '../string-or-list.js';
import {
  bodyReadError,
  isHtmlPage,
  isRetriedFailure,
  rateLimitError,
  statusOf,
  transportError,
  transportFailure,
  unansweredRequestError,
} from '../upstream-errors.js';
import {
  FTS_ERROR_BODY_LIMIT,
  FTS_LUCENE_PREFIX,
  FTS_UPSTREAM,
  FULL_TEXT_ENDPOINT,
  ftsOutage,
  parseFullTextResponse,
  readFtsUserMessage,
} from './full-text.js';
import { ignoredSearchTerm } from './ignored-search-term.js';
import { languageSpellings } from './language-spellings.js';
import type {
  FullTextSearchResult,
  IdentifierLookup,
  RegularSearchField,
  SearchMetadataFieldsReport,
  SearchMetadataScalar,
  SearchMetadataValue,
  SearchResult,
  SearchResultItem,
} from './types.js';
import { withoutFavorites } from './without-favorites.js';

const SEARCH_BASE = 'https://archive.org/advancedsearch.php';

/** How error messages name this upstream. */
const UPSTREAM = 'Advanced Search';

/**
 * Upstream error tags that blame the request rather than the service: an unsortable field, a
 * bare URL in the query, and a query past 2,047 characters. An `error` body with no `[TAG]`
 * prefix is a query parse error, which also blames the request.
 */
const QUERY_ERROR_TAGS = new Set(['UNSUPPORTED_SORT', 'MALFORMED_QUERY', 'UNSUPPORTED_VALUE']);

const DEFAULT_SORT = 'downloads desc';

/**
 * The second sort key on every non-random search. Advanced Search orders ties under the sort
 * arbitrarily from one request to the next, so consecutive pages repeat and skip tied rows
 * (28 and 43 of 200 in two runs of `downloads:0 AND subject:news`); `identifier` is unique,
 * so it fixes the order.
 */
const TIE_BREAK_SORT = 'identifier asc';

/** A random sort, which Advanced Search accepts only as the sole sort. */
const RANDOM_SORT = /^random\b/i;

/**
 * Creators returned per result. Above every creator list in an 8,613-item sample (max 8);
 * large collaborations run to hundreds (`arxiv-1402.6728` lists 409).
 */
const CREATOR_LIMIT = 10;

/** Rows requested by a single case-insensitive `identifier:` lookup. */
const LOOKUP_ROWS = 10;

/** Minimum remaining deadline (ms) below or at which an optional lookup is skipped without fetching. */
const LOOKUP_MIN_REMAINING_MS = 1;

/** Characters of an upstream `error` string relayed in a message. */
const UPSTREAM_ERROR_CHARS = 500;

/**
 * The hint an outage carries — a timeout, a network error, a 5xx, an unreadable body, or the call deadline —
 * in place of the declared recovery, whose query-text advice fits only an `error` body.
 */
const OUTAGE_HINT = `${UPSTREAM} is down or unreachable; call again in a few minutes.`;

const SEARCH_FIELDS = [
  'identifier',
  'title',
  'creator',
  'mediatype',
  'date',
  'publicdate',
  'downloads',
  'avg_rating',
  'num_reviews',
  'collection',
  'volume',
  'language',
  'access-restricted-item',
];

/** Regular row fields: all 13 `SEARCH_FIELDS` plus output-only names `access_restricted` and `creator_count`. */
const REGULAR_SEARCH_FIELDS: ReadonlySet<string> = new Set([
  ...SEARCH_FIELDS,
  'access_restricted',
  'creator_count',
]);

/** `SEARCH_FIELDS` entries whose output row property uses a different name. */
const RENAMED_SEARCH_FIELDS: ReadonlyMap<string, string> = new Map([
  ['access-restricted-item', 'access_restricted'],
]);

/** Characters disallowed in `metadata_fields` because Advanced Search expands `*` as a glob or splits on `,` / whitespace. */
const DISALLOWED_FIELD_NAME = /[*,\s]/;

/** Trim `metadata_fields` entries, drop blanks, and deduplicate preserving first-seen order. */
function normalizeMetadataFields(fields: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of fields) {
    const trimmed = raw.trim();
    if (trimmed === '' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

/** Partition normalized `metadata_fields` into extra `fl[]` names, regular row fields, and disallowed entries. */
function partitionMetadataFields(fields: readonly string[]):
  | {
      disallowed: string[];
      regular: RegularSearchField[];
      requested: string[];
    }
  | undefined {
  const normalized = normalizeMetadataFields(fields);
  if (normalized.length === 0) return undefined;
  const requested: string[] = [];
  const regular: RegularSearchField[] = [];
  const disallowed: string[] = [];
  for (const name of normalized) {
    if (REGULAR_SEARCH_FIELDS.has(name)) {
      const output = RENAMED_SEARCH_FIELDS.get(name);
      regular.push(output ? { requested: name, output } : { requested: name });
    } else if (name === '__proto__' || DISALLOWED_FIELD_NAME.test(name)) {
      disallowed.push(name);
    } else {
      requested.push(name);
    }
  }
  return { requested, regular, disallowed };
}

/** Whether `value` is a non-empty string, finite number, or boolean. */
function isMetadataScalar(value: unknown): value is SearchMetadataScalar {
  return (
    (typeof value === 'string' && value !== '') ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  );
}

/**
 * Relay an indexed metadata value when it is a non-empty string, finite number, boolean, or
 * dense non-empty array of those primitives; drop any other shape.
 */
function searchMetadataValue(raw: unknown): SearchMetadataValue | undefined {
  if (isMetadataScalar(raw)) return raw;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const kept: SearchMetadataScalar[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (!(i in raw) || !isMetadataScalar(raw[i])) return undefined;
    kept.push(raw[i] as SearchMetadataScalar);
  }
  return kept;
}

/** Convert an indexed `description` string or dense list of strings via `descriptionToText`, dropping blanks. */
function descriptionMetadataValue(raw: unknown): string | string[] | undefined {
  if (typeof raw === 'string') {
    const text = descriptionToText(raw);
    return text === '' ? undefined : text;
  }
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const values: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (!(i in raw) || typeof raw[i] !== 'string') return undefined;
    const text = descriptionToText(raw[i] as string);
    if (text !== '') values.push(text);
  }
  return values.length > 0 ? values : undefined;
}

/**
 * A string value as the text of a Solr phrase ("value"), which it cannot close early. A
 * backslash and a `/` are escaped, since Advanced Search answers a bare `/` in a quoted
 * `identifier` or `collection` value with `[BACKEND_ERROR]` (`creator:"AC\/DC"` matches what
 * `creator:"AC/DC"` does); a double quote is sent as a space, since Advanced Search answers an
 * escaped one (`creator:"Flann O\"Brien"`) with `[BACKEND_ERROR]` and its analyzer splits
 * words at a quote anyway.
 */
function solrEscape(value: string): string {
  return value.replace(/[\\/]/g, '\\$&').replace(/"/g, ' ');
}

/** One word of a creator name: a run of letters (with their combining marks) or digits. */
const NAME_WORD = /[\p{L}\p{M}\p{N}]+/gu;

/** A letter or digit, which a creator or language value needs to filter anything. */
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * Words past which a creator name is sent as an exact phrase. The index puts 100 positions
 * between one creator value and the next, so a phrase of k words starts matching across two
 * values at a slop of 102 − k; the creator slop of 2 × (k − 1) stays below that up to 34 words.
 */
const MAX_SLOPPY_WORDS = 34;

/**
 * `creator:"<name>"~N` with N = 2 × (words − 1), the slop a full reversal of the name needs, so
 * its words match close together in any order within one creator value: "Charles Dickens" also
 * finds "Dickens, Charles, 1812-1870" and "Charles John Huffam Dickens". The slop is a superset
 * of the exact phrase. A one-word name, or one past `MAX_SLOPPY_WORDS`, is the exact phrase.
 */
function creatorClause(creator: string): string {
  const words = creator.match(NAME_WORD)?.length ?? 0;
  const slop = words > 1 && words <= MAX_SLOPPY_WORDS ? `~${2 * (words - 1)}` : '';
  return `creator:"${solrEscape(creator)}"${slop}`;
}

/** `language:"<value>"`, or every spelling of its language ORed (`languageSpellings`). */
function languageClause(language: string): string {
  const spellings = languageSpellings(language).map((s) => `"${solrEscape(s)}"`);
  return `language:${spellings.length > 1 ? `(${spellings.join(' OR ')})` : spellings[0]}`;
}

/**
 * The value, or `invalid_filter` before any request when it has no letter or digit: Advanced
 * Search drops such a creator or language clause and matches everything (`creator:"-"` matched
 * 53,136,006 of 53,136,043 texts). A collection is matched exactly, so `collection:"-"` matches
 * nothing and is sent as given.
 */
function requireLetterOrDigit(value: string, field: 'creator' | 'language', ctx: Context): string {
  if (LETTER_OR_DIGIT.test(value)) return value;
  throw invalidParams(
    `${field} has no letter or digit, so Advanced Search would ignore it and match every item.`,
    { reason: 'invalid_filter', field, ...ctx.recoveryFor('invalid_filter') },
  );
}

/**
 * The Solr `q` for a search: the caller's query, then each filter ANDed. With a filter, the
 * query is parenthesized so the filter binds to all of it — `tesla OR edison AND
 * mediatype:"texts"` filters only `edison` (10,606 texts against 18,202). Every value is quoted
 * or validated to prevent query injection: `bounds` come from `dateBoundary`, and an invalid
 * filter value, or a query ending in a backslash that escapes nothing, throws here, before any
 * request. Advanced Search cannot parse that backslash: alone it is a syntax error, and inside
 * the wrap it escapes the `)`.
 */
function searchQuery(params: SearchParams, { from, to }: DateBounds, ctx: Context): string {
  const filters: string[] = [];
  if (params.mediatype) filters.push(`mediatype:"${solrEscape(params.mediatype)}"`);
  if (params.collection) filters.push(`collection:"${solrEscape(params.collection)}"`);
  if (params.creator) {
    filters.push(creatorClause(requireLetterOrDigit(params.creator, 'creator', ctx)));
  }
  if (params.language) {
    filters.push(languageClause(requireLetterOrDigit(params.language, 'language', ctx)));
  }
  if (from !== '*' || to !== '*') filters.push(`date:[${from} TO ${to}]`);
  return prepareLuceneQuery(
    params.query,
    filters,
    UPSTREAM,
    ctx,
    ' Use *:* to search by filters alone.',
  );
}

/**
 * Validate a caller's Lucene query and parenthesize it ahead of ANDed filters: reject a trailing
 * odd run of backslashes, normalize matched typographic double quotes, reject ignored
 * punctuation- or symbol-only terms, and wrap `(<query>) AND <filters>` so top-level `OR` stays
 * scoped inside the filters.
 */
function prepareLuceneQuery(
  raw: string,
  filters: string[],
  upstream: typeof UPSTREAM | typeof FTS_UPSTREAM,
  ctx: Context,
  filterOnlyHint = '',
): string {
  const rawQuery = raw.trim();
  if (endsInUnpairedBackslash(rawQuery)) {
    throw invalidParams(
      `query ends in a backslash that escapes nothing, which ${upstream} cannot parse.`,
      { reason: 'invalid_query', ...ctx.recoveryFor('invalid_query') },
    );
  }
  const query = normalizeQuotes(rawQuery);
  const ignored = ignoredSearchTerm(
    query,
    filters.length > 0,
    upstream === UPSTREAM ? 'advanced' : 'full-text',
  );
  if (ignored) {
    throw invalidParams(
      `${upstream} ignores the punctuation- or symbol-only term \u{201C}${ignored}\u{201D}.${filterOnlyHint}`,
      { reason: 'invalid_query', ...ctx.recoveryFor('invalid_query') },
    );
  }
  if (filters.length === 0) return query;
  return `(${query}) AND ${filters.join(' AND ')}`;
}

/** Whether the text ends in an odd run of backslashes, scanned from the end without a regex. */
function endsInUnpairedBackslash(text: string): boolean {
  let run = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === '\\'; i--) run++;
  return run % 2 === 1;
}

/**
 * Expand a real Gregorian year, month or date to the appropriate inclusive Solr bound.
 * Blank values leave that side unbounded; impossible dates fail before any HTTP request.
 */
function dateBoundary(
  value: string | undefined,
  field: 'date_from' | 'date_to',
  ctx: Context,
): string {
  const text = value?.trim();
  if (!text) return '*';
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(text);
  const year = Number(match?.[1]);
  const month = Number(match?.[2] ?? (field === 'date_from' ? 1 : 12));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  const day = Number(match?.[3] ?? (field === 'date_from' ? 1 : days));
  if (!match || month < 1 || month > 12 || day < 1 || day > days) {
    throw validationError(
      `${field} must be a real Gregorian date in YYYY, YYYY-MM, or YYYY-MM-DD format.`,
      {
        reason: 'invalid_date_range',
        field,
        ...ctx.recoveryFor('invalid_date_range'),
      },
    );
  }
  return `${match[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** A search's inclusive date bounds as `dateBoundary` expands them, `*` for an open side. */
interface DateBounds {
  from: string;
  to: string;
}

/**
 * Whether both bounds are set and `from` is a later day than `to`, a range Advanced Search
 * answers with no items. Both are `YYYY-MM-DD`, which sorts as the days do, and a year or month
 * has already been expanded to its first day as `from` and its last as `to`: `2020-07` /
 * `2020-06-30` is inverted, while `2015-06` / `2015` and `2020-12-31` / `2020` are not.
 */
function inverted({ from, to }: DateBounds): boolean {
  return from !== '*' && to !== '*' && from > to;
}

/** Parameters for the search method. */
export interface SearchParams {
  collection?: string | undefined;
  creator?: string | undefined;
  dateFrom?: string | undefined;
  dateTo?: string | undefined;
  language?: string | undefined;
  mediatype?: string | undefined;
  metadataFields?: readonly string[] | undefined;
  page?: number | undefined;
  query: string;
  rows?: number | undefined;
  sort?: string | undefined;
}

/** Parameters for the full-text search method. */
export interface FullTextSearchParams {
  collection?: string | undefined;
  limit: number;
  mediatype?: string | undefined;
  offset: number;
  query: string;
  yearFrom?: number | undefined;
  yearTo?: number | undefined;
}

export class ArchiveSearchService {
  private readonly headers: Record<string, string>;

  constructor(config: AppConfig, _storage: StorageService) {
    this.headers = { 'User-Agent': getUserAgent(config.mcpServerVersion) };
  }

  /**
   * Search the Internet Archive library. An impossible date, a creator or language with no
   * letter or digit, an ignored punctuation- or symbol-only term or a dangling backslash throws
   * (`invalid_date_range`, `invalid_filter`, `invalid_query`) before any request.
   * Advanced Search reports a rejected request as an HTTP 200 whose body holds `error` and no
   * `response`; that body is answered after one request, as `invalid_query` when the error
   * blames the query or sort and as
   * `search_unavailable` otherwise. An HTTP 5xx, a network error (a connection dropped
   * mid-body included), an HTML page, an unparseable body, a body with neither key or a
   * malformed page is `search_unavailable` after the retry loop; a 429,
   * another 4xx, or a request timeout
   * (headers or body) is `search_unavailable` after one request, a 429 with a hint to wait.
   * The retry loop runs under what remains of the call's `deadline`, and every request gets the
   * request timeout or what remains, whichever is less; the deadline running out — mid-request,
   * mid-backoff, or before a request — is `search_unavailable` naming it (`transportError`), and
   * so, after one request, is a redirect chain `fetchWithTimeout` refused to follow, naming what
   * Advanced Search did. Every outage — a timeout, a network error, a 5xx, an unreadable body, a
   * refused redirect chain, or the deadline — carries the outage hint in place of the declared
   * query-text recovery.
   * A caller cancellation or caller-side deadline propagates as the fetch threw it.
   * Each row's title, creator, mediatype, date, publicdate, volume, language, and collection are
   * read through `stringOrList`: a value of any other shape, and a mediatype list, is left out of
   * that row. Its downloads, avg_rating, and num_reviews are kept only when each is a number, and
   * `access_restricted` is set to `true` only when `access-restricted-item` is `"true"`.
   * A date range whose `dateFrom` starts after its `dateTo` ends is sent as given, matches
   * nothing, and is reported as `dateRangeInverted`.
   */
  search(params: SearchParams, ctx: Context, deadline: CallDeadline): Promise<SearchResult> {
    const bounds: DateBounds = {
      from: dateBoundary(params.dateFrom, 'date_from', ctx),
      to: dateBoundary(params.dateTo, 'date_to', ctx),
    };
    // URLSearchParams converts lone surrogates to U+FFFD. Echo that same wire value.
    const q = searchQuery(params, bounds, ctx).toWellFormed();
    const dateRangeInverted = inverted(bounds);
    const metadataPlan = params.metadataFields
      ? partitionMetadataFields(params.metadataFields)
      : undefined;
    return withRetry(
      async ({ signal }) => {
        deadline.assertTimeLeft();
        const page = params.page ?? 1;
        const rows = params.rows ?? 50;
        const qp = new URLSearchParams({
          q,
          output: 'json',
          rows: String(rows),
          page: String(page),
        });
        // fl[] and sort[] use the repeating-key form that URLSearchParams handles
        for (const field of SEARCH_FIELDS) {
          qp.append('fl[]', field);
        }
        if (metadataPlan) {
          for (const field of metadataPlan.requested) {
            qp.append('fl[]', field);
          }
        }
        const sort = params.sort ?? DEFAULT_SORT;
        qp.append('sort[]', sort);
        if (!RANDOM_SORT.test(sort)) qp.append('sort[]', TIE_BREAK_SORT);

        const response = await this.fetchUpstream(
          `${SEARCH_BASE}?${qp}`,
          deadline.nextTimeoutMs(),
          signal,
          ctx,
        );
        const text = await response.text().catch((err: unknown) => {
          throw bodyReadError(err, UPSTREAM);
        });
        const body = readEnvelope(text, (page - 1) * rows, rows, ctx);
        const totalFound = body.numFound;
        const presentFields = new Set<string>();

        const items: SearchResultItem[] = body.docs.map((d) => {
          const title = stringOrList(d.title);
          const creator = stringOrList(d.creator);
          const mediatype = stringOrList(d.mediatype);
          const date = stringOrList(d.date);
          const publicdate = stringOrList(d.publicdate);
          const volume = stringOrList(d.volume);
          const language = stringOrList(d.language);
          const storedCollection = stringOrList(d.collection);
          const collection =
            storedCollection === undefined ? undefined : withoutFavorites(storedCollection);
          let otherMetadata: Record<string, SearchMetadataValue> | undefined;
          if (metadataPlan && metadataPlan.requested.length > 0) {
            for (const key of metadataPlan.requested) {
              if (!Object.hasOwn(d, key)) continue;
              const raw = d[key];
              const parsed =
                key === 'description' ? descriptionMetadataValue(raw) : searchMetadataValue(raw);
              if (parsed === undefined) continue;
              otherMetadata ??= Object.create(null) as Record<string, SearchMetadataValue>;
              otherMetadata[key] = parsed;
              presentFields.add(key);
            }
          }
          return {
            identifier: d.identifier,
            ...(title !== undefined ? { title } : {}),
            ...(creator !== undefined ? creators(creator) : {}),
            // The output row holds one mediatype, so a list of them is left out.
            ...(typeof mediatype === 'string' ? { mediatype } : {}),
            ...(date !== undefined ? { date } : {}),
            ...(publicdate !== undefined ? { publicdate } : {}),
            ...(volume !== undefined ? { volume } : {}),
            ...(language !== undefined ? { language } : {}),
            ...(typeof d.downloads === 'number' ? { downloads: d.downloads } : {}),
            ...(typeof d.avg_rating === 'number' ? { avg_rating: d.avg_rating } : {}),
            ...(typeof d.num_reviews === 'number' ? { num_reviews: d.num_reviews } : {}),
            ...(collection ? { collection } : {}),
            ...(d['access-restricted-item'] === 'true' ? { access_restricted: true as const } : {}),
            ...(otherMetadata !== undefined ? { other_metadata: otherMetadata } : {}),
          };
        });

        const metadataFields: SearchMetadataFieldsReport | undefined = metadataPlan
          ? {
              regular: metadataPlan.regular,
              disallowed: metadataPlan.disallowed,
              absent:
                items.length > 0
                  ? metadataPlan.requested.filter((key) => !presentFields.has(key))
                  : [],
            }
          : undefined;

        ctx.log.debug('Search completed', { query: q, totalFound, count: items.length });
        return {
          items,
          totalFound,
          page,
          rows,
          dateRangeInverted,
          effectiveQuery: q,
          effectiveSort: qp.getAll('sort[]'),
          ...(metadataFields ? { metadataFields } : {}),
        };
      },
      {
        // No `operation` label: withRetry copies it into an exhausted error's data, which reaches the caller.
        context: ctx,
        baseDelayMs: 1_000,
        signal: ctx.signal,
        deadlineMs: deadline.remainingMs(),
        isTransient: isRetriedFailure,
      },
    ).catch((err: unknown) => {
      throw transportError(err, UPSTREAM, deadline, outage());
    });
  }

  /**
   * Search inside the full text of Internet Archive items via `ia-pub-fts-api`. Runs a single
   * POST attempt (no retry) under the remaining call deadline, with `redirect: 'error'` and the
   * caller's `ctx.signal` forwarded for cancellation. A `FetchTimeout` is always reported against
   * the call deadline rather than `IA_REQUEST_TIMEOUT_MS` (which can be shorter and would misreport
   * on early timer jitter). An HTTP 400 carrying JSON `user_message.text` maps to `invalid_query`
   * (collapsed to one line, at most 500 characters); any other non-2xx, refused redirect, timeout,
   * network error, or malformed response maps to `search_unavailable` without placing raw upstream
   * bodies in `error.data`.
   */
  async searchFullText(
    params: FullTextSearchParams,
    ctx: Context,
    deadline: CallDeadline,
  ): Promise<FullTextSearchResult> {
    const filters: string[] = [];
    if (params.mediatype) filters.push(`mediatype:"${solrEscape(params.mediatype)}"`);
    if (params.collection) filters.push(`collection:"${solrEscape(params.collection)}"`);
    if (params.yearFrom !== undefined || params.yearTo !== undefined) {
      filters.push(`year:[${params.yearFrom ?? '*'} TO ${params.yearTo ?? '*'}]`);
    }
    const prepared = prepareLuceneQuery(params.query, filters, FTS_UPSTREAM, ctx).toWellFormed();
    const q = `${FTS_LUCENE_PREFIX}${prepared}`;
    const unavailable = ftsOutage(ctx);

    let text: string;
    try {
      deadline.assertTimeLeft();
      const response = await fetchWithTimeout(FULL_TEXT_ENDPOINT, deadline.remainingMs(), ctx, {
        method: 'POST',
        headers: { ...this.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q, size: params.limit, from: params.offset, scroll: false }),
        redirect: 'error',
        expectedStatuses: [400],
        errorBodyLimit: FTS_ERROR_BODY_LIMIT,
        exposeErrorBody: false,
        signal: ctx.signal,
      });
      text = await response.text().catch((err: unknown) => {
        throw bodyReadError(err, FTS_UPSTREAM);
      });
    } catch (err) {
      const status = statusOf(err);
      if (status !== undefined) {
        if (status === 400) {
          const message = readFtsUserMessage((err as McpError).data?.body, UPSTREAM_ERROR_CHARS);
          if (message) {
            throw invalidParams(
              `${FTS_UPSTREAM} rejected the request: ${message}`,
              { reason: 'invalid_query', ...ctx.recoveryFor('invalid_query') },
              { cause: err },
            );
          }
        }
        if (status === 429) {
          throw rateLimitError(err, FTS_UPSTREAM, FTS_UPSTREAM, 'search_unavailable');
        }
        if (status >= 300 && status < 400) {
          throw serviceUnavailable(
            `${FTS_UPSTREAM} redirected with HTTP ${status}, which was not followed.`,
            { ...unavailable, status, retryable: false },
            { cause: err },
          );
        }
        const { retryAfter, retryable } = (err as McpError).data ?? {};
        throw serviceUnavailable(
          `${FTS_UPSTREAM} returned HTTP ${status}.`,
          {
            ...unavailable,
            status,
            ...(retryAfter !== undefined && { retryAfter }),
            ...(status < 500
              ? {
                  retryable: false,
                  recovery: {
                    hint: `${FTS_UPSTREAM} refused this request with HTTP ${status}, so repeating it unchanged will not help; check or simplify the query.`,
                  },
                }
              : retryable !== undefined && { retryable }),
          },
          { cause: err },
        );
      }
      if (!ctx.signal.aborted && (deadline.isExpiry(err) || transportFailure(err) === 'timeout')) {
        throw serviceUnavailable(
          `${FTS_UPSTREAM} did not finish within the ${deadline.budgetSeconds} s call deadline.`,
          unavailable,
          { cause: err },
        );
      }
      throw unansweredRequestError(err, FTS_UPSTREAM, deadline.budgetSeconds * 1000, unavailable);
    }

    const result = parseFullTextResponse(text, ctx);
    ctx.log.debug('Full-text search completed', {
      query: q,
      totalMatches: result.totalMatches,
      count: result.hits.length,
    });
    return result;
  }

  /**
   * Look up stored identifiers differing from `value` only by letter case, via one unretried
   * Advanced Search request (`fl[]=identifier`, `rows=10`, `page=1`, no `sort[]`) sharing
   * `deadline`. Skips without fetching when 1 ms or less remains, returns `undefined` on any
   * non-cancellation fetch or envelope failure, and always rethrows caller cancellation
   * (`ctx.signal.aborted`). Keeps unique `doc.identifier` values matching
   * `doc.identifier.toLowerCase() === value.toLowerCase()` in upstream order.
   */
  async lookupIdentifiers(
    value: string,
    ctx: Context,
    deadline: CallDeadline,
    options?: { collectionOnly?: boolean },
  ): Promise<IdentifierLookup | undefined> {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    if (deadline.remainingMs() <= LOOKUP_MIN_REMAINING_MS) return undefined;
    const clause = `identifier:"${solrEscape(value)}"`;
    const q = (
      options?.collectionOnly ? `${clause} AND mediatype:collection` : clause
    ).toWellFormed();
    const qp = new URLSearchParams({
      q,
      output: 'json',
      rows: String(LOOKUP_ROWS),
      page: '1',
    });
    qp.append('fl[]', 'identifier');

    try {
      const response = await this.fetchUpstream(
        `${SEARCH_BASE}?${qp}`,
        deadline.nextTimeoutMs(),
        ctx.signal,
        ctx,
      );
      const text = await response.text().catch((err: unknown) => {
        throw bodyReadError(err, UPSTREAM);
      });
      const body = readEnvelope(text, 0, LOOKUP_ROWS, ctx);
      const needle = value.toLowerCase();
      const seen = new Set<string>();
      const matches: string[] = [];
      let exactPresent = false;
      for (const doc of body.docs) {
        if (doc.identifier === value) exactPresent = true;
        if (doc.identifier.toLowerCase() === needle && !seen.has(doc.identifier)) {
          seen.add(doc.identifier);
          matches.push(doc.identifier);
        }
      }
      return { exactPresent, matches, truncated: body.numFound > body.docs.length };
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      return undefined;
    }
  }

  /**
   * `fetchWithTimeout` with an upstream non-2xx rethrown as `search_unavailable`, without the
   * upstream body. It runs inside the retry closure: a 5xx keeps the fields the retry loop
   * reads (`retryAfter`, `retryable`), so it is retried as before; a 429 carries a hint to
   * wait and is answered after one request by the retry predicate; any other 4xx is marked
   * `retryable: false`, with a hint that repeating it will not help (Advanced Search answers
   * a control character in the query with a 400). Every other failure, timeouts and caller
   * cancellation included, propagates untouched. `signal` is the retry attempt's, which the
   * call deadline and the caller's cancellation abort.
   */
  private async fetchUpstream(
    url: string,
    timeoutMs: number,
    signal: AbortSignal,
    ctx: Context,
  ): Promise<Response> {
    try {
      return await fetchWithTimeout(url, timeoutMs, ctx, { headers: this.headers, signal });
    } catch (err) {
      const status = statusOf(err);
      if (status === undefined) throw err;
      const { retryAfter, retryable } = (err as McpError).data ?? {};
      if (status === 429) throw rateLimitError(err, UPSTREAM, UPSTREAM, 'search_unavailable');
      throw serviceUnavailable(
        `${UPSTREAM} returned HTTP ${status}.`,
        {
          ...outage(),
          status,
          ...(retryAfter !== undefined && { retryAfter }),
          ...(status < 500
            ? {
                retryable: false,
                recovery: {
                  hint: `${UPSTREAM} refused this request with HTTP ${status}, so repeating it unchanged will not help; remove control characters from the query, or simplify it.`,
                },
              }
            : retryable !== undefined && { retryable }),
        },
        { cause: err },
      );
    }
  }
}

/** `creator` cut to its first `CREATOR_LIMIT` values, with `creator_count` when it was cut. */
function creators(creator: string | string[]): Pick<SearchResultItem, 'creator' | 'creator_count'> {
  if (!Array.isArray(creator) || creator.length <= CREATOR_LIMIT) return { creator };
  return { creator: creator.slice(0, CREATOR_LIMIT), creator_count: creator.length };
}

/** Read the upstream error before validating any accompanying results. */
const envelope = z.object({ error: z.unknown().optional(), response: z.unknown().optional() });
const searchPage = z.object({
  numFound: z.int().nonnegative(),
  start: z.unknown().optional(),
  docs: z.array(z.looseObject({ identifier: z.string().regex(/\S/) })).nullish(),
});

/**
 * The `response` object of an Advanced Search body. An `error` body throws after this one
 * request: `invalid_query` when it blames the query or sort, otherwise `search_unavailable`
 * marked `retryable: false`. An unreadable body or inconsistent page retries like a 5xx.
 * Only a zero total permits missing docs. An occupied page must fit the requested
 * window. An exhausted page has no first record whose position we could check.
 */
function readEnvelope(text: string, offset: number, rows: number, ctx: Context) {
  if (isHtmlPage(text)) {
    throw serviceUnavailable('Advanced Search returned an HTML page instead of JSON.', outage());
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw serviceUnavailable('Advanced Search returned an unparseable response.', outage());
  }
  const body = envelope.safeParse(parsed).data;
  if (body?.error != null) throw upstreamError(body.error, ctx);
  if (body?.response == null) {
    throw serviceUnavailable(
      'Advanced Search returned a body with neither results nor an error.',
      outage(),
    );
  }
  const page = searchPage.safeParse(body.response);
  if (!page.success) {
    const path = page.error.issues[0]?.path;
    if (path?.[0] !== 'docs') {
      throw serviceUnavailable('Advanced Search returned results without a valid total.', outage());
    }
    if (path[2] === 'identifier') {
      throw serviceUnavailable(
        'Advanced Search returned a record without a valid identifier.',
        outage(),
      );
    }
    throw serviceUnavailable(
      'Advanced Search returned results whose docs are not a list of records.',
      outage(),
    );
  }
  const { docs, numFound, start } = page.data;
  if (docs == null ? numFound !== 0 : (docs.length === 0) !== offset >= numFound) {
    throw serviceUnavailable(
      'Advanced Search returned a page inconsistent with its total.',
      outage(),
    );
  }
  if (
    docs?.length &&
    ((start !== undefined && start !== offset) || docs.length > Math.min(rows, numFound - offset))
  ) {
    throw serviceUnavailable(
      'Advanced Search returned records outside the requested page.',
      outage(),
    );
  }
  return { docs: docs ?? [], numFound };
}

/**
 * An Advanced Search `error` body as the declared reason it maps to; neither is retried. The
 * relayed text is one line: whitespace runs, newlines included, collapse to one space.
 */
function upstreamError(error: unknown, ctx: Context): McpError {
  const text =
    typeof error === 'string'
      ? error.replace(/\s+/g, ' ').trim().slice(0, UPSTREAM_ERROR_CHARS)
      : '';
  const tag = /^\[([A-Z_]+)\]/.exec(text)?.[1];
  if (text && (tag === undefined || QUERY_ERROR_TAGS.has(tag))) {
    return invalidParams(`Advanced Search rejected the request: ${text}`, {
      reason: 'invalid_query',
      ...ctx.recoveryFor('invalid_query'),
    });
  }
  return serviceUnavailable(
    `Advanced Search could not answer the request${text ? `: ${text}` : '.'}`,
    { reason: 'search_unavailable', ...ctx.recoveryFor('search_unavailable'), retryable: false },
  );
}

/** `search_unavailable` with the outage hint, as error `data` fields. */
function outage(): Record<string, unknown> {
  return { reason: 'search_unavailable', recovery: { hint: OUTAGE_HINT } };
}

// --- Init/accessor pattern ---

let _service: ArchiveSearchService | undefined;

export function initArchiveSearchService(config: AppConfig, storage: StorageService): void {
  _service = new ArchiveSearchService(config, storage);
}

export function getArchiveSearchService(): ArchiveSearchService {
  if (!_service) {
    throw new Error(
      'ArchiveSearchService not initialized — call initArchiveSearchService() in setup()',
    );
  }
  return _service;
}
