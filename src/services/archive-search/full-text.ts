/**
 * @fileoverview Full-Text Search (ia-pub-fts-api) payload parsing, error extraction,
 * derived DjVuTXT filename mapping, paired highlight marker stripping, and per-instance
 * monotonic Retry-After cooldown gating.
 * @module services/archive-search/full-text
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { requestCancelled, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { isRecord } from '@cyanheads/mcp-ts-core/utils';
import type { CallDeadline } from '../call-deadline.js';
import { stringOrList } from '../string-or-list.js';
import { isHtmlPage } from '../upstream-errors.js';
import type { FullTextHit, FullTextSearchResult } from './types.js';
import { withoutFavorites } from './without-favorites.js';

/** Endpoint serving the Internet Archive full-text index (`ia search --fts`). */
export const FULL_TEXT_ENDPOINT = 'https://be-api.us.archive.org/ia-pub-fts-api';

/** How error messages name the full-text search upstream. */
export const FTS_UPSTREAM = 'Full-Text Search';

/** Prefix selecting Lucene query syntax on `ia-pub-fts-api`. */
export const FTS_LUCENE_PREFIX = '!L ';

/** Bytes of an HTTP 400/non-2xx body captured server-side so `user_message.text` parses cleanly. */
export const FTS_ERROR_BODY_LIMIT = 4_096;

/** Maximum `Retry-After` cooldown honored from a single response (1 hour, in seconds). */
export const FTS_MAX_COOLDOWN_SECONDS = 3_600;

/**
 * Per-instance monotonic `Retry-After` cooldown gate for Full-Text Search.
 * Positive `Retry-After` seconds from HTTP 429 and 503 responses advance the cooldown deadline
 * (capped at one hour) without ever shortening it; concurrent waiters sleep with unref'd timers
 * while the call deadline has more than 1 ms to spare, wake immediately when an extension pushes
 * past their deadline, and fail as `RequestCancelled` on caller abort.
 */
export class FullTextCooldown {
  private until = 0;
  private readonly waiters = new Set<() => void>();

  /** Record a positive `Retry-After` value in seconds without shortening an active cooldown. */
  record(retryAfter: unknown): void {
    if (typeof retryAfter !== 'number' || !Number.isFinite(retryAfter) || retryAfter <= 0) return;
    const nextUntil = Date.now() + Math.min(retryAfter, FTS_MAX_COOLDOWN_SECONDS) * 1000;
    if (nextUntil <= this.until) return;
    this.until = nextUntil;
    for (const wake of [...this.waiters]) wake();
  }

  /**
   * Wait until the active cooldown and any local retry floor (`minUntil`) have elapsed.
   * Throws `RequestCancelled` if `signal` aborts, or `search_unavailable` with `retryAfter`
   * if an active cooldown leaves 1 ms or less of `deadline`.
   */
  async wait(deadline: CallDeadline, signal: AbortSignal, minUntil = 0): Promise<void> {
    for (;;) {
      if (signal.aborted) throw requestCancelled('Full-Text Search was aborted.');
      const now = Date.now();
      const cooldownWaitMs = Math.max(0, this.until - now);
      if (cooldownWaitMs > 0 && deadline.remainingMs() - cooldownWaitMs <= 1) {
        const retryAfter = Math.ceil(cooldownWaitMs / 1000);
        const unit = retryAfter === 1 ? 'second' : 'seconds';
        throw serviceUnavailable(
          `${FTS_UPSTREAM} is cooling down after a recent rate limit or overload; the remaining wait exceeds the call deadline.`,
          {
            reason: 'search_unavailable',
            retryable: true,
            retryAfter,
            recovery: {
              hint: `Wait ${retryAfter} ${unit} before retrying; for metadata-only search without full text, use ia_search_items.`,
            },
          },
        );
      }
      const waitMs = Math.max(cooldownWaitMs, Math.max(0, minUntil - now));
      if (waitMs <= 0) return;
      await this.sleep(waitMs, signal);
    }
  }

  private sleep(waitMs: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.waiters.delete(onWake);
      };
      const onWake = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(requestCancelled('Full-Text Search was aborted.'));
      };
      const timer = setTimeout(onWake, waitMs);
      timer.unref?.();
      this.waiters.add(onWake);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** Indexed OCR derivative suffixes whose companion `<file_basename>_djvu.txt` can be derived. */
const OCR_FILENAME_SUFFIXES = ['_hocr_searchtext.txt.gz', '_abbyy.gz'] as const;

const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const MARKER_LEN = 3;
const NONBLANK = /\S/;

/** `search_unavailable` with the tool's declared recovery hint, as error `data` fields. */
export function ftsOutage(ctx: Context): Record<string, unknown> {
  return { reason: 'search_unavailable', ...ctx.recoveryFor('search_unavailable') };
}

