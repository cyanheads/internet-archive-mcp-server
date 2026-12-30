/**
 * @fileoverview Domain types for the Archive Search (Advanced Search and Full-Text Search) service.
 * @module services/archive-search/types
 */

import type { Context, z } from '@cyanheads/mcp-ts-core';
import type { CallDeadline } from '../call-deadline.js';
import type { fullTextCounts } from './full-text.js';

/** Result of a single unretried case-insensitive `identifier:` lookup. */
export interface IdentifierLookup {
  /** True when the exact requested spelling appeared in the returned page. */
  exactPresent: boolean;
  /** Unique identifiers matching the requested spelling ignoring ASCII/Unicode `.toLowerCase()` case, in upstream order. */
  matches: string[];
  /** True when `numFound > docs.length`, so unreturned rows could hold the exact spelling or another match. */
  truncated: boolean;
}

/** Single unretried case-insensitive `identifier:` lookup; returns `undefined` when skipped or failed. */
export type IdentifierLookupFn = (
  value: string,
  ctx: Context,
  deadline: CallDeadline,
) => Promise<IdentifierLookup | undefined>;

/** A scalar value kept in `SearchResultItem.other_metadata`. */
export type SearchMetadataScalar = string | number | boolean;

/** A value kept in `SearchResultItem.other_metadata` (scalar or non-empty list of scalars). */
export type SearchMetadataValue = SearchMetadataScalar | SearchMetadataScalar[];

/** A requested `metadata_fields` entry that resolves to a regular row field. */
export interface RegularSearchField {
  output?: string;
  requested: string;
}

/** Audit of a search's `metadata_fields` request for caller notices. */
export interface SearchMetadataFieldsReport {
  /** Requested `fl[]` names absent from every row on the returned page (empty when `items.length === 0`). */
  absent: string[];
  /** Entries omitted because they contain `*`, `,`, whitespace, or are `__proto__`. */
  disallowed: string[];
  /** Entries omitted because they already map to a regular row field. */
  regular: RegularSearchField[];
}

/** A single search result item from the Internet Archive. */
export interface SearchResultItem {
  /** Present when `access-restricted-item` is `"true"`, the only value the Archive sets. */
  access_restricted?: true;
  /** Average of rated reviews only, 0 when no review has a rating. */
  avg_rating?: number;
  /** Collections the item belongs to, without `fav-` favorites lists. */
  collection?: string | string[];
  /** Creator or author name(s) — the first 10 when the record lists more. */
  creator?: string | string[];
  /** Full creator count, present only when `creator` was cut to its first 10. */
  creator_count?: number;
  /** Publication date(s); a few records carry a list. */
  date?: string | string[];
  /** All-time views, including playback and file downloads. */
  downloads?: number;
  /** Internet Archive item identifier. */
  identifier: string;
  /** Language(s) of the item when provided. */
  language?: string | string[];
  /** Media type (texts, audio, movies, software, image, etc.). */
  mediatype?: string;
  /** All reviews, including unrated ones. */
  num_reviews?: number;
  /** Additional indexed metadata fields requested via `metadata_fields`, present only when at least one requested field exists on this row. */
  other_metadata?: Record<string, SearchMetadataValue>;
  /** When the item became public on the Archive, ISO 8601 in UTC as Advanced Search returns it. */
  publicdate?: string | string[];
  /** Item title; a few records carry a list. */
  title?: string | string[];
  /** Volume designation(s) when provided; a few records carry a list. */
  volume?: string | string[];
}

/** Paginated search results. */
export interface SearchResult {
  /** Whether both date bounds were sent and `dateFrom` starts after `dateTo` ends, a range that matches nothing. */
  dateRangeInverted: boolean;
  /** The q parameter, including applied filters. */
  effectiveQuery: string;
  /** Each sort[] parameter in request order. */
  effectiveSort: string[];
  /** Items returned for this page. */
  items: SearchResultItem[];
  /** Present when non-blank `metadata_fields` were requested; reports regular, disallowed, and page-absent fields. */
  metadataFields?: SearchMetadataFieldsReport;
  /** Current page number (1-indexed). */
  page: number;
  /** Number of rows requested per page. */
  rows: number;
  /** Total number of matching items across all pages. */
  totalFound: number;
}

/** A single indexed-file hit from the Internet Archive full-text search index. */
export interface FullTextHit {
  /** Indexed collections excluding personal favorites. */
  collection?: string | string[];
  /** Creator or author name(s), unwrapped when single-valued. */
  creator?: string | string[];
  /** Publication date(s), unwrapped when single-valued. */
  date?: string | string[];
  /** Derived `<file_basename>_djvu.txt` filename when the indexed derivative is a recognized OCR file; not verified against the item manifest. */
  file?: string;
  /** Internet Archive item identifier. One multi-volume item can appear in multiple hits. */
  identifier: string;
  language?: string | string[];
  mediatype?: string | string[];
  publisher?: string | string[];
  /** Highlight snippets with paired `{{{` / `}}}` markers removed; empty when absent. */
  snippets: string[];
  /** Item title(s), unwrapped when single-valued. */
  title?: string | string[];
}

/** Paginated results from the Internet Archive full-text search index. */
export interface FullTextSearchResult {
  /** Query-wide terms aggregations, when requested and present. */
  counts?: z.infer<typeof fullTextCounts>;
  /** Indexed-file hits returned for this slice. */
  hits: FullTextHit[];
  /** Total matching indexed files reported by the index (may exceed the 10,000-hit paging window). */
  totalMatches: number;
}
