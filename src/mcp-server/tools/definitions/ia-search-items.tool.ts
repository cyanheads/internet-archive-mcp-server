/**
 * @fileoverview Tool for searching the Internet Archive library (125M+ items).
 * @module mcp-server/tools/definitions/ia-search-items
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';
import { pageSizeInput } from '@/config/server-config.js';
import { pushItemHeading, pushLabelledField } from '@/mcp-server/tools/labelled-field.js';
import { pageSize } from '@/mcp-server/tools/page-size.js';
import {
  collectionIdentifier,
  MEDIATYPE_BY_SPELLING,
  MEDIATYPES,
} from '@/mcp-server/tools/search-filters.js';
import { getArchiveSearchService } from '@/services/archive-search/archive-search-service.js';
import type { IdentifierLookup } from '@/services/archive-search/types.js';
import { startCallDeadline } from '@/services/call-deadline.js';

/** Advanced Search serves no result past this one: it rejects any page with page × rows above it. */
const RESULT_WINDOW = 10_000;

/** Results returned per call. A larger `rows` on page 1 is served at this cap. */
const ROWS_CAP = 2_500;

/** A single direction word on an unsigned field. Mixed markers stay with Advanced Search. */
const DIRECTED_SORT_KEY = /^([^\s:-][^\s:]*)(?:\s*:\s*|\s+)([a-z]+)$/i;
const DESCENDING_SORT_KEY = /^-([^\s:-][^\s:]*)$/;

/** A sort key of one field, optionally followed by whitespace and asc or desc in any case. */
const SORT_KEY = /^(\S+)(?:\s+(asc|desc))?$/i;

/** A field as sent: random, which Advanced Search accepts only in lowercase, lowercased; any other as given. */
const sortField = (field: string): string => (field.toLowerCase() === 'random' ? 'random' : field);

/**
 * `sort` as Advanced Search reads it, with the fields it named no direction for. Advanced Search
 * honors desc only in lowercase after one space: it sorts `DESC`, `Desc`, a doubled space, and a
 * field with no direction ascending, and answers a tab with `[UNSUPPORTED_SORT]`. It reads
 * `-<field>` and `<field>:desc` as descending, but `<field>:DESC` and a colon with whitespace
 * around it ascending, and rejects random in any case but lowercase. Each comma-separated key is
 * trimmed; `-<field>` is sent as `<field> desc`, a field and its direction after whitespace or a
 * colon as `<field> asc` or `<field> desc`, random lowercase, and a lone field other than random
 * as `<field> asc`, what Advanced Search does with it anyway. Normalize full direction words too,
 * rejecting an unknown word before the Archive silently orders the field ascending.
 */
function normalizeSort(
  sort: string,
): { sort: string; undirected: string[] } | { invalidKey: string } {
  const undirected: string[] = [];
  const keys: string[] = [];
  for (const raw of sort.split(',')) {
    const key = raw.trim();
    const [, name, word] = DIRECTED_SORT_KEY.exec(key) ?? [];
    if (name && word) {
      const direction = word.toLowerCase();
      if (direction === 'asc' || direction === 'ascending') keys.push(`${sortField(name)} asc`);
      else if (direction === 'desc' || direction === 'descending')
        keys.push(`${sortField(name)} desc`);
      else return { invalidKey: key };
      continue;
    }
    const descending = DESCENDING_SORT_KEY.exec(key)?.[1];
    if (descending) {
      keys.push(`${sortField(descending)} desc`);
      continue;
    }
    const [, field, direction] = SORT_KEY.exec(key) ?? [];
    if (!field) keys.push(key);
    else if (direction) keys.push(`${sortField(field)} ${direction.toLowerCase()}`);
    else if (sortField(field) === 'random') keys.push('random');
    else {
      undirected.push(field);
      keys.push(`${field} asc`);
    }
  }
  return { sort: keys.join(','), undirected };
}

/** Quoted values, comma-separated. */
const quoted = (values: string[]): string => values.map((v) => `"${v}"`).join(', ');

