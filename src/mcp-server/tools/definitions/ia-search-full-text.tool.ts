/**
 * @fileoverview Tool for searching inside the full text of Internet Archive items across the library.
 * @module mcp-server/tools/definitions/ia-search-full-text
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { pageSizeInput } from '@/config/server-config.js';
import { pushItemHeading, pushLabelledField } from '@/mcp-server/tools/labelled-field.js';
import { pageSize } from '@/mcp-server/tools/page-size.js';
import {
  collectionIdentifier,
  MEDIATYPE_BY_SPELLING,
  MEDIATYPES,
} from '@/mcp-server/tools/search-filters.js';
import { getArchiveSearchService } from '@/services/archive-search/archive-search-service.js';
import { startCallDeadline } from '@/services/call-deadline.js';

/** Maximum hits per call. By default a larger request is served at this cap with a notice. */
const LIMIT_CAP = 100;

/** Full-text search serves no hit past this offset window (`from + size <= 10,000`). */
const RESULT_WINDOW = 10_000;

export const iaSearchFullText = tool('ia_search_full_text', {
  title: 'Search Internet Archive Full Text',
  description:
    'Search inside the full text of Internet Archive items (books, periodicals, transcripts, and other OCR-indexed files) across the library using Lucene syntax. Filter by media type, collection, and publication year range. Each hit is one indexed file, so a multi-volume item can appear in multiple rows. Returns total_matches, optional next_offset within the first 10,000 hits, and hits with identifier, optional title, creator, date, optional derived file (<file_basename>_djvu.txt when the indexed filename ends in _hocr_searchtext.txt.gz or _abbyy.gz), and snippets with paired highlight markers removed. Use ia_search_inside with identifier (and optional file) to open the scanned page, or ia_get_text with find to read downloadable text; restricted volumes still return snippets here but fail in those tools as download_forbidden, and derived file names are unverified against the item manifest (missing files — and, in ia_search_inside, non-DjVuTXT files — fail as invalid_file). Queries run as a single attempt under the 55 s call deadline (or IA_REQUEST_TIMEOUT_MS when longer).',
  annotations: { readOnlyHint: true, openWorldHint: true },

  input: z.object({
    query: z
      .string()
      .trim()
      .min(1, 'Must not be blank — provide search terms or a Lucene query.')
      .describe(
        'Lucene query string, e.g. \'"smith tower" AND title:seattle\'. Supports phrase quotes, field prefixes, and boolean operators (AND, OR, NOT). Matched typographic double quotes (curly quotes, guillemets, fullwidth double quotes) outside straight-quoted phrases are normalized to straight quotes. Avoid punctuation- or symbol-only terms with filters, beside another clause when quoted, or in analyzed fields such as title or text.',
      ),
    mediatype: z
      .string()
      .optional()
      .describe(
        'Filter by media type: texts, movies, audio, software, image, data, web, collection, etree (live concert recordings), or account. Case-insensitive; text, book, and books mean texts, movie, video, and videos mean movies, images means image, and collections means collection. Blank leaves it unset; any other value is rejected.',
      ),
    collection: z
      .string()
      .optional()
      .describe(
        'Filter to items within a collection (case-insensitive upstream), given by identifier, e.g. "USGovernmentDocuments", or by its archive.org details URL, e.g. https://archive.org/details/gutenberg. Blank leaves it unset.',
      ),
    year_from: z
      .number()
      .int()
      .optional()
      .describe(
        'Inclusive start year for the publication year filter (year:[from TO to]). Items without an indexed year never match a year filter.',
      ),
    year_to: z
      .number()
      .int()
      .optional()
      .describe(
        'Inclusive end year for the publication year filter (year:[from TO to]). Items without an indexed year never match a year filter.',
      ),
    limit: pageSizeInput(LIMIT_CAP)
      .default(10)
      .describe(
        'Hits per call (default 10, up to 100). By default a larger request is served at 100 with a notice (set IA_CLAMP_LIMITS=false to reject larger values).',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based number of hits to skip (default 0). Pass next_offset to continue. Full-text search serves only the first 10,000 hits, so offset + min(limit, 100) must not exceed 10,000.',
      ),
  }),

  output: z.object({
    total_matches: z
      .number()
      .describe(
        'Total matching indexed files across the index, including beyond the 10,000 window.',
      ),
    next_offset: z
      .number()
      .optional()
      .describe(
        'Pass as offset with the same query and filters when more hits remain within the first 10,000.',
      ),
    hits: z
      .array(
        z
          .object({
            identifier: z
              .string()
              .describe(
                'Internet Archive item identifier. One multi-volume item can appear in multiple hits.',
              ),
            title: z
              .union([
                z.string().describe('Single title.'),
                z.array(z.string().describe('Title value.')).describe('Multiple title values.'),
              ])
              .optional()
              .describe('Item title; unwrapped to a string when the index holds one value.'),
            creator: z
              .union([
                z.string().describe('Single creator name.'),
                z.array(z.string().describe('Creator name.')).describe('Multiple creator names.'),
              ])
              .optional()
              .describe('Creator or author name(s); unwrapped to a string when single-valued.'),
            date: z
              .union([
                z.string().describe('Single date.'),
                z.array(z.string().describe('Date value.')).describe('Multiple date values.'),
              ])
              .optional()
              .describe('Publication date(s); unwrapped to a string when single-valued.'),
            file: z
              .string()
              .optional()
              .describe(
                'Derived <file_basename>_djvu.txt filename for ia_search_inside or ia_get_text, present only when the indexed filename ends in _hocr_searchtext.txt.gz or _abbyy.gz. Not verified against the item manifest.',
              ),
            snippets: z
              .array(
                z
                  .string()
                  .describe('Raw OCR highlight snippet with paired highlight markers removed.'),
              )
              .describe('Highlight snippets for this hit; empty when absent.'),
          })
          .describe('A single indexed-file hit.'),
      )
      .describe('Matching indexed files for this slice.'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Combined notices for limit clamping, empty results (naming applied filters or an inverted year range), past-end offsets, reaching the 10,000-hit window while more matches exist, or the next offset.',
      ),
  },

  enrichmentTrailer: { notice: { render: (value) => escapeMarkdownInline(String(value)) } },

  errors: [
    {
      reason: 'invalid_mediatype',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'mediatype is not an Internet Archive media type or one of its recognized spellings.',
      recovery: `Set mediatype to one of ${MEDIATYPES.join(', ')}, or omit it to search every media type.`,
      severity: 'warning',
    },
    {
      reason: 'page_limit_exceeded',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'offset + min(limit, 100) exceeds 10,000, the last hit full-text search serves.',
      recovery:
        'Request an offset and limit within the first 10,000 hits, or narrow the query with mediatype, collection, year_from, or year_to filters.',
      severity: 'warning',
    },
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The query ends in an unpaired backslash, contains an ignored punctuation- or symbol-only term, or Full-Text Search rejected it with HTTP 400 and a user message.',
      recovery:
        'Fix the Lucene query syntax named in the message: close quotes and parentheses, double or drop a trailing backslash, and replace ignored punctuation- or symbol-only terms.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'search_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "Full-Text Search failed, returned HTTP 429, 5xx, a refused redirect, or a 4xx/400 without a user message, timed out, did not finish within the call's 55 s deadline (or IA_REQUEST_TIMEOUT_MS when longer), returned HTML or malformed JSON, set timed_out, omitted a hit identifier, or could not be reached (network error).",
      recovery:
        'Retry in a few minutes or narrow the query with filters; for metadata-only search without full text, use ia_search_items.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const deadline = startCallDeadline(ctx.signal);

    const requestedMediatype = input.mediatype?.trim();
    const mediatype = requestedMediatype
      ? MEDIATYPE_BY_SPELLING.get(requestedMediatype.toLowerCase())
      : undefined;
    if (requestedMediatype && !mediatype) {
      throw ctx.fail(
        'invalid_mediatype',
        `mediatype "${requestedMediatype}" is not an Internet Archive media type.`,
        ctx.recoveryFor('invalid_mediatype'),
      );
    }

    // Check the 10,000 window before pageSize so rejected calls never increment ia.page.clamped.
    const effectiveLimit = Math.min(input.limit, LIMIT_CAP);
    if (input.offset >= RESULT_WINDOW || input.offset + effectiveLimit > RESULT_WINDOW) {
      const remaining = RESULT_WINDOW - input.offset;
      const requested =
        input.limit > LIMIT_CAP ? `${input.limit} (capped at ${LIMIT_CAP})` : `${effectiveLimit}`;
      const message =
        remaining > 0
          ? `Offset ${input.offset} with limit ${requested} ends at ${(input.offset + effectiveLimit).toLocaleString('en-US')}, past the 10,000 results full-text search serves; at offset ${input.offset}, request limit ${remaining} or fewer.`
          : `Offset ${input.offset} is at or past the 10,000 results full-text search serves; request an offset below 10,000 or narrow the query.`;
      throw ctx.fail('page_limit_exceeded', message, ctx.recoveryFor('page_limit_exceeded'));
    }

    const { size: limit, notice: clampNotice } = pageSize(ctx, 'limit', input.limit, LIMIT_CAP);
    const requestedCollection = input.collection?.trim() || undefined;
    const collection = requestedCollection && collectionIdentifier(requestedCollection);

    const result = await getArchiveSearchService().searchFullText(
      {
        query: input.query,
        mediatype,
        collection,
        yearFrom: input.year_from,
        yearTo: input.year_to,
        limit,
        offset: input.offset,
      },
      ctx,
      deadline,
    );

    ctx.log.info('Full-text search completed', {
      query: input.query,
      totalMatches: result.totalMatches,
      returned: result.hits.length,
    });

    const next = input.offset + result.hits.length;
    const reachable = Math.min(result.totalMatches, RESULT_WINDOW);
    const nextOffset = result.hits.length > 0 && next < reachable ? next : undefined;

    const notices = clampNotice ? [clampNotice] : [];
    if (result.totalMatches === 0) {
      const applied = [
        mediatype !== undefined ? `mediatype "${mediatype}"` : undefined,
        collection !== undefined ? `collection "${collection}"` : undefined,
        input.year_from !== undefined ? `year_from ${input.year_from}` : undefined,
        input.year_to !== undefined ? `year_to ${input.year_to}` : undefined,
      ].filter((entry): entry is string => entry !== undefined);
      const remedy =
        input.year_from !== undefined &&
        input.year_to !== undefined &&
        input.year_from > input.year_to
          ? '; year_from is after year_to, so swap them or correct one.'
          : '. Try broader search terms, remove filters, or verify the Lucene query syntax.';
      notices.push(
        `No items matched "${input.query}"${applied.length > 0 ? ` with ${applied.join(', ')}` : ''}${remedy}`,
      );
    } else if (result.hits.length === 0) {
      notices.push(
        `Offset ${input.offset} is past the last match. Use an offset below ${reachable}.`,
      );
    } else if (next >= RESULT_WINDOW && result.totalMatches > RESULT_WINDOW) {
      notices.push(
        `Reached the 10,000-hit window of ${result.totalMatches.toLocaleString('en-US')} total matches; narrow the query with mediatype, collection, year_from, or year_to to retrieve more.`,
      );
    } else if (nextOffset !== undefined) {
      notices.push(`Pass offset ${nextOffset} for the next page.`);
    }

    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      total_matches: result.totalMatches,
      ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
      hits: result.hits,
    };
  },

  format(result) {
    const lines: string[] = [
      `**Total Matches:** ${result.total_matches} (${result.hits.length} shown)`,
    ];
    if (result.next_offset !== undefined) lines.push(`**Next Offset:** ${result.next_offset}`);
    lines.push('');
    for (const hit of result.hits) {
      pushItemHeading(lines, hit.title, hit.identifier, 2);
      lines.push(`**Identifier:** ${escapeMarkdownInline(hit.identifier)}`);
      if (hit.creator !== undefined) pushLabelledField(lines, 'Creator', hit.creator);
      if (hit.date !== undefined) pushLabelledField(lines, 'Date', hit.date);
      if (hit.file !== undefined) lines.push(`**File:** ${escapeMarkdownInline(hit.file)}`);
      if (hit.snippets.length > 0) {
        if (lines.at(-1) !== '') lines.push('');
        lines.push('**Snippets:**', '');
        for (const snippet of hit.snippets) lines.push(`- ${escapeMarkdownInline(snippet)}`);
        lines.push('');
      } else if (lines.at(-1) !== '') {
        lines.push('');
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
