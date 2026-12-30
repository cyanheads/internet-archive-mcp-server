/**
 * @fileoverview Lucene query validation, filter escaping and inclusive date bounds for Archive searches.
 * @module services/archive-search/search-query
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { invalidParams, validationError } from '@cyanheads/mcp-ts-core/errors';
import { normalizeQuotes } from '../normalize-quotes.js';
import type { FTS_UPSTREAM } from './full-text.js';
import { ignoredSearchTerm } from './ignored-search-term.js';

/** How error messages name Advanced Search. */
export const ADVANCED_UPSTREAM = 'Advanced Search';

/** TV and radio share the same query rules and error prefix. */
export const BROADCAST_UPSTREAM = 'Broadcast Search';

/**
 * A string value as the text of a Solr phrase ("value"), which it cannot close early. A
 * backslash and a `/` are escaped, since Advanced Search answers a bare `/` in a quoted
 * `identifier` or `collection` value with `[BACKEND_ERROR]` (`creator:"AC\/DC"` matches what
 * `creator:"AC/DC"` does); a double quote is sent as a space, since Advanced Search answers an
 * escaped one (`creator:"Flann O\"Brien"`) with `[BACKEND_ERROR]` and its analyzer splits
 * words at a quote anyway.
 */
export function solrEscape(value: string): string {
  return value.replace(/[\\/]/g, '\\$&').replace(/"/g, ' ');
}

/**
 * Validate a caller's Lucene query and parenthesize it ahead of ANDed filters: reject a trailing
 * odd run of backslashes, normalize matched typographic double quotes, reject ignored
 * punctuation- or symbol-only terms, and wrap `(<query>) AND <filters>` so top-level `OR` stays
 * scoped inside the filters.
 */
export function prepareLuceneQuery(
  raw: string,
  filters: string[],
  upstream: typeof ADVANCED_UPSTREAM | typeof FTS_UPSTREAM | typeof BROADCAST_UPSTREAM,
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
  // A lone ignored term can return unrelated broadcasts even without filters.
  const ignored = ignoredSearchTerm(
    query,
    filters.length > 0 || upstream === BROADCAST_UPSTREAM,
    upstream === ADVANCED_UPSTREAM ? 'advanced' : 'full-text',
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
export function dateBoundary(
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
