/**
 * @fileoverview Search an Archive volume's OCR index for page citations.
 * @module mcp-server/tools/definitions/ia-search-inside
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { pageSizeInput } from '@/config/server-config.js';
import { pageSize } from '@/mcp-server/tools/page-size.js';
import { getArchiveMetadataService } from '@/services/archive-metadata/archive-metadata-service.js';
import { requireItemReference } from '@/services/archive-metadata/item-reference.js';
import { startCallDeadline } from '@/services/call-deadline.js';

const MAX_MATCHES = 2_000;

/** BookReader index hits identify scans. Text file offsets belong to ia_get_text. */
export const iaSearchInside = tool('ia_search_inside', {
  title: 'Search Inside an Internet Archive Book',
  description:
    'Find passages in one volume’s BookReader OCR index and open the scans to check or cite them. Each call searches one volume only; when an item has several DjVuTXT files and no file is named, the first is searched with a notice giving the count. Returns snippets, scan leaves, reader links and printed page labels where available. Matches can share a leaf. Pass leaf and source_file (as file) to ia_get_text to read one scan. For a literal phrase in the downloaded text and character offsets, use ia_get_text with find.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    identifier: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Use a case-sensitive identifier from ia_search_items such as prideprejudice00aust or an item URL such as https://archive.org/details/prideprejudice00aust. If the item is missing, a unique case variant returns the stored identifier with a notice. The recovery hint lists multiple matches. Dark items are excluded from correction.',
      ),
    query: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Nonblank terms to search for in the BookReader index, e.g. Abrahamsen. Every word or quoted phrase must occur somewhere in the volume (volume-level AND), then each passage holding any one of them is a match (passage-level OR). Use double quotes for a phrase, e.g. "Pemberley House"; AND is searched literally as the word "and". Matched typographic double quotes (curly quotes, guillemets, fullwidth double quotes) outside straight-quoted phrases are normalized to straight quotes.',
      ),
    file: z
      .string()
      .optional()
      .describe(
        'DjVuTXT filename from ia_get_item, e.g. "Strabo 02 Geography 3-5_djvu.txt". An exact name wins. Otherwise a unique Unicode NFC match uses the stored spelling. Case and accents matter. Each call searches one volume only. When omitted or blank, uses the file named by a download, stream or storage URL, otherwise the first DjVuTXT with a count when several are listed.',
      ),
    limit: pageSizeInput(MAX_MATCHES)
      .default(20)
      .describe(
        'Matches per call (default 20). By default a larger request than 2,000 is served at 2,000 with a notice.',
      ),
    offset: z
      .number()
      .int()
      .nonnegative()
      .default(0)
      .describe('Number of matches to skip (default 0). Pass next_offset to continue.'),
  }),
  output: z.object({
    identifier: z.string().describe('Internet Archive item identifier.'),
    source_file: z.string().describe('DjVuTXT filename of the searched volume.'),
    total_matches: z.number().describe('Number of matches BookReader returned before paging.'),
    next_offset: z
      .number()
      .optional()
      .describe('Pass as offset with the same query and volume when more matches remain.'),
    matches: z
      .array(
        z
          .object({
            text: z.string().describe('OCR snippet with paired BookReader match markers removed.'),
            leaf: z
              .number()
              .describe('Scan leaf number, independent of display order and printed pagination.'),
            printed_page: z
              .string()
              .optional()
              .describe('Printed page label when the volume maps this leaf to a page.'),
            reader_url: z.string().describe('BookReader link to this scan in the selected volume.'),
          })
          .describe('One index match.'),
      )
      .describe('Matches in BookReader order, including repeated leaves.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'An identifier matched under a different letter case (naming both spellings), page limit clamp, outcome guidance (no-match, past-end offset, or next offset), phrase-quoting guidance when an unquoted multi-word query returns matches, and — when no file was named on an item with several DjVuTXT files (one call covers one volume) — the count of listed DjVuTXT files, the searched filename, and how to list and search another.',
      ),
  },
  enrichmentTrailer: { notice: { render: (value) => escapeMarkdownInline(String(value)) } },
  errors: [
    {
      reason: 'invalid_identifier',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      severity: 'warning',
      when: 'The reference is neither an item identifier nor an archive.org item URL.',
      recovery: 'Pass an identifier from ia_search_items or its archive.org details URL.',
    },
    {
      reason: 'item_not_found',
      code: JsonRpcErrorCode.NotFound,
      thrownBy: 'service',
      severity: 'warning',
      when: 'The item is unknown or dark.',
      recovery: 'Check the identifier with ia_search_items and choose a public item.',
    },
    {
      reason: 'invalid_file',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      severity: 'warning',
      when: 'The requested file is absent from the manifest, ambiguous after Unicode normalization, or not DjVuTXT.',
      recovery:
        'List files with ia_get_item and format "DjVuTXT", then pass an exact filename as file.',
    },
    {
      reason: 'no_text_file',
      code: JsonRpcErrorCode.NotFound,
      thrownBy: 'service',
      severity: 'warning',
      when: 'No DjVuTXT is listed or BookReader reports missing OCR.',
      recovery:
        'Check ia_get_item for other formats or search downloadable text with ia_get_text and find.',
    },
    {
      reason: 'download_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      thrownBy: 'service',
      severity: 'warning',
      when: 'BookReader denied access with HTTP 401 or 403.',
      recovery:
        'Check access on the Archive website or choose a public volume. For a restricted collection, try ia_search_full_text with the bare item identifier, e.g. identifier:"polksseattleking0000vari" AND "Fremont Seattle Public Library"~5. Proximity allows gaps and reordering. Indexed volumes may yield short snippets without scan numbers. Hits, full text and complete coverage are not guaranteed.',
    },
    {
      reason: 'archive_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      when: 'The Archive request failed, timed out, reported an unindexed volume, or returned incomplete or unusable data.',
      recovery: 'Retry later or use ia_get_text with find to search the downloadable file.',
    },
  ],
  async handler(input, ctx) {
    const deadline = startCallDeadline(ctx.signal);
    const { identifier, file } = requireItemReference(input.identifier, ctx);
    const { size, notice } = pageSize(ctx, 'limit', input.limit, MAX_MATCHES);
    const {
      query: normalizedQuery,
      volumeCount,
      ...page
    } = await getArchiveMetadataService().searchInside(
      {
        identifier,
        file: input.file?.trim() ? input.file : file,
        query: input.query,
        offset: input.offset,
        limit: size,
      },
      ctx,
      deadline,
    );
    const next = input.offset + page.matches.length;
    const notices: string[] = [];
    if (page.identifier !== identifier) {
      notices.push(
        `No item is named "${identifier}"; identifiers are case-sensitive, so this searched "${page.identifier}".`,
      );
    }
    if (notice) notices.push(notice);
    if (!page.total_matches) {
      notices.push(
        'No matches in this volume’s index. Drop a word the volume may not contain, check the spelling, or check the OCR with ia_get_text.',
      );
    } else if (!page.matches.length) {
      notices.push(
        `Offset ${input.offset} is past the last match. Use an offset below ${page.total_matches}.`,
      );
    } else if (next < page.total_matches) {
      notices.push(`Pass offset ${next} for the next page.`);
    }
    if (page.matches.length > 0) {
      const trimmed = normalizedQuery.trim();
      if (/\s/.test(trimmed) && !trimmed.includes('"')) {
        notices.push(
          'Each match can hold just one of the words; use double quotes to search for the phrase.',
        );
      }
    }
    if (volumeCount !== undefined) {
      notices.push(
        `This item lists ${volumeCount} DjVuTXT files; only "${page.source_file}" was searched. Call ia_get_item with format "DjVuTXT" to list them, then pass another filename as file to search it.`,
      );
    }
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return { ...page, ...(next < page.total_matches && { next_offset: next }) };
  },
  format(result) {
    const lines = [
      `**Identifier:** ${escapeMarkdownInline(result.identifier)}`,
      `**Source File:** ${escapeMarkdownInline(result.source_file)}`,
      `**Total Matches:** ${result.total_matches}`,
    ];
    if (result.next_offset !== undefined) lines.push(`**Next Offset:** ${result.next_offset}`);
    for (const match of result.matches) {
      const label = match.printed_page
        ? ` · Printed page ${escapeMarkdownInline(match.printed_page)}`
        : '';
      lines.push(
        '',
        `${markdownLink(`Leaf ${match.leaf}`, match.reader_url)}${label}`,
        '',
        escapeMarkdownInline(match.text),
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
