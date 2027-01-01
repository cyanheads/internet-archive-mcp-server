/**
 * @fileoverview Find timed TV caption and radio transcript matches across programs.
 * @module mcp-server/tools/definitions/ia-search-broadcasts
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { pageSizeInput } from '@/config/server-config.js';
import { pushItemHeading, pushLabelledField } from '@/mcp-server/tools/labelled-field.js';
import { pageSize } from '@/mcp-server/tools/page-size.js';
import { getArchiveSearchService } from '@/services/archive-search/archive-search-service.js';
import { startCallDeadline } from '@/services/call-deadline.js';

const LIMIT_CAP = 100;
const WINDOW = 10_000;
const metadata = z
  .union([
    z.string().describe('Single value.'),
    z.array(z.string().describe('Indexed value.')).describe('Values in index order.'),
  ])
  .optional();

/** Search the two caption indexes independently, keeping the upstream page boundaries. */
export const iaSearchBroadcasts = tool('ia_search_broadcasts', {
  title: 'Search Internet Archive Broadcasts',
  description:
    'Find phrases in TV captions or radio transcripts across broadcasts. Returns snippets and timed links when available. Verify speakers and exact wording against the recording. The index total can exceed the rows available across all pages. Follow next_page even on a short page, keeping the same limit. Narrow by UTC date or TV channel to search within the first 10,000 matches. US evening broadcasts can fall on the next UTC day.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  inputAliases: { rows: 'limit' },
  input: z.object({
    query: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Caption or transcript terms. Quote an exact phrase, e.g. "endangerment finding". Use OR for alternatives.',
      ),
    medium: z
      .enum(['tv', 'radio'])
      .default('tv')
      .describe('Search TV captions (default) or radio speech transcripts.'),
    channel: z
      .string()
      .optional()
      .describe(
        'TV channel code such as CSPAN or CNNW. Omit for radio or to include all channels.',
      ),
    date_from: z
      .string()
      .optional()
      .describe('First UTC day, inclusive (YYYY, YYYY-MM or YYYY-MM-DD). Omit for no lower bound.'),
    date_to: z
      .string()
      .optional()
      .describe(
        'Last UTC day, inclusive (YYYY, YYYY-MM or YYYY-MM-DD). Include the next day for US evening broadcasts. Omit for no upper bound.',
      ),
    sort: z
      .enum(['relevance', 'date:asc', 'date:desc'])
      .default('relevance')
      .describe(
        'Rank by relevance (default), earliest date first (date:asc) or latest first (date:desc).',
      ),
    limit: pageSizeInput(LIMIT_CAP)
      .default(10)
      .describe(
        'Matches requested per page (default 10, maximum 100). Larger values are capped with a notice on page 1 unless strict limits apply.',
      ),
    page: z
      .int()
      .positive()
      .default(1)
      .describe('One-based page, default 1. Keep page × limit at or below 10,000.'),
  }),
  output: z.object({
    total_found: z
      .int()
      .nonnegative()
      .describe('Index matches, which can exceed the total number of hits returned across pages.'),
    page: z.int().positive().describe('Page requested, starting at 1.'),
    limit: z.int().positive().describe('Effective page size after any cap.'),
    next_page: z
      .int()
      .positive()
      .optional()
      .describe('Next reachable page. Pass as page with the same effective limit and filters.'),
    hits: z
      .array(
        z
          .object({
            identifier: z
              .string()
              .describe('Archive item identifier. Pass to ia_get_item for program metadata.'),
            title: metadata.describe(
              'Program title as indexed. May include the local air date and time.',
            ),
            channel: metadata.describe(
              'Channel from the indexed creator field, often absent for radio.',
            ),
            date: metadata.describe(
              'Indexed UTC day of the broadcast, which may differ from the local date.',
            ),
            start_seconds: z
              .number()
              .nonnegative()
              .optional()
              .describe(
                'Position in seconds from the start of the recording. Radio offsets may be fractional.',
              ),
            clip_url: z
              .string()
              .optional()
              .describe('Archive player link for the match. Playback availability varies.'),
            snippets: z
              .array(z.string().describe('Caption or transcript excerpt.'))
              .describe(
                'Match excerpts with paired highlights removed. Empty when the index returned none.',
              ),
          })
          .describe('A matching broadcast.'),
      )
      .describe('Hits in index order. A short page can still have a next_page.'),
  }),
  enrichment: {
    truncated: z
      .boolean()
      .optional()
      .describe('True if the requested size was capped and more matches remain.'),
    shown: z.number().optional().describe('Hits returned on the capped page.'),
    cap: z.number().optional().describe('Maximum page size applied.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Page size adjustments, incomplete coverage, paging limits, UTC date guidance or why a page is empty.',
      ),
  },
  enrichmentTrailer: { notice: { render: (value) => escapeMarkdownInline(String(value)) } },
  errors: [
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A UTC date is invalid or date_from falls after date_to.',
      recovery: 'Use real YYYY, YYYY-MM or YYYY-MM-DD dates with date_from no later than date_to.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_channel',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A channel was supplied for radio or has no letter or digit.',
      recovery: 'Omit channel for radio or use medium tv with a channel code such as CSPAN.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'An ignored term, trailing unpaired backslash or malformed search expression was supplied.',
      recovery: 'Use words or a quoted phrase. Check parentheses, quotes and trailing backslashes.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'page_limit_exceeded',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The requested page extends beyond the first 10,000 results.',
      recovery: 'Use an earlier page or narrow the search by date and start on page 1.',
      severity: 'warning',
    },
    {
      reason: 'limit_over_cap',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'A page after the first requests more than 100 matches.',
      recovery: 'Keep the same limit of 100 or fewer on every page.',
      severity: 'warning',
    },
    {
      reason: 'search_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The broadcast index failed, returned unreadable results, timed out or limited requests.',
      recovery: 'Retry later or narrow the query by date. Follow any wait guidance.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const deadline = startCallDeadline(ctx.signal);
    const { page } = input;
    if (page > 1 && input.limit > LIMIT_CAP)
      throw ctx.fail(
        'limit_over_cap',
        'A limit above 100 can only be capped on the first page.',
        ctx.recoveryFor('limit_over_cap'),
      );
    if (page * Math.min(input.limit, LIMIT_CAP) > WINDOW)
      throw ctx.fail(
        'page_limit_exceeded',
        'Broadcast Search serves only the first 10,000 matches.',
        ctx.recoveryFor('page_limit_exceeded'),
      );
    const { size: limit, notice } = pageSize(ctx, 'limit', input.limit, LIMIT_CAP);
    const { canExtendDate, ...result } = await getArchiveSearchService().searchBroadcasts(
      { ...input, limit },
      ctx,
      deadline,
    );
    const notices = notice ? [notice] : [];
    const remaining = result.total_found - (page - 1) * limit;
    if (!result.total_found) notices.push('No matches. Try broader terms or remove filters.');
    else if (remaining <= 0)
      notices.push('This page is past the last match. Request an earlier page.');
    else if (result.hits.length < Math.min(limit, remaining))
      notices.push(
        'The index returned fewer hits than expected. Reading every page may still leave gaps.',
      );
    if (page === 1 && canExtendDate && result.hits.length < limit)
      notices.push(
        'For a US evening broadcast, try extending date_to by one day. The index uses UTC days.',
      );
    const more = remaining > limit;
    const next = more && (page + 1) * limit <= WINDOW;
    if (more && !next)
      notices.push('The next page exceeds the 10,000-match window. Narrow the search by date.');
    if (notice && more) {
      ctx.enrich.truncated({
        shown: result.hits.length,
        cap: LIMIT_CAP,
        guidance: notices.join(' '),
      });
    } else if (notices.length) ctx.enrich.notice(notices.join(' '));
    return { ...result, page, limit, ...(next && { next_page: page + 1 }) };
  },
  format(result) {
    const lines = [
      `**Index matches:** ${result.total_found} — Page ${result.page} (${result.hits.length} shown, ${result.limit} per page)`,
    ];
    if (result.next_page !== undefined) lines.push(`**Next Page:** ${result.next_page}`);
    for (const hit of result.hits) {
      lines.push('');
      pushItemHeading(lines, hit.title, hit.identifier, 2);
      lines.push(`**Identifier:** ${escapeMarkdownInline(hit.identifier)}`);
      if (hit.channel !== undefined) pushLabelledField(lines, 'Channel', hit.channel);
      if (hit.date !== undefined) pushLabelledField(lines, 'Date', hit.date);
      if (hit.start_seconds !== undefined) lines.push(`**Start:** ${hit.start_seconds} seconds`);
      if (hit.clip_url !== undefined)
        lines.push(`**Clip:** ${markdownLink(hit.clip_url, hit.clip_url)}`);
      if (hit.snippets.length) pushLabelledField(lines, 'Snippets', hit.snippets);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
