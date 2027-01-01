/**
 * @fileoverview Tool for finding Wayback Machine snapshots of a URL.
 * @module mcp-server/tools/definitions/ia-find-snapshots
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { pageSizeInput } from '@/config/server-config.js';
import { pageSize } from '@/mcp-server/tools/page-size.js';
import { startCallDeadline } from '@/services/call-deadline.js';
import type { CdxHistoryResult } from '@/services/wayback/types.js';
import { readCaptureTarget } from '@/services/wayback/wayback-capture-url.js';
import {
  cdxMatchType,
  type FetchHistoryParams,
  getWaybackService,
  WILDCARD_READING,
} from '@/services/wayback/wayback-service.js';
import { TIMESTAMP_FORMS, waybackTimestamp } from '@/services/wayback/wayback-timestamp.js';

const WAYBACK_WEB = 'https://web.archive.org/web';

/** CDX records returned per call. A larger history-mode `limit` is sent to CDX as this cap. */
const LIMIT_CAP = 10_000;

/** The `[field, value]` pairs of `fields` whose value is set, in order. */
const setFields = (fields: Record<string, string | undefined>): [string, string][] =>
  Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== undefined);

/**
 * Whether both bounds (CDX digits) are set and the period `from` names starts after the one `to`
 * names ends, a range CDX lists nothing for: `from` padded to 14 digits with 0 sorts after `to`
 * padded with 9. A bound that begins with the other names a period inside it, which never counts.
 */
const rangeInverted = (from: string | undefined, to: string | undefined): boolean =>
  from !== undefined && to !== undefined && from.padEnd(14, '0') > to.padEnd(14, '9');

/**
 * Why a history page holds no captures. Quote only values as sent to CDX (digits, a status
 * code, and a lowercased media type), never the URL: a notice renders as live Markdown.
 */
function emptyPageNotice(query: FetchHistoryParams, page: CdxHistoryResult): string {
  const matchType = cdxMatchType(query.url);
  const under = matchType === 'exact' ? '' : matchType;
  const bounds = setFields({ from: query.from, to: query.to });
  const filters = setFields({
    status_filter: query.statusFilter,
    mimetype_filter: query.mimetypeFilter,
  });
  const sent = [...bounds, ...filters];
  let why: string;
  if (page.resumeKey) {
    why = `This page holds no captures; pass this response's resume_key as resume_key for the next page.`;
  } else if (page.unconfirmed) {
    why = 'No matching captures could be confirmed on this page.';
  } else if (query.resumeKey) {
    why = 'No captures remain past this resume_key.';
  } else if (sent.length === 0) {
    why = under
      ? `No URL under this ${under} has captures.`
      : 'The Wayback Machine lists no captures of this URL.';
  } else {
    // An inverted range matches nothing whatever else is sent, so the swap is the whole remedy.
    const remedy = rangeInverted(query.from, query.to)
      ? 'from is after to, so swap them or correct one'
      : [
          ...(bounds.length > 0 ? [`widen ${bounds.map(([field]) => field).join(' and ')}`] : []),
          ...filters.map(([field]) => `remove ${field}`),
        ].join(', or ');
    why = `No captures ${under ? `under this ${under}` : 'of this URL'} match ${sent.map(([field, value]) => `${field} "${value}"`).join(', ')}; ${remedy}.`;
  }
  return why;
}

