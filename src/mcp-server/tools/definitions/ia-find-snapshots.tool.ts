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
    'Find Wayback Machine snapshots of a URL. Mode "closest" returns the single nearest capture of one exact URL to a given timestamp, or the latest capture when timestamp is omitted, regardless of HTTP status (including redirects and archived error pages), by sending HEAD to the Wayback replay (web/<timestamp>/<url>, or web/2/<url> when omitted, following Wayback redirects to the first answer carrying Memento-Datetime, and falling back to GET with the body cancelled unread on 405 or 501 without it). Only when the replay answers 408, 425, 429, or 5xx without Memento-Datetime, a 2xx without Memento-Datetime, times out, or cannot be reached does it fall back to the Availability API and then a CDX closest-capture query, which prefer 2xx captures and emit a notice that a nearer non-2xx capture may exist; a wildcard url, ending in "*" or starting with "*.", fails it as wildcard_url, since wildcards apply to history mode only. Mode "history" returns the full capture list via the CDX API — filterable by date range, HTTP status code, and media type (mimetype_filter "application/pdf" lists only PDF captures), collapsed by default to one capture per day (collapse "timestamp:8"); collapse "timestamp:14" lists one row per distinct capture second, "digest" one row each time the content changed, and "urlkey" one row per URL, for a url ending in "*", which lists every URL under that prefix. Use history mode to survey how a page changed over time; use closest mode when you need the snapshot nearest a specific date. History mode returns up to limit records (at most 10,000 per call); the resume_key a page returns continues the same listing, for a url ending in "*" or starting with "*." too, and expires after one hour. A history query that no capture matches returns an empty snapshots list and a notice saying why.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    url: z
      .string()
      .trim()
      .min(1, 'Must not be blank — provide the URL to look up.')
      .describe(
        'The URL to look up in the Wayback Machine. A Wayback capture URL — web.archive.org/web/<timestamp>/<url>, such as a replay_url — reads as the URL it archives: history mode lists that URL\'s captures, and closest mode looks up its timestamp, where a timestamp naming a different one fails as ambiguous_timestamp. Wildcards apply to history mode only: there a url ending in "*", such as "example.com/docs/*", lists the captures of every URL under that prefix, ordered by URL and then by time, and a url starting with "*.", such as "*.example.com", lists the captures of that domain and its subdomains, while closest mode fails either form as wildcard_url before any request. A "*" anywhere else is part of the URL in both modes. A wide prefix can run past the call deadline and fail as cdx_unavailable: narrow the prefix, or from and to.',
      ),
    mode: z
      .enum(['closest', 'history'])
      .describe(
        'Lookup mode: "closest" returns the single nearest snapshot of one exact URL to the given timestamp, or the latest capture when timestamp is omitted, regardless of HTTP status, and fails a wildcard url as wildcard_url; "history" returns the paginated full capture list via the CDX API, reading a url ending in "*" or starting with "*." as a wildcard.',
      ),
    timestamp: z
      .string()
      .optional()
      .describe(
        'Target timestamp for mode "closest": 1–14 digits — YYYYMMDDHHMMSS or a prefix of it, such as "20200615" — or an ISO 8601 date or UTC date-time such as "2020-06-15" or "2020-06-15T12:34:56Z". A shorter value names a period and resolves via the replay to the capture nearest its end regardless of HTTP status: "2015" can resolve to one from early January 2016. Omitted or blank, it is the timestamp of a Wayback capture URL passed as url, else the latest capture (via web/2/<url>). If the replay cannot answer and the lookup falls back to Availability/CDX, it prefers 2xx captures and says so in notice.',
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
        'Filter CDX results to a specific HTTP status code (history mode only). Must be a 3-digit numeric code. Example: "200" to return only successful captures.',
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
        'Filter CDX results to one media type (history mode only): "type/subtype" as CDX lists it, such as "application/pdf", matched in any case and whether or not CDX lists parameters after it, or "unk" for captures CDX recorded no usable type for. A recapture of unchanged content is a "warc/revisit" row, which a filter for the page\'s own type leaves out. It applies alongside status_filter, before the collapse: with collapse "urlkey", a url ending in "*" lists each URL under the prefix that has a capture of that type.',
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
        'CDX collapse (history mode only): consecutive captures that share a key are listed once, as the first of them. "timestamp:N" keys on the first N timestamp digits (4=year, 6=month, 8=day, 10=hour): "timestamp:14" lists one row per distinct capture second, an N above 14 reads as 14, and "timestamp:0" lists only the first capture in range. "digest" keys on content: it lists the first capture in range and each capture whose digest differs from the one before it, so a change back to earlier content is listed as a change. "urlkey" lists one row per URL, its first capture in range: one row for an exact url, one per URL under a url ending in "*". status_filter applies before the collapse, so with "digest", status_filter "200" leaves out redirect captures, whose own digests otherwise list the page again after each one. Omitted or blank, it is "timestamp:8", one capture per day.',
      ),
    resume_key: z
      .string()
      .optional()
      .describe(
        "Opaque pagination key from a previous history mode response. Pass this to continue from where the last page left off. A key this server issues, for an exact url or a wildcard one, expires after one hour and binds the URL and original filters; omit filters on continuation or repeat their original values. Page size may change. A wildcard url pages by CDX's own key beneath it, which can omit the row at a page boundary or return it as a later capture of the same URL. A raw CDX key — one returned when cursor storage is unavailable, as its notice says, or one this server did not issue — holds no query, so send the same url, collapse, from, to, status_filter, and mimetype_filter with it; it can omit captures at page boundaries.",
      ),
  }),

  output: z.object({
    snapshots: z
      .array(
        z
          .object({
            timestamp: z.string().describe('Wayback timestamp in YYYYMMDDHHMMSS format.'),
            replay_url: z.string().describe('Full Wayback Machine replay URL for this snapshot.'),
            statuscode: z
              .string()
              .optional()
              .describe('HTTP status code at time of capture ("-" for a revisit record).'),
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
        'Snapshots matching the query: one in closest mode; in history mode, empty when CDX lists no capture that matches, with notice saying why.',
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
        "Fields ignored by the selected mode, in closest mode whether the lookup fell back from the replay to the 2xx-preferring Availability API / CDX lookup (meaning a nearer non-2xx capture may exist), why a history page holds no snapshots (no captures of the URL or under its wildcard, none matching the from, to, status_filter, or mimetype_filter sent, or none left past resume_key), pagination guidance, cap disclosure, which fields to repeat with a raw key or when a known continuation could not be recovered after a storage failure, or what CDX's own continuation can omit for a wildcard url or a raw CDX key, joined into one notice when several apply.",
      ),
  },

  errors: [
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
        'Keep the original URL and omit collapse, from, to, status_filter, and mimetype_filter when continuing with resume_key, or restart without resume_key to change the query.',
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
      when: 'Closest mode: url (for a Wayback capture URL, the URL it archives) ends in "*" or starts with "*.", wildcard syntax only history mode reads; checked before any request.',
      recovery:
        'List the URLs the wildcard matches with history mode and collapse "urlkey" (one row per URL), then pass a row\'s original_url as url; a URL that itself ends in "*" is read only by ia_get_snapshot with a full 14-digit timestamp, such as the row\'s.',
      severity: 'warning',
    },
    {
      reason: 'no_snapshot_available',
      code: JsonRpcErrorCode.NotFound,
      when: 'Closest mode: no capture exists near the requested timestamp (or at all when timestamp is omitted) — the replay answered 404, 403/410/451, another 4xx without Memento-Datetime, or ended in a redirect dead end without Memento-Datetime (none of which falls back), or the Availability/CDX fallback found no capture. Either mode: the Wayback Machine does not serve captures of this URL at all — the replay (without Memento-Datetime), CDX, or Availability API answered HTTP 403, 410, or 451, as it does for a site excluded from the archive.',
      recovery:
        'Try a different timestamp or switch to history mode to discover what snapshots exist.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'cdx_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The Wayback CDX API answered HTTP 5xx after retries or 429, refused the request with another 4xx, did not answer within the request timeout, could not be reached, returned an unreadable response, or did not finish within the call's 55 s deadline (the request timeout when that is longer); in closest mode, after falling back from the replay, the Availability API found no capture and the CDX closest-capture check it fell back to failed, did not complete in time, or had no time left.",
      recovery:
        'The Wayback CDX API is temporarily overloaded or unreachable; retry in a few seconds. A query that keeps timing out needs a narrower from and to range or a smaller limit.',
      thrownBy: 'service',
    },
    {
      reason: 'availability_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "Closest mode, after falling back from the replay: the Wayback Availability API answered HTTP 429, or 408, 425, or 5xx after retries, an unreadable response, or an error in place of a capture, and the CDX closest-capture check it fell back to failed too or had no time left within the call's 55 s deadline (the request timeout when that is longer); or the Availability API refused the request with another 4xx, did not answer within the request timeout or that deadline, or could not be reached, none of which falls back.",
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