export const iaSearchItems = tool('ia_search_items', {
  title: 'Search Internet Archive Items',
  description:
    'Search the Internet Archive library (125M+ items) using the Advanced Search (Solr) API. Filter by media type (texts, audio, movies, software, image, etc.), collection, creator, publication date range, and language. Sort by views (downloads, the default), date, title, or random. Supports pagination via page/rows. Returns identifiers, titles, creators (the first 10, with creator_count when a record lists more), media types, publication dates, upload dates (publicdate), volumes (volume), languages (language), views (downloads), average review ratings (avg_rating) for rated reviews only and review counts (num_reviews) including unrated reviews, collections (without fav- favorites lists), whether the item is access-restricted (access_restricted — item-level, such as a lending library; download refusal is per file, see private in ia_get_item), total_found, and current page/rows for pagination context. The effective_query and ordered effective_sort show the search sent to the Archive. Use ia_get_item with a returned identifier to get full metadata and file manifests. To search inside the full text of items across the library, use ia_search_full_text.',
  annotations: { readOnlyHint: true, openWorldHint: true },

  input: z.object({
    query: z
      .string()
      .trim()
      .min(1, 'Must not be blank — provide search terms or a Solr query.')
      .max(
        2_047,
        'Must be 2,047 characters or fewer — the longest query Advanced Search accepts, filters included.',
      )
      .describe(
        'Solr query string. Supports field prefixes such as title:"war and peace", creator:dickens, subject:history. Plain keywords search all fields. Matched typographic double quotes (curly quotes, guillemets, fullwidth double quotes) outside straight-quoted phrases are normalized to straight quotes and echoed in effective_query. Put a URL in quotes. Use *:* for filters alone. Avoid punctuation- or symbol-only terms with filters, beside another clause when quoted, or in text fields such as title. At most 2,047 characters, a limit the filters below also count toward.',
      ),
    mediatype: z
      .string()
      .optional()
      .describe(
        'Filter by media type: texts, movies, audio, software, image, data, web, collection, etree (live concert recordings), or account. Case-insensitive; text, book, and books mean texts, movie, video, and videos mean movies, images means image, and collections means collection. Any other value is rejected.',
      ),
    collection: z
      .string()
      .optional()
      .describe(
        'Filter to items within a collection, given by identifier, e.g. "gutenberg" or "librivoxaudio", or by its archive.org details URL, e.g. https://archive.org/details/gutenberg. Collection identifiers are case-sensitive; when a non-inverted search returns zero results, the server runs one lookup for an identifier differing only by letter case, reruns once if a single match exists (with a notice), or notes when none or several match. Does not apply to collection: clauses inside query.',
      ),
    creator: z
      .string()
      .optional()
      .describe(
        'Filter by creator name, e.g. "Charles Dickens". Matches a creator holding every word of the name close together, in any order and case-insensitively, so "Charles Dickens" also finds "Dickens, Charles, 1812-1870" and "Charles John Huffam Dickens". For an exact phrase, put creator:"Charles Dickens" in query instead. Must contain a letter or digit.',
      ),
    date_from: z
      .string()
      .optional()
      .describe(
        'Inclusive start of a range on the publication date (date): YYYY, YYYY-MM, or YYYY-MM-DD. A year or month starts on its first day; blank means no lower bound. Must be a real Gregorian date. An item with no date never matches. For an upload-time range, put publicdate in query instead, e.g. publicdate:[2026-11-01 TO 2026-11-21]; a bare upper date covers its whole day.',
      ),
    date_to: z
      .string()
      .optional()
      .describe(
        'Inclusive end of a range on the publication date (date): YYYY, YYYY-MM, or YYYY-MM-DD. A year or month ends on its last day; blank means no upper bound. Must be a real Gregorian date. An item with no date never matches. For an upload-time range, put publicdate in query instead, e.g. publicdate:[2026-11-01 TO 2026-11-21]; a bare upper date covers its whole day.',
      ),
    language: z
      .string()
      .optional()
      .describe(
        'Filter by language: an ISO 639-1, ISO 639-2, or discontinued MARC code, or an English name, e.g. "eng", "en", "English", or "fre". Case-insensitive. A known language matches records under any of its codes and names ("fr" also finds "fre", "fra", and "French"), except a two-letter code that is also an English word (am, an, as, be, he, hi, is, it, my, no, or, so, to), matched only when it is the value given; any other value is matched as given. For a single spelling, put language:"eng" in query instead. Must contain a letter or digit.',
      ),
    sort: z
      .string()
      .optional()
      .describe(
        'Sort order in Solr format: a sortable field followed by asc or desc, e.g. "downloads desc", "date asc", "publicdate desc", "titleSorter asc", or "random"; "-downloads" and "downloads:desc" also mean "downloads desc". The field downloads orders by views. Supply asc or desc in any case after whitespace or a colon. The server also accepts ascending, descending and random in any case. It sends directions and random lowercase, and a field with no direction sorts ascending, with a notice. Default: "downloads desc". Advanced Search has no relevance sort. Except under random, results tied under the sort are ordered by identifier, so consecutive pages neither repeat nor skip an item.',
      ),
    rows: pageSizeInput(ROWS_CAP)
      .default(50)
      .describe(
        'Results per page (default 50, up to 2,500). By default page 1 serves a larger request at 2,500 with a notice. Later pages reject larger values because changing rows would move the starting offset.',
      ),
    page: z
      .number()
      .int()
      .min(1)
      .default(1)
      .describe(
        'Page number (1-indexed). Combine with rows for pagination. Advanced Search serves only the first 10,000 results, so page × rows ≤ 10,000 (page 4 at 2,500 rows, page 200 at 50).',
      ),
  }),

  output: z.object({
    items: z
      .array(
        z
          .object({
            identifier: z
              .string()
              .describe('Internet Archive item identifier. Use with ia_get_item.'),
            title: z
              .union([
                z.string().describe('Single title.'),
                z.array(z.string().describe('Title value.')).describe('Multiple title values.'),
              ])
              .optional()
              .describe('Item title; a few records carry a list, relayed as received.'),
            creator: z
              .union([
                z.string().describe('Single creator name.'),
                z.array(z.string().describe('Creator name.')).describe('Multiple creator names.'),
              ])
              .optional()
              .describe('Creator or author name(s) — the first 10 when the record lists more.'),
            creator_count: z
              .number()
              .optional()
              .describe(
                'Total creators on the record, present only when creator lists the first 10; ia_get_item returns them all.',
              ),
            mediatype: z.string().optional().describe('Media type (texts, audio, movies, etc.).'),
            date: z
              .union([
                z.string().describe('Single date.'),
                z.array(z.string().describe('Date value.')).describe('Multiple date values.'),
              ])
              .optional()
              .describe('Publication date; a few records carry a list, relayed as received.'),
            publicdate: z
              .union([
                z.string().describe('Single public date.'),
                z
                  .array(z.string().describe('Public date value.'))
                  .describe('Multiple public date values.'),
              ])
              .optional()
              .describe(
                'When the item became public on the Archive (its upload time), ISO 8601 in UTC as Advanced Search returns it, e.g. 2014-10-24T16:15:43Z; the value a publicdate sort orders by. Omitted when the record has none.',
              ),
            volume: z
              .union([
                z.string().describe('Single volume designation.'),
                z
                  .array(z.string().describe('Volume designation.'))
                  .describe('Multiple volume designations.'),
              ])
              .optional()
              .describe(
                'Volume designation when provided (e.g. "2", "v.6", "ser. 3, v. 10 (1912-16)"); a few records carry a list (e.g. ["1931", "18"]), relayed as received.',
              ),
            language: z
              .union([
                z.string().describe('Single language.'),
                z.array(z.string().describe('Language.')).describe('Multiple languages.'),
              ])
              .optional()
              .describe('Language(s) of the item when provided.'),
            downloads: z
              .number()
              .optional()
              .describe(
                'All-time views, including playback and file downloads, counted once per user per item per day.',
              ),
            avg_rating: z
              .number()
              .optional()
              .describe(
                'Average of rated reviews only, 0 to 5. Zero with a positive review count means none were rated. Omitted when unavailable in the index.',
              ),
            num_reviews: z
              .number()
              .optional()
              .describe(
                'Total number of reviews, including unrated reviews. Omitted when unavailable in the index. Use ia_get_item with max_reviews to read review text.',
              ),
            collection: z
              .union([
                z.string().describe('Single collection identifier.'),
                z
                  .array(z.string().describe('Collection identifier.'))
                  .describe('Multiple collection identifiers.'),
              ])
              .optional()
              .describe(
                'Collection(s) this item belongs to, in upstream order. Per-account favorites lists (fav-<account>) are left out; omitted when nothing else remains.',
              ),
            access_restricted: z
              .literal(true)
              .optional()
              .describe(
                'Present when the item is in an access-restricted collection, such as a lending library. Whether a download is refused is per file: see each file’s private in ia_get_item.',
              ),
          })
          .describe('A single Internet Archive item.'),
      )
      .describe('Items matching the search query.'),
    total_found: z.number().describe('Total number of matching items across all pages.'),
    page: z.number().describe('Current page number (1-indexed).'),
    rows: z
      .number()
      .describe(
        'Rows per page applied: the requested rows, or 2,500 when a larger value was capped.',
      ),
  }),

  enrichment: {
    effective_query: z
      .string()
      .describe('Exact q sent to Advanced Search. Reuse it as query without the original filters.'),
    effective_sort: z
      .array(z.string().describe('One sort[] value.'))
      .describe('Ordered sort[] parameters, including any identifier tie-break.'),
    truncated: z
      .boolean()
      .optional()
      .describe('True when rows above 2,500 was served at 2,500 and more results remain.'),
    shown: z.number().optional().describe('Number of items returned.'),
    cap: z.number().optional().describe('The per-call cap applied to rows (2,500).'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when a collection identifier was matched under a different letter case (naming both spellings), when the page came back empty — nothing matched (naming every filter applied, and noting when a collection is absent from the search index or has several case-variant matches), or the requested page is past the last page of results — when rows was capped, naming the rows and page that continue, and when a sort field had no direction and was sent ascending; when several apply, this one string holds them all.',
      ),
  },

  enrichmentTrailer: {
    effective_query: {
      render: (value) => `**Effective query:**\n${markdown().codeBlock(value).build()}`,
    },
    effective_sort: {
      render: (values) =>
        `**Effective sort:**\n${values.map((value) => markdown().codeBlock(value).build()).join('\n')}`,
    },
    notice: { render: (value) => escapeMarkdownInline(String(value)) },
  },

  errors: [
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'date_from or date_to is not a real Gregorian year, month, or date.',
      recovery:
        'Set the named date_from or date_to field to YYYY, YYYY-MM, or YYYY-MM-DD with a real Gregorian date, or omit it to leave that side unbounded.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_mediatype',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'mediatype is not an Internet Archive media type or one of its recognized spellings.',
      recovery: `Set mediatype to one of ${MEDIATYPES.join(', ')}, or omit it to search every media type.`,
      severity: 'warning',
    },
    {
      reason: 'invalid_filter',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'creator or language has no letter or digit, so Advanced Search would ignore it and match every item.',
      recovery:
        'Give the named creator or language filter a value with at least one letter or digit, or omit it to search without that filter.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'page_limit_exceeded',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'page × rows exceeds 10,000, the last result Advanced Search serves.',
      recovery:
        'Request a page at or below the last reachable one named in the message, or narrow the query with filters (mediatype, collection, creator, date range) or a different sort so the results you need fall within the first 10,000.',
      severity: 'warning',
    },
    {
      reason: 'rows_over_cap',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'rows is above 2,500 on a page after the first.',
      recovery:
        'Use the same rows value of 2,500 or fewer on every page so the results do not overlap or skip a block.',
      severity: 'warning',
    },
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A query ends in an unpaired backslash, a punctuation- or symbol-only term would be ignored, a sort direction is unknown, or Advanced Search rejected the query syntax, an unquoted URL, the query length, or the sort field.',
      recovery:
        'Replace ignored punctuation or symbols with searchable terms or use the match-all query for filters alone. Fix the query named in the message: close every parenthesis, quote, and range bracket, double or drop a trailing backslash, write field prefixes as field:value, put a URL in quotes, keep the query and its filters within 2,047 characters, and sort by a sortable field such as downloads, date, publicdate, or titleSorter followed by asc or desc (ascending or descending).',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'search_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "Advanced Search failed, rate-limited the request, returned an unreadable response, timed out, did not finish within the call's 55 s deadline (the request timeout when that is longer), or could not be reached (network error).",
      recovery:
        'The search backend fails on a bare operator (AND, OR, NOT), an empty field prefix (title:), a doubled operator (AND AND), or &, %, /, !, or ; inside a word (AT&T, 100%, 1/2): quote such a phrase behind a field prefix (title:"AT&T") or replace the character with a space. A / in an identifier: or collection: value fails even quoted; no identifier holds one, so remove that clause. A query with none of these hit a backend fault; try a simpler query.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const deadline = startCallDeadline(ctx.signal);
    const svc = getArchiveSearchService();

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

    if (input.rows > ROWS_CAP && input.page > 1) {
      throw ctx.fail(
        'rows_over_cap',
        `rows ${input.rows} is above the cap of ${ROWS_CAP} per call, which only page 1 serves at the cap; page ${input.page} needs rows of ${ROWS_CAP} or fewer.`,
        ctx.recoveryFor('rows_over_cap'),
      );
    }
    const { size: rows, notice } = pageSize(ctx, 'rows', input.rows, ROWS_CAP);
    if (input.page * rows > RESULT_WINDOW) {
      throw ctx.fail(
        'page_limit_exceeded',
        `Page ${input.page} at ${rows} per page ends at result ${(input.page * rows).toLocaleString('en-US')}, past the 10,000 results Advanced Search serves; the last reachable page at ${rows} per page is ${Math.floor(RESULT_WINDOW / rows)}.`,
        ctx.recoveryFor('page_limit_exceeded'),
      );
    }

    const requestedCollection = input.collection?.trim() || undefined;
    const inputCollection = requestedCollection && collectionIdentifier(requestedCollection);
    let collection = inputCollection;
    const creator = input.creator?.trim() || undefined;
    const language = input.language?.trim() || undefined;
    const dateFrom = input.date_from?.trim() || undefined;
    const dateTo = input.date_to?.trim() || undefined;
    const requestedSort = input.sort?.trim();
    const sort = requestedSort ? normalizeSort(requestedSort) : undefined;
    if (sort && 'invalidKey' in sort) {
      throw ctx.fail(
        'invalid_query',
        `Unknown sort direction in "${sort.invalidKey}". Use asc or desc (ascending or descending).`,
        ctx.recoveryFor('invalid_query'),
      );
    }
    const searchParams = {
      query: input.query,
      mediatype,
      collection,
      creator,
      dateFrom,
      dateTo,
      language,
      sort: sort?.sort,
      rows,
      page: input.page,
    };
    let result = await svc.search(searchParams, ctx, deadline);

    let collectionCorrection: string | undefined;
    let collectionRemedy: string | undefined;
    if (inputCollection !== undefined && result.totalFound === 0 && !result.dateRangeInverted) {
      let lookup: IdentifierLookup | undefined;
      try {
        lookup = await svc.lookupIdentifiers(inputCollection, ctx, deadline, {
          collectionOnly: true,
        });
      } catch (err) {
        if (ctx.signal.aborted) throw err;
      }
      if (lookup && !lookup.exactPresent) {
        if (lookup.matches.length > 1) {
          collectionRemedy = `. No collection is named "${inputCollection}"; identifiers are case-sensitive. Matching collections: ${quoted(lookup.matches)}.`;
        } else if (!lookup.truncated) {
          const [stored] = lookup.matches;
          if (stored !== undefined) {
            try {
              result = await svc.search({ ...searchParams, collection: stored }, ctx, deadline);
              collection = stored;
              collectionCorrection = `No collection is named "${inputCollection}"; identifiers are case-sensitive, so this page searched "${stored}".`;
            } catch (err) {
              if (ctx.signal.aborted) throw err;
            }
          } else {
            collectionRemedy = `. No public collection named "${inputCollection}" is in the search index.`;
          }
        }
      }
    }

    ctx.log.info('Item search completed', {
      query: input.query,
      totalFound: result.totalFound,
      returned: result.items.length,
    });

    ctx.enrich({ effective_query: result.effectiveQuery, effective_sort: result.effectiveSort });

    // One notice per page: `enrich.notice` and `enrich.truncated` each replace the last.
    const notices: string[] = [];
    if (collectionCorrection) notices.push(collectionCorrection);
    if (notice) notices.push(notice);
    const capped = notice !== undefined && result.totalFound > rows;
    if (result.items.length === 0) {
      const applied = Object.entries({
        mediatype,
        collection,
        creator,
        language,
        date_from: dateFrom,
        date_to: dateTo,
      })
        .filter((entry): entry is [string, string] => entry[1] !== undefined)
        .map(([field, value]) => `${field} "${value}"`);
      // An inverted range matches nothing whatever else is sent, so the swap is the whole remedy.
      const remedy = result.dateRangeInverted
        ? '; date_from is after date_to, so swap them or correct one.'
        : (collectionRemedy ??
          '. Try broader search terms, remove filters, or verify the query syntax (Solr field prefixes: title:, creator:, subject:).');
      notices.push(
        result.totalFound > 0
          ? `Page ${result.page} is past the last page of ${result.totalFound.toLocaleString('en-US')} results at ${result.rows} per page; request page ${Math.ceil(result.totalFound / result.rows)} or lower.`
          : `No items matched "${input.query}"${applied.length > 0 ? ` with ${applied.join(', ')}` : ''}${remedy}`,
      );
    } else if (capped) {
      const total = result.totalFound;
      notices.push(
        `This page holds results 1–${result.items.length} of ${total.toLocaleString('en-US')}. Request rows: ${rows}, page: 2 for results ${rows + 1}–${Math.min(2 * rows, total)}.`,
      );
    }
    const undirected = sort?.undirected ?? [];
    if (undirected.length > 0) {
      notices.push(
        `sort gives no direction for ${quoted(undirected)}, so ${undirected.length === 1 ? 'it was' : 'they were'} sent as ${quoted(undirected.map((field) => `${field} asc`))}, ascending; add desc for descending, e.g. "${undirected[0]} desc".`,
      );
    }
    if (capped) {
      ctx.enrich.truncated({
        shown: result.items.length,
        cap: ROWS_CAP,
        guidance: notices.join(' '),
      });
    } else if (notices.length > 0) {
      ctx.enrich.notice(notices.join(' '));
    }

    return {
      items: result.items,
      total_found: result.totalFound,
      page: result.page,
      rows: result.rows,
    };
  },

  format: (result) => {
    const lines: string[] = [
      `**${result.total_found.toLocaleString()} total results** — Page ${result.page} (${result.items.length} shown, ${result.rows} per page)`,
      '',
    ];
    for (const item of result.items) {
      pushItemHeading(lines, item.title, item.identifier, 2);
      lines.push(`**Identifier:** ${escapeMarkdownInline(item.identifier)}`);
      if (item.mediatype) lines.push(`**Media Type:** ${escapeMarkdownInline(item.mediatype)}`);
      if (item.creator) {
        const cut =
          item.creator_count != null
            ? ` (${Array.isArray(item.creator) ? item.creator.length : 1} of ${item.creator_count}; ia_get_item lists all)`
            : '';
        pushLabelledField(lines, 'Creator', item.creator, cut);
      }
      if (item.date) pushLabelledField(lines, 'Date', item.date);
      if (item.publicdate) pushLabelledField(lines, 'Public Date', item.publicdate);
      if (item.volume) pushLabelledField(lines, 'Volume', item.volume);
      if (item.language) pushLabelledField(lines, 'Language', item.language);
      if (item.downloads != null) lines.push(`**Views:** ${item.downloads.toLocaleString()}`);
      // As written, not toLocaleString(), which rounds to three decimals.
      if (item.avg_rating != null) lines.push(`**Average Rating:** ${item.avg_rating}`);
      if (item.num_reviews != null) lines.push(`**Reviews:** ${item.num_reviews.toLocaleString()}`);
      if (item.collection) pushLabelledField(lines, 'Collection', item.collection);
      if (item.access_restricted) lines.push('**Access Restricted:** true');
      // A list of two or more values already ends with the blank line between items.
      if (lines.at(-1) !== '') lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