export const iaFindSnapshots = tool('ia_find_snapshots', {
  title: 'Find Wayback Machine Snapshots',
  description:
    'Find Wayback captures of a URL. Mode "closest" returns the nearest capture at any HTTP status, including redirects and archived errors, or the latest when undated. A notice warns when the result favors successful captures and a nearer non-2xx capture may exist. Use an exact URL here. A wildcard url, ending in "*" or starting with "*.", fails as wildcard_url. Mode "history" lists captures by date, status and media type. Daily collapse is the default. Choose "timestamp:14" for each distinct second, "digest" for changes or "urlkey" for one row per URL with available dates and counts. For the last successful capture by a date, use an exact URL with order "newest", to, status_filter "200" and limit 1; exact-URL filters include unchanged warc/revisit recaptures whose digest resolves to the filter. Continue with resume_key, even after a short page. History returns up to 10,000 rows per call and explains empty pages and omitted unresolved revisits in notice.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    url: z
      .string()
      .trim()
      .min(1, 'Must not be blank — provide the URL to look up.')
      .describe(
        'Original URL or Wayback capture URL such as a replay_url. History lists the original URL’s captures. Closest uses the embedded timestamp unless a conflicting timestamp causes ambiguous_timestamp. Wildcards apply to history mode only. With a url ending in "*", results sort by URL then time. "example.com/docs/*" includes /docs and its descendants, while "example.com/docs*" also includes siblings like /docs-old. "*.example.com" covers the domain and subdomains. Use oldest order for either wildcard. Closest mode fails either form as wildcard_url. Other stars are literal. Narrow a slow prefix to a deeper path or shorter date range.',
      ),
    mode: z
      .enum(['closest', 'history'])
      .describe(
        '"closest" finds one capture regardless of HTTP status and fails a wildcard url as wildcard_url. "history" lists matching captures in pages, including wildcard matches.',
      ),
    timestamp: z
      .string()
      .optional()
      .describe(
        'For closest mode, use 1–14 digits (YYYYMMDDHHMMSS or a prefix), an ISO 8601 date such as "2020-06-15" or a UTC date-time such as "2020-06-15T12:34:56Z". A prefix selects the capture nearest the period’s end. "2015" can reach January 2016. Omit or leave blank for the capture URL’s timestamp or, otherwise, the latest capture. Check notice for a preference for 2xx captures.',
      ),
    from: z
      .string()
      .optional()
      .describe(
        'Start of the date range (history mode only): 1–14 digits — YYYYMMDDHHMMSS or a prefix of it — or an ISO 8601 date or UTC date-time such as "2020-01-01". A prefix starts at the beginning of the period it names: "2015" is January 1, 2015.',
      ),
    to: z
      .string()
      .optional()
      .describe(
        'End of the date range (history mode only), in the same forms as from, and inclusive: a prefix ends at the end of the period it names, so "2015" reaches December 31, 2015, and "20231231" the end of that day.',
      ),
    status_filter: z
      .union([
        z.literal(''),
        z
          .string()
          .regex(/^\d{3}$/)
          .describe('3-digit HTTP status code.'),
      ])
      .optional()
      .describe(
        'Filter CDX results to a specific HTTP status code (history mode only). Must be a 3-digit numeric code. Example: "200" to return only successful captures. On exact-URL non-urlkey queries, unchanged "warc/revisit" recaptures are included with their resolved statuscode when their digest resolves unambiguously; unresolved revisits are dropped and counted in notice. Under collapse "urlkey" or a wildcard url, filtering matches original captures only.',
      ),
    mimetype_filter: z
      .union([
        z.literal(''),
        z
          .string()
          .max(255)
          // No `i` flag: JSON Schema's `pattern` drops it, so a client would reject "UNK".
          .regex(/^(?:[uU][nN][kK]|[\w!#$&^.+-]+\/[\w!#$&^.+-]+)$/)
          .describe('A media type as CDX lists it, e.g. "application/pdf", or "unk".'),
      ])
      .optional()
      .describe(
        'Filter CDX results to one media type (history mode only): "type/subtype" as CDX lists it, such as "application/pdf", matched in any case and whether or not CDX lists parameters after it, or "unk" for captures CDX recorded no usable type for. On exact-URL non-urlkey queries, unchanged "warc/revisit" recaptures are included (keeping mimetype "warc/revisit") when their digest resolves unambiguously to the requested type; unresolved revisits are dropped and counted in notice. Passing "warc/revisit" directly matches revisit rows without resolving their type away. Under collapse "urlkey" or a wildcard url, filtering matches original captures only. Applies alongside status_filter, before the collapse: with collapse "urlkey", a url ending in "*" lists each URL under the prefix that has an original capture of that type.',
      ),
    order: z
      .enum(['oldest', 'newest', ''])
      .optional()
      .describe(
        'History lists oldest first by default. For an exact URL, newest lists the latest capture of each collapsed run first. Omit or leave blank to keep a cursor’s order.',
      ),
    limit: pageSizeInput(LIMIT_CAP)
      .default(100)
      .describe(
        'Maximum number of CDX records to return (history mode only, default 100). One call returns at most 10,000. By default a larger request is served at 10,000 with a notice. Pass resume_key to continue.',
      ),
    collapse: z
      .union([
        z.literal(''),
        z
          .string()
          .regex(/^(?:timestamp:\d{1,2}|digest|urlkey)$/)
          .describe('A collapse key: "timestamp:N", "digest", or "urlkey".'),
      ])
      .optional()
      .describe(
        'Group consecutive captures. The status_filter applies before the collapse. Omitted or blank means "timestamp:8" (daily). "timestamp:N" groups by the first N digits (4 year, 6 month, 10 hour, "timestamp:14" second), and an N above 14 reads as 14. "timestamp:0" lists only the first capture in range in the selected order. If an unresolved revisit hides a matching original, history tries to recover that group. Check notice for remaining gaps. "digest" keys on content and starts a new row when earlier content returns. Use status_filter "200" to exclude redirects. "urlkey" lists one row per URL with dates and counts where known; when filtered by status_filter or mimetype_filter, urlkey dates and counts cover original captures only (excluding warc/revisit recaptures). Each group shows its first verified capture in the selected order, so newest gives the end of an unchanged run.',
      ),
    resume_key: z
      .string()
      .optional()
      .describe(
        'Continue history with the same url. Server keys expire after one hour. Omit order and filters or repeat the original values. Page size can change. With a raw CDX key, including one returned when storage is unavailable, repeat url, order, collapse, from, to, status_filter and mimetype_filter. Wildcard and raw-key paging can skip a boundary capture or show a later capture of the same URL.',
      ),
  }),

  output: z.object({
    snapshots: z
      .array(
        z
          .object({
            timestamp: z.string().describe('Wayback timestamp in YYYYMMDDHHMMSS format.'),
            first_timestamp: z
              .string()
              .optional()
              .describe('Earliest matching capture of this URL (urlkey), when known.'),
            last_timestamp: z
              .string()
              .optional()
              .describe('Latest matching capture of this URL (urlkey), when known.'),
            capture_count: z
              .number()
              .int()
              .positive()
              .optional()
              .describe(
                'Matching captures of this URL (urlkey), omitted for a potentially partial group.',
              ),
            distinct_content_count: z
              .number()
              .int()
              .positive()
              .optional()
              .describe(
                'Distinct digests reported by CDX for this URL (urlkey), omitted for a potentially partial group.',
              ),
            replay_url: z.string().describe('Full Wayback Machine replay URL for this snapshot.'),
            statuscode: z
              .string()
              .optional()
              .describe(
                'HTTP status code at time of capture ("-" for an unfiltered revisit record; resolved status code for a revisit matched by a history filter or closest fallback).',
              ),
            mimetype: z
              .string()
              .optional()
              .describe('MIME type of the captured content (history mode).'),
            original_url: z
              .string()
              .optional()
              .describe('Original URL as captured (history mode).'),
            digest: z.string().optional().describe('SHA-1 digest of the content (history mode).'),
            length: z
              .string()
              .optional()
              .describe(
                'Size in bytes of the compressed archive record that holds the capture, headers included (history mode): not the size of the page or file, and different between captures of the same content, so compare content with digest.',
              ),
          })
          .describe('A single Wayback Machine snapshot record.'),
      )
      .describe(
        'Snapshots matching the query. In closest mode, one capture. An empty history page can mean no match or incomplete coverage. Check notice and resume_key.',
      ),
    resume_key: z
      .string()
      .optional()
      .describe(
        'Opaque key to pass as resume_key in the next call to continue paginating CDX history results.',
      ),
  }),

  enrichment: {
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when a full history page has a resume_key. A shorter page can also have a key.',
      ),
    shown: z.number().optional().describe('Number of snapshots returned.'),
    cap: z
      .number()
      .optional()
      .describe('The limit applied: limit, or 10,000 when a larger value was capped.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Explains ignored fields, a closest result that may favor a 2xx capture over a nearer non-2xx one, why a history page is empty, unresolved revisits, incomplete time groups, or original-capture-only coverage on filtered urlkey or wildcard listings. Check for capped limits, continuation steps, storage failures and possible gaps at wildcard or raw-key page boundaries.',
      ),
  },

  errors: [
    {
      reason: 'wayback_busy',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Wayback refused a connection, requests are paused, or no request slot is available in time.',
      recovery:
        'Wait the indicated number of seconds before retrying. Send fewer requests at once.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'invalid_resume_key',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The server history cursor is malformed, expired, or unavailable for this caller.',
      recovery:
        'Restart history mode without resume_key using the original URL and filters; server cursors expire after one hour.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'resume_key_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An explicit URL or filter conflicts with the server history cursor.',
      recovery:
        'Keep the original URL and omit collapse, from, to, status_filter, mimetype_filter and order when continuing with resume_key, or restart without resume_key to change the query.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_timestamp',
      code: JsonRpcErrorCode.ValidationError,
      when: 'timestamp (closest mode), from, or to (history mode) is not 1–14 digits or an ISO 8601 date or UTC date-time, or names a month, day, hour, minute, or second no Gregorian date and time has; or url is a Wayback capture URL whose timestamp is not 1–14 digits naming a real date and time (field "url").',
      recovery:
        'Set the named field to 1–14 digits (YYYYMMDDHHMMSS or a prefix of it, such as "20200615") or an ISO 8601 date or UTC date-time such as "2020-06-15" or "2020-06-15T12:34:56Z".',
      severity: 'warning',
    },
    {
      reason: 'ambiguous_timestamp',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Closest mode: url is a Wayback capture URL and timestamp names a different timestamp than the one the URL carries.',
      recovery:
        'Pass the URL the capture archives as url with the timestamp meant, or omit timestamp to find the capture the URL names.',
      severity: 'warning',
    },
    {
      reason: 'wildcard_url',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Closest mode or newest-first history received a URL ending in "*" or starting with "*.".',
      recovery:
        'Use an exact URL. List the URLs the wildcard matches with history mode and collapse "urlkey" (one row per URL) in oldest order, then pass a row\'s original_url as url. A URL that itself ends in "*" is read only by ia_get_snapshot with a full 14-digit timestamp, such as the row\'s.',
      severity: 'warning',
    },
    {
      reason: 'no_snapshot_available',
      code: JsonRpcErrorCode.NotFound,
      when: 'In closest mode, no nearby capture was available or a redirect led nowhere. In either mode, Wayback can refuse access to the URL, including excluded sites.',
      recovery:
        'Try a different timestamp or switch to history mode to discover what snapshots exist.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'cdx_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The history index was unavailable, rate-limited, refused the query, returned unreadable data or ran out of time. History may use the entire call deadline (normally 55 s). Closest mode can also fail here if no capture was found and the index could not complete the check.',
      recovery:
        'Retry in a few seconds. For repeated timeouts, narrow the from and to range, use a smaller limit or specify a deeper path for a broad wildcard.',
      thrownBy: 'service',
    },
    {
      reason: 'availability_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Wayback could not complete the closest-capture lookup because of a refusal, rate limit, timeout, connection failure or unusable response. The usual call deadline is 55 s.',
      recovery:
        'Retry in a few seconds, or use history mode with from and to around the timestamp to list nearby captures.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const deadline = startCallDeadline(ctx.signal);
    const svc = getWaybackService();

    // Before any request: a Wayback capture URL reads as its original URL, and in closest
    // mode its timestamp stands in for a blank one; history mode reads neither timestamp.
    const target = readCaptureTarget(
      input.url,
      input.mode === 'closest' ? input.timestamp : undefined,
    );
    if (target.kind === 'invalid_timestamp') {
      throw ctx.fail('invalid_timestamp', target.message, {
        field: target.field,
        ...ctx.recoveryFor('invalid_timestamp'),
        ...(target.hint && { recovery: { hint: target.hint } }),
      });
    }
    if (target.kind === 'ambiguous_timestamp') {
      throw ctx.fail('ambiguous_timestamp', target.message, ctx.recoveryFor('ambiguous_timestamp'));
    }
    const { url, timestamp } = target;

    /**
     * A history-mode bound as CDX reads it, checked before any request: undefined when
     * blank, rejected when CDX would misread it. Each mode reads only its own fields.
     */
    const timestampOf = (field: 'from' | 'to'): string | undefined => {
      const value = input[field]?.trim();
      if (!value) return;
      const digits = waybackTimestamp(value);
      if (digits === undefined) {
        throw ctx.fail('invalid_timestamp', `${field} must be ${TIMESTAMP_FORMS}.`, {
          field,
          ...ctx.recoveryFor('invalid_timestamp'),
        });
      }
      return digits;
    };

    if (input.mode === 'closest') {
      // The lookup reads wildcard syntax as CDX does and answers with any URL it matches.
      const matchType = cdxMatchType(url);
      if (matchType !== 'exact') {
        throw ctx.fail(
          'wildcard_url',
          `${url} ${WILDCARD_READING[matchType]}, answering with a capture of whichever URL and date it picks. Wildcards apply to history mode only.`,
          ctx.recoveryFor('wildcard_url'),
        );
      }
      // No timestamp, from either source, looks up the latest capture.
      const result = await svc.findClosest(url, timestamp, ctx, deadline);
      ctx.log.info('Closest snapshot found', { url, timestamp: result.timestamp });
      const historyFields = [
        'from',
        'to',
        'status_filter',
        'mimetype_filter',
        'collapse',
        'resume_key',
        'order',
      ] as const;
      const ignored = historyFields.filter((field) => input[field]?.trim());
      const notices: string[] = [];
      if (ignored.length) {
        notices.push(
          `Closest mode ignores ${ignored.join(', ')}. Use history mode to apply ${ignored.length === 1 ? 'it' : 'them'}.`,
        );
      }
      if (result.notice) notices.push(result.notice);
      if (notices.length) ctx.enrich.notice(notices.join(' '));

      return {
        snapshots: [
          {
            timestamp: result.timestamp,
            replay_url: result.snapshotUrl,
            ...(result.status && { statuscode: result.status }),
          },
        ],
      };
    }

    // history mode
    const collapseParam = input.collapse || undefined;
    const { size: limit, notice } = pageSize(ctx, 'limit', input.limit, LIMIT_CAP);

    const query: FetchHistoryParams = {
      url,
      from: timestampOf('from'),
      to: timestampOf('to'),
      statusFilter: input.status_filter?.trim() || undefined,
      // Media types are case-insensitive: lowercased, a value binds and quotes one way.
      mimetypeFilter: input.mimetype_filter?.toLowerCase() || undefined,
      limit,
      collapse: collapseParam,
      order: input.order || undefined,
      resumeKey: input.resume_key?.trim() || undefined,
    };
    const histResult = await svc.fetchHistory(query, ctx, deadline);

    ctx.log.info('CDX history fetched', {
      url,
      count: histResult.records.length,
      hasResumeKey: !!histResult.resumeKey,
    });

    const shown = histResult.records.length;
    const notices: string[] = [];
    if (input.timestamp?.trim()) {
      notices.push('History mode ignores timestamp. Set the date range with from and to.');
    }
    if (notice) notices.push(notice);
    if (shown === 0) notices.push(emptyPageNotice(query, histResult));
    const truncated = shown === limit && !!histResult.resumeKey;
    if (truncated) {
      notices.push(
        `This page holds ${shown.toLocaleString('en-US')} ${shown === 1 ? 'capture' : 'captures'}, the limit. Pass this response's resume_key as resume_key for the next page.`,
      );
    }
    if (histResult.notice) notices.push(histResult.notice);
    if (truncated) {
      ctx.enrich.truncated({ shown, cap: limit, guidance: notices.join(' ') });
    } else if (notices.length) {
      ctx.enrich.notice(notices.join(' '));
    }

    const snapshots = histResult.records.map((r) => ({
      ...(r.first_timestamp && { first_timestamp: r.first_timestamp }),
      ...(r.last_timestamp && { last_timestamp: r.last_timestamp }),
      ...(r.capture_count && { capture_count: r.capture_count }),
      ...(r.distinct_content_count && { distinct_content_count: r.distinct_content_count }),
      timestamp: r.timestamp,
      replay_url: `${WAYBACK_WEB}/${r.timestamp}/${r.original}`,
      ...(r.statuscode && { statuscode: r.statuscode }),
      ...(r.mimetype && { mimetype: r.mimetype }),
      original_url: r.original,
      ...(r.digest && { digest: r.digest }),
      ...(r.length ? { length: r.length } : {}),
    }));

    return {
      snapshots,
      ...(histResult.resumeKey ? { resume_key: histResult.resumeKey } : {}),
    };
  },

  format: (result) => {
    // An empty history page opens with its count; the blank line under it keeps a following
    // `---` a thematic break rather than a setext heading underline.
    const lines: string[] = result.snapshots.length === 0 ? ['**0 snapshots**', ''] : [];
    for (const snap of result.snapshots) {
      lines.push(`## ${escapeMarkdownInline(snap.timestamp)}`);
      lines.push(`**Replay URL:** ${markdownLink(snap.replay_url, snap.replay_url)}`);
      if (snap.statuscode) lines.push(`**Status:** ${escapeMarkdownInline(snap.statuscode)}`);
      if (snap.mimetype) lines.push(`**MIME:** ${escapeMarkdownInline(snap.mimetype)}`);
      if (snap.original_url)
        lines.push(`**Original URL:** ${markdownLink(snap.original_url, snap.original_url)}`);
      if (snap.digest) lines.push(`**Digest:** ${escapeMarkdownInline(snap.digest)}`);
      if (snap.length) lines.push(`**Record Length:** ${escapeMarkdownInline(snap.length)}`);
      if (snap.first_timestamp) lines.push(`**First capture:** ${snap.first_timestamp}`);
      if (snap.last_timestamp) lines.push(`**Last capture:** ${snap.last_timestamp}`);
      if (snap.capture_count) lines.push(`**Captures:** ${snap.capture_count}`);
      if (snap.distinct_content_count)
        lines.push(`**Distinct content:** ${snap.distinct_content_count}`);
      lines.push('');
    }
    if (result.resume_key) {
      lines.push(`---`);
      lines.push(
        `**Resume Key:** ${escapeMarkdownInline(result.resume_key)} _(pass as resume_key to get the next page)_`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