/**
 * Remove paired `{{{` / `}}}` highlight markers in strict O(n) time and space using an explicit
 * stack (no regex), mirroring BookReader's paired-only marker stripping. Unmatched markers and
 * raw OCR characters stay verbatim.
 */
export function stripHighlightMarkers(text: string): string {
  const firstOpen = text.indexOf('{{{');
  if (firstOpen === -1) return text;
  const positions: number[] = [];
  const removed: boolean[] = [];
  const open: number[] = [];
  let hasPair = false;
  const limit = text.length - MARKER_LEN;
  for (let i = firstOpen; i <= limit; ) {
    const code = text.charCodeAt(i);
    if (
      code === OPEN_BRACE &&
      text.charCodeAt(i + 1) === OPEN_BRACE &&
      text.charCodeAt(i + 2) === OPEN_BRACE
    ) {
      open.push(positions.length);
      positions.push(i);
      removed.push(false);
      i += MARKER_LEN;
    } else if (
      code === CLOSE_BRACE &&
      text.charCodeAt(i + 1) === CLOSE_BRACE &&
      text.charCodeAt(i + 2) === CLOSE_BRACE
    ) {
      const startSlot = open.pop();
      if (startSlot !== undefined) {
        removed[startSlot] = true;
        positions.push(i);
        removed.push(true);
        hasPair = true;
      }
      i += MARKER_LEN;
    } else {
      i++;
    }
  }
  if (!hasPair) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (let k = 0; k < positions.length; k++) {
    const pos = positions[k];
    if (!removed[k] || pos === undefined) continue;
    parts.push(text.slice(cursor, pos));
    cursor = pos + MARKER_LEN;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

/**
 * Extract `user_message.text` from an HTTP 400 `ia-pub-fts-api` JSON body, collapsed to one line
 * and capped at `maxChars`. Returns nothing when the body is not JSON or carries no nonblank text.
 */
export function readFtsUserMessage(body: unknown, maxChars: number): string | undefined {
  if (typeof body !== 'string') return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return;
  }
  if (!isRecord(parsed) || !isRecord(parsed.user_message)) return;
  const { text } = parsed.user_message;
  if (typeof text !== 'string') return;
  const normalized = text.replace(/\s+/g, ' ').trim().slice(0, maxChars);
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Read an ES8 `fields` metadata value (which arrives as a string array even when single-valued):
 * drop empty strings and non-strings inside arrays, validate through `stringOrList`, and unwrap
 * one-element arrays.
 */
function metaField(
  value: unknown,
  filter?: typeof withoutFavorites,
): string | string[] | undefined {
  const raw = Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    : value;
  const parsed = stringOrList(raw);
  const kept = parsed !== undefined && filter ? filter(parsed) : parsed;
  return Array.isArray(kept) && kept.length === 1 ? kept[0] : kept;
}

/**
 * Derive `<file_basename>_djvu.txt` without a manifest lookup when `file_basename` is a nonblank
 * bare string (preserving `/`, spaces, and punctuation verbatim) and `filename` (string or first
 * array element) ends in a recognized OCR derivative suffix.
 */
function deriveDjvuFile(fileBasename: unknown, filename: unknown): string | undefined {
  if (typeof fileBasename !== 'string' || !NONBLANK.test(fileBasename)) return;
  const rawFilename = Array.isArray(filename) ? filename[0] : filename;
  if (typeof rawFilename !== 'string') return;
  if (!OCR_FILENAME_SUFFIXES.some((suffix) => rawFilename.endsWith(suffix))) return;
  return `${fileBasename}_djvu.txt`;
}

function readSnippets(highlight: unknown): string[] {
  if (!isRecord(highlight) || !Array.isArray(highlight.text)) return [];
  return highlight.text
    .filter((entry): entry is string => typeof entry === 'string')
    .map(stripHighlightMarkers);
}

const count = z.int().nonnegative();
const group = z
  .object({
    values: z
      .array(
        z
          .object({
            value: z.string().describe('Indexed value, including years as strings.'),
            count: count.describe('Matching indexed files with this value.'),
          })
          .describe('One value and its reported file count.'),
      )
      .describe('Most frequent values in index order. One file may contribute to several counts.'),
    other_count: count
      .optional()
      .describe(
        'Sum for buckets the index omitted, before personal collections are filtered. May exceed total_matches.',
      ),
    max_error: count
      .optional()
      .describe('Upper bound on the error of a listed count when known. Zero means exact.'),
  })
  .optional();

/** Query-wide counts use the same optional shape for each indexed field. */
export const fullTextCounts = z.object({
  year: group.describe(
    'Most frequent years after year_from and year_to filters. Files without an indexed year do not contribute.',
  ),
  creator: group.describe('Indexed creators.'),
  subject: group.describe('Indexed subjects.'),
  collection: group.describe('Indexed collections excluding personal favorites.'),
  language: group.describe('Indexed language names.'),
  mediatype: group.describe('Indexed media types.'),
});

const countFields = fullTextCounts.keyof().options;
const bucket = z.object({ key: z.union([z.string().regex(NONBLANK), z.int()]), doc_count: count });

/** One unusable aggregation must not hide the other groups or invalidate the hit page. */
function readCounts(raw: unknown) {
  if (!isRecord(raw)) return;
  const counts: z.infer<typeof fullTextCounts> = {};
  for (const field of countFields) {
    const source = raw[field === 'language' ? 'top-languages' : `top-${field}`];
    if (!isRecord(source) || !Array.isArray(source.buckets)) continue;
    const values = [];
    let valid = false;
    for (const entry of source.buckets) {
      const parsed = bucket.safeParse(entry);
      if (!parsed.success) continue;
      const { key, doc_count } = parsed.data;
      if (typeof key === 'number' && field !== 'year') continue;
      valid = true;
      const value = String(key);
      if (field === 'collection' && !withoutFavorites(value)) continue;
      values.push({ value, count: doc_count });
    }
    if (!valid && source.buckets.length > 0) continue;
    const other = count.safeParse(source.sum_other_doc_count);
    const error = count.safeParse(source.doc_count_error_upper_bound);
    counts[field] = {
      values,
      ...(other.success && { other_count: other.data }),
      ...(error.success && { max_error: error.data }),
    };
  }
  return Object.keys(counts).length > 0 ? counts : undefined;
}

const fullTextEnvelope = z.object({
  aggregations: z.unknown().optional(),
  timed_out: z.boolean().optional(),
  hits: z.object({
    total: z.int().nonnegative(),
    max_score: z.number().nullable().optional(),
    hits: z.array(
      z.looseObject({
        fields: z.looseObject({
          identifier: z.tuple([z.string().regex(NONBLANK)], z.unknown()),
        }),
        highlight: z.unknown().optional(),
      }),
    ),
  }),
});

/**
 * Parse and validate an `ia-pub-fts-api` response body into normalized hits and total count.
 * Rejects HTML pages, unparseable JSON, `timed_out: true`, missing/non-integer `hits.total`,
 * non-array `hits.hits`, and any hit lacking a nonblank `fields.identifier[0]` as
 * `search_unavailable`.
 */
export function parseFullTextResponse(
  text: string,
  ctx: Context,
  includeCounts = false,
): FullTextSearchResult {
  if (isHtmlPage(text)) {
    throw serviceUnavailable(
      `${FTS_UPSTREAM} returned an HTML page instead of JSON.`,
      ftsOutage(ctx),
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw serviceUnavailable(`${FTS_UPSTREAM} returned an unparseable response.`, ftsOutage(ctx));
  }
  if (isRecord(parsed) && parsed.timed_out === true) {
    throw serviceUnavailable(
      `${FTS_UPSTREAM} timed out before completing the query.`,
      ftsOutage(ctx),
    );
  }
  const checked = fullTextEnvelope.safeParse(parsed);
  if (!checked.success) {
    const path = checked.error.issues[0]?.path ?? [];
    if (path[0] === 'hits' && path[1] === 'total') {
      throw serviceUnavailable(
        `${FTS_UPSTREAM} returned results without a valid total.`,
        ftsOutage(ctx),
      );
    }
    if (path.includes('identifier')) {
      throw serviceUnavailable(
        `${FTS_UPSTREAM} returned a hit without a valid identifier.`,
        ftsOutage(ctx),
      );
    }
    if (path[0] === 'hits' && path[1] === 'hits') {
      throw serviceUnavailable(
        `${FTS_UPSTREAM} returned results whose hits are not a list of valid records.`,
        ftsOutage(ctx),
      );
    }
    throw serviceUnavailable(`${FTS_UPSTREAM} returned a malformed response.`, ftsOutage(ctx));
  }
  const { total, hits: rawHits } = checked.data.hits;
  const hits: FullTextHit[] = rawHits.map(({ fields, highlight }) => {
    const title = metaField(fields.meta_title);
    const creator = metaField(fields.meta_creator);
    const date = metaField(fields.meta_date);
    const collection = metaField(fields.meta_collection, withoutFavorites);
    const mediatype = metaField(fields.meta_mediatype);
    const language = metaField(fields.meta_languageSorter);
    const publisher = metaField(fields.meta_publisher);
    const file = deriveDjvuFile(fields.file_basename, fields.filename);
    return {
      identifier: fields.identifier[0],
      ...(title !== undefined ? { title } : {}),
      ...(creator !== undefined ? { creator } : {}),
      ...(date !== undefined ? { date } : {}),
      ...(collection !== undefined ? { collection } : {}),
      ...(mediatype !== undefined ? { mediatype } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(publisher !== undefined ? { publisher } : {}),
      ...(file !== undefined ? { file } : {}),
      snippets: readSnippets(highlight),
    };
  });
  const counts = includeCounts ? readCounts(checked.data.aggregations) : undefined;
  return { hits, totalMatches: total, ...(counts && { counts }) };
}
