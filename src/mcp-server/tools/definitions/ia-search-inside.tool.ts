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
    'Find passages in one volume’s BookReader OCR index and open the scans to check or cite them. Returns snippets, scan leaves, reader links and printed page labels where available. Matches can share a leaf. For a literal phrase in the downloaded text and character offsets, use ia_get_text with find.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    identifier: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Item identifier from ia_search_items, e.g. prideprejudice00aust, or an archive.org item URL such as https://archive.org/details/prideprejudice00aust.',
      ),
    query: z
      .string()
      .trim()
      .min(1)
      .describe('Nonblank terms to search for in the BookReader index, e.g. Abrahamsen.'),
    file: z
      .string()
      .optional()
      .describe(
        'Exact DjVuTXT filename from ia_get_item, e.g. "Strabo 02 Geography 3-5_djvu.txt". When omitted or blank, use the file named by a download, stream or storage URL, otherwise the first DjVuTXT.',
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
      .describe('Page limit, next offset, or guidance when this page is empty.'),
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
      when: 'The requested file is absent from the manifest or is not DjVuTXT.',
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
      recovery: 'Check access to this volume on archive.org or choose a public volume.',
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
    const page = await getArchiveMetadataService().searchInside(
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
    const notices = notice ? [notice] : [];
    if (!page.total_matches)
      notices.push(
        'No matches in this volume’s index. Try fewer terms or check the OCR with ia_get_text.',
      );
    else if (!page.matches.length)
      notices.push(
        `Offset ${input.offset} is past the last match. Use an offset below ${page.total_matches}.`,
      );
    else if (next < page.total_matches) notices.push(`Pass offset ${next} for the next page.`);
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return { identifier, ...page, ...(next < page.total_matches && { next_offset: next }) };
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
