/**
 * @fileoverview Tool for fetching archived content of a URL at a specific Wayback timestamp.
 * @module mcp-server/tools/definitions/ia-get-snapshot
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createCounter,
  escapeMarkdownInline,
  markdown,
  markdownLink,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { startCallDeadline } from '@/services/call-deadline.js';
import { compilePhrase, findPhrase } from '@/services/phrase-matcher.js';
import type { ArchivedRedirect, PageLink, RedirectDeadEnd } from '@/services/wayback/types.js';
import { captureOf, readCaptureTarget } from '@/services/wayback/wayback-capture-url.js';
import {
  cdxMatchType,
  getWaybackService,
  MAX_REPLAY_REDIRECTS,
  NOT_SERVED,
  NOT_SERVED_HINT,
  notServedMessage,
  WILDCARD_READING,
} from '@/services/wayback/wayback-service.js';

/**
 * `text` as a Markdown code span, so text from a `Location` header reads back exactly from
 * either surface of a notice. Error messages name it plainly: the framework escapes a message
 * for `content[]`.
 */
const code = (text: string): string => markdown().inlineCode(text).build();

/** `items` as an English list: "a", "a and b", "a, b, and c". */
function listOf(items: readonly string[]): string {
  if (items.length <= 2) return items.join(' and ');
  return `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
}

/**
 * The URL that pins `replayUrl`'s capture: its original URL, or the full outer `replayUrl`
 * when that original is itself a Wayback capture URL (a capture of another capture).
 */
function captureTargetUrl(replayUrl: string, fallback: string): { url: string; outer: boolean } {
  const original = captureOf(replayUrl)?.original ?? fallback;
  return captureOf(original) !== undefined
    ? { url: replayUrl, outer: true }
    : { url: original, outer: false };
}

/**
 * Recovery hint for an archived 4xx/5xx error page read without `as_archived`: prepends the
 * timestamped `as_archived true` call when a 14-digit timestamp can be established, beside the
 * history-mode `status_filter "200"` alternative.
 */
function archivedErrorRecovery(
  captureTimestamp: string,
  replayUrl: string | undefined,
  fallbackUrl: string,
  baseHint: string,
): { recovery: { hint: string } } {
  const target =
    replayUrl === undefined
      ? { url: fallbackUrl, outer: false }
      : captureTargetUrl(replayUrl, fallbackUrl);
  const memento14 = /^\d{14}$/.test(captureTimestamp) ? captureTimestamp : undefined;
  const rawDigits = replayUrl === undefined ? undefined : captureOf(replayUrl)?.digits;
  const url14 = rawDigits !== undefined && /^\d{14}$/.test(rawDigits) ? rawDigits : undefined;
  // For an outer capture-of-capture URL, pass its own 14 digits so timestamp cannot mismatch url.
  const ts = target.outer ? url14 : (memento14 ?? url14);
  if (ts === undefined) return { recovery: { hint: baseHint } };
  return {
    recovery: {
      hint: `To read the error page itself, call ia_get_snapshot with url "${target.url}", timestamp ${ts}, and as_archived true. ${baseHint}`,
    },
  };
}

/**
 * The archived redirects a replay followed, as the rest of a sentence about the first one's
 * capture: " at <timestamp> is an archived HTTP <status> redirect to <target>", each later one
 * joined as ", whose capture at …", with each target rendered by `name`.
 */
function redirectChain(
  redirects: readonly ArchivedRedirect[],
  name: (target: string) => string,
): string {
  return redirects
    .map(
      (r, i) =>
        `${i === 0 ? '' : ', whose capture'} at ${r.captureTimestamp} is an archived HTTP ${r.status} redirect to ${name(r.target)}`,
    )
    .join('');
}

/** How a replay's redirects ended, as a clause; `chained` when archived redirects were named before it. */
function deadEndClause(end: RedirectDeadEnd, chained: boolean): string {
  const capture = (timestamp: string) => `${chained ? 'its' : 'the'} capture at ${timestamp}`;
  switch (end.kind) {
    case 'replay_missing':
      return 'Wayback returned HTTP 404 when replaying the target';
    case 'archived_error':
      return `${capture(end.captureTimestamp)} is an archived HTTP ${end.status} error page`;
    case 'refused':
      return `the Wayback Machine refused to replay it with HTTP ${end.status}`;
    case 'loop':
      return `the next redirect returns to ${end.url}, which was already requested`;
    case 'too_many_redirects':
      return `the redirects continue past ${MAX_REPLAY_REDIRECTS}, the most this server follows`;
    case 'no_location':
      return end.captureTimestamp === undefined
        ? `the Wayback Machine answered HTTP ${end.status} with no Location header`
        : `${capture(end.captureTimestamp)} is an archived HTTP ${end.status} redirect with no Location header`;
    case 'bad_location': {
      const to = `${end.location}, which is not an http(s) Wayback Machine URL, so it is not followed`;
      return end.captureTimestamp === undefined
        ? `the Wayback Machine redirected to ${to}`
        : `${capture(end.captureTimestamp)} is an archived HTTP ${end.status} redirect to ${to}`;
    }
    default: {
      const unreachable: never = end;
      return unreachable;
    }
  }
}

/** An error message's opening clause for the archived redirects a replay of `url` followed, each target named plainly. */
function redirectedFrom(url: string, redirects: readonly ArchivedRedirect[]): string {
  return `The capture of ${url}${redirectChain(redirects, (target) => target)}`;
}

/** The message for redirects from `url` at `timestamp` that reached no readable capture. */
function deadEndMessage(
  url: string,
  timestamp: string,
  redirects: readonly ArchivedRedirect[],
  end: RedirectDeadEnd,
): string {
  return redirects.length > 0
    ? `${redirectedFrom(url, redirects)}; ${deadEndClause(end, true)}.`
    : `No readable capture of ${url} at ${timestamp}: ${deadEndClause(end, false)}.`;
}

/**
 * The links whose first occurrence starts in the page of text from `charOffset` up to
 * `nextOffset`, as `{ text, url }`. The last page, the one reaching the end of the text, also
 * takes a link starting at the end itself (an image-only link after the last text), so a read
 * that follows has_more meets each link once. A page at or past the end of the text holds
 * none, except the one page of an empty text.
 */
function linksOnPage(
  links: readonly PageLink[],
  charOffset: number,
  nextOffset: number,
  totalChars: number,
): { text: string; url: string }[] {
  if (charOffset > 0 && charOffset >= totalChars) return [];
  const end = nextOffset < totalChars ? nextOffset : Number.POSITIVE_INFINITY;
  return links
    .filter(({ offset }) => charOffset <= offset && offset < end)
    .map(({ text, url }) => ({ text, url }));
}

const omittedTimestamps = createCounter(
  'ia.snapshot.omitted_timestamp',
  'Snapshot reads that accepted an omitted timestamp',
  '{calls}',
);

export const iaGetSnapshot = tool('ia_get_snapshot', {
  title: 'Get Wayback Machine Snapshot Content',
  description:
    'Read a Wayback capture as text. Supply a timestamp from ia_find_snapshots or a replay_url. A date selects the nearest capture regardless of status. Without a date or capture URL, the latest lookup prefers successful captures. Check resolved_timestamp, resolved_status and replay_url before citing, since redirects can change the page or date. Set as_archived to inspect a captured redirect or read an archived error page. HTML becomes plain text with line breaks and tab-separated table cells. Other text keeps its markup. PDFs up to 25 MiB have their text extracted page by page with page-break markers and page_count; each continuation re-downloads and re-parses the PDF. Images, archives, PDFs over 25 MiB, and encrypted, empty or damaged PDFs fail as non_text_capture. Set include_links to list link targets or find to start at a phrase. While has_more is true, use the notice’s url, timestamp and char_offset to stay on the same capture. Repeat find to search from the end of the returned page. total_chars counts text scanned so far.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    url: z
      .string()
      .trim()
      .min(1, 'Must not be blank — provide the URL whose archived content to retrieve.')
      .describe(
        'The URL whose archived content to retrieve. A Wayback capture URL — web.archive.org/web/<timestamp>/<url>, such as a replay_url — reads as the URL it archives at its timestamp; a timestamp naming a different one fails as ambiguous_timestamp. Its modifier is not carried: an as_archived replay_url (an id_ URL) reads as archived again only with as_archived set. A url ending in "*" or starting with "*." is wildcard syntax only ia_find_snapshots history mode reads: with a full 14-digit timestamp it is read literally, as a URL that itself ends in "*", and with a blank or shorter timestamp it fails as wildcard_url before any request.',
      ),
    timestamp: z
      .string()
      .optional()
      .describe(
        'Use 1–14 digits (YYYYMMDDHHMMSS or a prefix), an ISO 8601 date such as "2020-01-01" or a UTC date-time such as "2020-01-01T12:00:00Z". A full timestamp selects that capture subject to redirects. A prefix selects the capture nearest the period’s end, so "2015" can reach January 2016. An archived error page fails as no_snapshot_available unless as_archived is true. Omit or pass a blank string to use the capture URL’s timestamp, otherwise the latest capture with a preference for 2xx. Blank works even when timestamp is required.',
      ),
    char_offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "Character offset (UTF-16 code units) into the capture's text where this page starts; with find, where the search starts. For the next page pass the char_offset, url and timestamp from the notice. It advances by the number of characters actually returned. An offset at or past the confirmed end returns empty text.",
      ),
    max_chars: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        'Maximum characters per page. Defaults to the server maximum (normally 50,000). A larger request returns that maximum with a notice.',
      ),
    include_links: z
      .boolean()
      .default(false)
      .describe(
        "Also return the page's links: links holds each http(s) link target whose first occurrence starts in this page of text, as { text, url }, and total_links counts distinct targets in the portion scanned. It adds no request. Keep it set for the next page. A base URL found later can change relative targets and the distinct link count.",
      ),
    find: z
      .string()
      .max(500)
      .trim()
      .optional()
      .describe(
        "A literal phrase of at most 500 characters to find in the capture's text; the page then starts at its first match at or after char_offset. Letters match regardless of case, one character to one (ß never matches ss); a whitespace run in the phrase matches any whitespace run in the text, line breaks and tabs included; straight and curly single quotes and modifier apostrophe (' \u{2018} \u{2019} \u{201a} \u{201b} \u{02bc}), straight and curly double quotes (\" \u{201c} \u{201d} \u{201e} \u{201f}), and dashes and minus (- \u{2010} \u{2011} \u{2012} \u{2013} \u{2014} \u{2015} \u{2212}: hyphen-minus, hyphen, non-breaking hyphen, figure dash, en dash, em dash, horizontal bar, minus) match one another within each group, one character to one (returned text is unchanged); every other character (including primes, backtick, guillemets, fullwidth quotes, and accents) matches itself. It adds no request. Blank is omitted.",
      ),
    as_archived: z
      .boolean()
      .default(false)
      .describe(
        'Read the capture as archived. A captured HTTP redirect returns its status, empty text and redirect_target. An HTML refresh sets redirect_target alongside the text. Archived 4xx and 5xx pages return their text, status and a notice, with paging, find and include_links available. Non-PDF binary bodies and over-limit, empty, encrypted or damaged PDFs still fail as non_text_capture. Wayback refusals still fail. Authored Wayback URLs in links, base URLs and refresh targets are preserved. Wayback can still redirect to a nearby capture or a variant of the same URL such as HTTPS. Check resolved_timestamp and keep as_archived set on later pages.',
      ),
  }),

  output: z.object({
    text: z
      .string()
      .describe(
        'Up to max_chars characters starting at char_offset. HTML uses newlines for blocks and breaks, tabs between table cells (including empty ones), and preserves preformatted spacing. Inline tags add no spaces except between adjacent words around links outside CJK text. Other whitespace collapses. Character references are decoded. Scripts, styles, comments, ordinary templates and inline elements hidden by hidden or display:none are omitted. Shadow-root templates, hidden blocks and content hidden by CSS classes or stylesheets can remain. Plain text, JSON, XML and JavaScript retain markup and line breaks. PDFs up to 25 MiB are extracted page by page with --- Page N --- markers; image-only PDFs return empty text with a notice. Paging and find can reach beyond 4 MiB.',
      ),
    char_offset: z
      .number()
      .describe(
        'Character offset (UTF-16 code units) this page starts at: with find, where its first match begins (equal to match_offset), or where the search started when nothing matched.',
      ),
    match_offset: z
      .number()
      .optional()
      .describe(
        'With find, the character offset (UTF-16 code units) where its first match begins, equal to char_offset. Omitted when find matched nothing or was not given.',
      ),
    max_chars: z
      .number()
      .describe(
        'Maximum characters this page could hold — the requested max_chars, or the server maximum when the request omitted it or asked for more.',
      ),
    has_more: z
      .boolean()
      .describe(
        "True when the capture's text continues past this page or the scan timed out after reading part of it; the notice names the url, char_offset, and timestamp that read the next one, and include_links and as_archived when this call set them.",
      ),
    total_chars: z
      .number()
      .describe(
        'Characters scanned (UTF-16 code units). This count can grow on later pages until the scan reaches the end.',
      ),
    page_count: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Total number of pages in a PDF capture. Omitted for HTML, plain-text, and redirect captures.',
      ),
    replay_url: z
      .string()
      .describe(
        `Final Wayback URL for this page. Check it for a change of date or original URL after up to ${MAX_REPLAY_REDIRECTS} redirects. With as_archived, this is the id_ URL and a captured redirect can itself be the result.`,
      ),
    resolved_timestamp: z
      .string()
      .describe(
        'Capture timestamp (YYYYMMDDHHMMSS). If Wayback supplies no full timestamp, this retains the requested digits.',
      ),
    resolved_status: z
      .string()
      .describe(
        'HTTP status Wayback replayed the capture the text came from with — including 3xx redirects and 4xx/5xx archived error pages when as_archived is true — the same capture as resolved_timestamp and replay_url.',
      ),
    redirect_target: z
      .string()
      .optional()
      .describe(
        'Set only with as_archived, when the capture redirects: the target of a captured HTTP redirect\'s Location, or else the URL an HTML capture\'s meta refresh (<meta http-equiv="refresh">) names, whatever its delay — an absolute http(s) URL, its fragment dropped. Omitted when the capture names neither, names another scheme, or refreshes to its own URL; a script redirect is not read. A base URL found later can change a relative meta refresh target. Read it with ia_get_snapshot and timestamp resolved_timestamp for its capture nearest this one.',
      ),
    links: z
      .array(
        z
          .object({
            text: z
              .string()
              .describe(
                "The link's text as it reads in text, on one line; empty for a link holding only an image.",
              ),
            url: z
              .string()
              .describe(
                'Where the link points: an absolute http(s) URL, its fragment dropped. Read it with ia_get_snapshot and timestamp resolved_timestamp for its capture nearest this one, or, when it is a Wayback capture URL (a link to an archived copy), with a blank timestamp.',
              ),
          })
          .describe('One link: its text and the URL it points to.'),
      )
      .optional()
      .describe(
        "Set when include_links is true: the links whose first occurrence starts in this page of text, in document order. Each http(s) target is listed once per scan, with the first non-empty label seen in the scan. The page's own URL is left out, and so is a link inside content the text leaves out (a template or a hidden inline element). The last page also takes the links at the very end of the text. Empty for a capture that is not HTML, and when find matched nothing.",
      ),
    total_links: z
      .number()
      .optional()
      .describe(
        'Set when include_links is true: the distinct link targets in the scanned text; 0 for a capture that is not HTML.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'With as_archived, states when the site served a 4xx or 5xx error page and the returned text is that error page (not emitted for 3xx redirects). Names the timestamp, HTTP status and target of each archived redirect followed. The text comes from the capture served for the final target. Also reports an over-limit max_chars, an image-only PDF with no extractable text layer (naming page count and replay_url), or a scan stopped before EOF. When has_more is true, gives the url, timestamp, char_offset and any enabled include_links or as_archived for the next page. Without find, a positive offset at or past the end names the final length or says the text is empty. A find miss names the url, timestamp, starting offset and as_archived when enabled.',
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
      reason: 'invalid_timestamp',
      code: JsonRpcErrorCode.ValidationError,
      when: 'timestamp is missing on a server that requires it, is not blank, 1–14 digits, or an ISO 8601 date or UTC date-time, or names a month, day, hour, minute, or second no Gregorian date and time has; or url is a Wayback capture URL whose timestamp is not 1–14 digits naming a real date and time (field "url").',
      recovery:
        'Set timestamp to 1–14 digits (YYYYMMDDHHMMSS or a prefix of it, such as "20200615"), an ISO 8601 date or UTC date-time such as "2020-06-15" or "2020-06-15T12:34:56Z", or a blank string for the timestamp in a Wayback capture URL or the latest capture.',
      severity: 'warning',
    },
    {
      reason: 'ambiguous_timestamp',
      code: JsonRpcErrorCode.ValidationError,
      when: 'url is a Wayback capture URL and timestamp names a different timestamp than the one the URL carries.',
      recovery:
        'Pass the URL the capture archives as url with the timestamp meant, or leave timestamp blank to read the capture the URL names.',
      severity: 'warning',
    },
    {
      reason: 'wildcard_url',
      code: JsonRpcErrorCode.ValidationError,
      when: 'url (for a Wayback capture URL, the URL it archives) ends in "*" or starts with "*.", wildcard syntax only ia_find_snapshots history mode reads, and the timestamp (timestamp, else the capture URL\'s own) is blank or shorter than 14 digits; checked before any request. A full 14-digit timestamp reads url literally instead.',
      recovery:
        'List the URLs the wildcard matches with ia_find_snapshots in history mode and collapse "urlkey" (one row per URL), then pass a row\'s original_url as url; a URL that itself ends in "*" reads literally with a full 14-digit timestamp, such as the row\'s.',
      severity: 'warning',
    },
    {
      reason: 'no_snapshot_available',
      code: JsonRpcErrorCode.NotFound,
      when: `No nearby capture, a listed capture unavailable for replay, access refused, or an archived 4xx or 5xx page requested without as_archived. Also covers a redirect to an unavailable capture, a missing or unsupported redirect target, a loop or more than ${MAX_REPLAY_REDIRECTS} redirects. With as_archived, you can read archived errors, but Wayback can still refuse access.`,
      recovery:
        'Use ia_find_snapshots in history mode to try a different timestamp if one is listed. Even a capture listed with status_filter "200" may be unavailable for replay.',
      severity: 'warning',
    },
    {
      reason: 'non_text_capture',
      code: JsonRpcErrorCode.NotFound,
      when: 'The capture Wayback served is an image, archive, or other non-text media type, or a PDF that exceeds 25 MiB, is empty (0 bytes), is password-protected (encrypted), or is damaged and cannot be read.',
      recovery:
        'Download the original file from the replay URL the message names, or use ia_find_snapshots in history mode to find another capture of this URL whose mimetype is HTML, text, or a readable PDF.',
      severity: 'warning',
    },
    {
      reason: 'content_fetch_failed',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Wayback was unreachable, slow, rate-limited or unable to supply the latest capture or its unmodified text. Even below 25 MiB a PDF download or extraction can exceed the call deadline (normally 55 s). Also covers an incomplete search or unread page at the deadline, a temporary storage failure or a required HTML attribute over 4,194,304 characters.',
      recovery: 'The Wayback Machine is temporarily unavailable; retry in a few seconds.',
    },
  ],

  async handler(input, ctx) {
    const deadline = startCallDeadline(ctx.signal);
    if (input.timestamp === undefined) {
      if (!getServerConfig().allowOmittedTimestamp) {
        throw ctx.fail(
          'invalid_timestamp',
          'This server requires timestamp. Pass an empty string to use the capture URL’s timestamp or the latest capture.',
          {
            field: 'timestamp',
            ...ctx.recoveryFor('invalid_timestamp'),
          },
        );
      }
      ctx.log.info('Reading an omitted timestamp as blank');
      omittedTimestamps.add(1);
    }
    const svc = getWaybackService();
    // Before any request: a Wayback capture URL reads as its original URL at its own
    // timestamp; otherwise a blank timestamp reads the latest capture.
    const target = readCaptureTarget(input.url, input.timestamp);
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
    // The matcher's own test, not the schema's String#trim (which keeps U+0085): only White_Space is blank.
    const phrase = input.find === undefined ? undefined : compilePhrase(input.find);

    // Only a full 14-digit timestamp reads wildcard syntax literally; blank and 1–13 digit
    // timestamps keep the wildcard_url guard even though 1–13 digits now go straight to replay.
    const exact = timestamp?.length === 14 ? timestamp : undefined;
    const matchType = cdxMatchType(url);
    if (!exact && matchType !== 'exact') {
      throw ctx.fail(
        'wildcard_url',
        `${url} ${WILDCARD_READING[matchType]}, answering with a capture of whichever URL and date it picks. Wildcards apply to ia_find_snapshots history mode only; a full 14-digit timestamp reads the URL literally.`,
        ctx.recoveryFor('wildcard_url'),
      );
    }

    // Upstream failures map onto declared contract entries so callers receive the reason
    // and recovery hint: a NotFound from the page fetch naming a media type is a capture
    // that holds no text; any other means no readable capture there — none at all, or an
    // archived error page — and a ServiceUnavailable from the lookup or the page fetch
    // means the Wayback Machine is unreachable or refused the request. The lookup's own
    // no_snapshot_available passes through as thrown. Once the page fetch starts, its
    // messages name the timestamp asked for, or the capture a blank one resolved to.
    let fetching: string | undefined;
    try {
      const resolved =
        timestamp !== undefined
          ? { snapshotUrl: svc.buildReplayUrl(timestamp, url), timestamp }
          : await svc.findLatestAvailable(url, ctx, deadline);
      fetching = timestamp ?? resolved.timestamp;
      const ceiling = getServerConfig().maxSnapshotChars;
      const maxChars = Math.min(input.max_chars ?? ceiling, ceiling);
      const content = await svc.fetchContent(resolved.snapshotUrl, ctx, deadline, {
        ...(input.include_links && { links: true }),
        ...(input.as_archived && { asArchived: true }),
        page: { offset: input.char_offset, maxChars, phrase },
      });
      const resolvedTimestamp = content.timestamp ?? resolved.timestamp;
      const totalChars = content.page?.totalChars ?? content.text.length;
      const matchOffset = content.page
        ? content.page.matchOffset
        : phrase && findPhrase(content.text, phrase, input.char_offset);
      const missed = phrase !== undefined && matchOffset === undefined;
      const charOffset = matchOffset ?? input.char_offset;
      const text = missed
        ? ''
        : content.page
          ? content.text
          : content.text.slice(charOffset, charOffset + maxChars);
      const nextOffset = charOffset + text.length;
      const hasMore =
        !missed && (nextOffset < totalChars || content.truncatedAtBytes !== undefined);

      const notices: string[] = [];
      const statusCode = Number(content.status);
      if (input.as_archived && statusCode >= 400 && statusCode <= 599) {
        notices.push(
          `The site served an HTTP ${statusCode} error page when this capture was taken; the text is that error page, not the page itself.`,
        );
      }
      if (content.redirects) {
        notices.push(
          `The capture${redirectChain(content.redirects, code)}, and the text comes from the capture Wayback served for that URL (replay_url).`,
        );
      }
      if (content.pdfNoTextLayer) {
        const pages = content.pageCount !== undefined ? `${content.pageCount}-page ` : '';
        notices.push(
          `This ${pages}PDF has no extractable text layer; view or download the original at ${code(content.replayUrl)}.`,
        );
      }
      if (content.truncatedAtBytes !== undefined) {
        const bytes = content.truncatedAtBytes.toLocaleString('en-US');
        const scope = content.page?.provisionalBase
          ? 'Counts cover the portion read. A later HTML base URL can change relative links, their distinct count or a relative redirect_target.'
          : 'Counts cover the portion read and can grow on later pages.';
        notices.push(
          `The scan ${content.partial ? 'timed out' : 'stopped'} after the first ${bytes} bytes. ${scope}`,
        );
      }
      if (input.max_chars !== undefined && input.max_chars > ceiling) {
        const max = ceiling.toLocaleString('en-US');
        notices.push(
          `max_chars ${input.max_chars.toLocaleString('en-US')} is above this server's maximum of ${max} characters per call, so this page holds up to ${max}.`,
        );
      }
      /**
       * Wayback can change the original URL even without an archived HTTP redirect.
       * For a capture of another capture, retain the outer URL to pin its timestamp.
       */
      const sameCapture = code(captureTargetUrl(content.replayUrl, url).url);
      // The options a call names so that it reads this capture the same way again.
      const sameRead = [
        ...(input.include_links ? ['include_links true'] : []),
        ...(input.as_archived ? ['as_archived true'] : []),
      ];
      if (hasMore) {
        const call = listOf([
          `url ${sameCapture}`,
          `timestamp ${resolvedTimestamp} (resolved_timestamp)`,
          `char_offset ${nextOffset}`,
          ...sameRead,
        ]);
        notices.push(
          `${content.partial ? 'The scan is incomplete' : 'More text follows'}: call ia_get_snapshot again with ${call} for the next page.`,
        );
      }
      // The empty page at 0 of an empty capture needs no notice; with find, the miss notice explains the page.
      if (phrase === undefined && charOffset > 0 && charOffset >= totalChars) {
        notices.push(
          totalChars === 0
            ? `char_offset ${charOffset} is past the end of this capture's text, which is empty.`
            : `char_offset ${charOffset} is at or past the end of this capture's ${totalChars} characters; use a char_offset below ${totalChars}.`,
        );
      }
      if (missed) {
        const read = input.as_archived ? ', read with as_archived true,' : '';
        notices.push(
          `No match for find in the capture of ${sameCapture} at ${resolvedTimestamp} (resolved_timestamp)${read} from char_offset ${input.char_offset} to the end of its text. Straight and curly quotes and dash variants match each other; other punctuation must match exactly.`,
        );
      }
      // One string: a later ctx.enrich.notice() call replaces an earlier one.
      if (notices.length) ctx.enrich.notice(notices.join(' '));
      ctx.log.info('Snapshot content fetched', {
        url,
        resolvedTimestamp,
        totalChars,
        hasMore,
      });

      return {
        text,
        replay_url: content.replayUrl,
        resolved_timestamp: resolvedTimestamp,
        resolved_status: content.status,
        ...(content.redirectTarget !== undefined && { redirect_target: content.redirectTarget }),
        char_offset: charOffset,
        ...(matchOffset !== undefined && { match_offset: matchOffset }),
        max_chars: maxChars,
        has_more: hasMore,
        total_chars: totalChars,
        ...(content.pageCount !== undefined && { page_count: content.pageCount }),
        ...(content.links && {
          links: missed ? [] : linksOnPage(content.links, charOffset, nextOffset, totalChars),
          total_links: content.page?.totalLinks ?? content.links.length,
        }),
      };
    } catch (err) {
      if (
        fetching !== undefined &&
        err instanceof McpError &&
        err.code === JsonRpcErrorCode.NotFound
      ) {
        const { captureTimestamp, deadEnd, detail, mediaType, redirects, replayUrl, status } =
          err.data ?? {};
        if (deadEnd !== undefined) {
          const end = deadEnd as RedirectDeadEnd;
          const chain = redirects as ArchivedRedirect[];
          const baseRecovery = ctx.recoveryFor('no_snapshot_available');
          const recovery =
            !input.as_archived &&
            end.kind === 'archived_error' &&
            end.status >= 400 &&
            end.status <= 599
              ? archivedErrorRecovery(
                  end.captureTimestamp,
                  end.replayUrl,
                  chain.at(-1)?.target ?? url,
                  baseRecovery.recovery?.hint ?? '',
                )
              : baseRecovery;
          throw ctx.fail(
            'no_snapshot_available',
            deadEndMessage(url, fetching, chain, end),
            recovery,
            { cause: err },
          );
        }
        if (mediaType !== undefined) {
          const served =
            typeof detail === 'string'
              ? `${detail}; the original file is at ${replayUrl}.`
              : `is ${mediaType}, not text, so it has no text to return; the original file is at ${replayUrl}.`;
          throw ctx.fail(
            'non_text_capture',
            redirects
              ? `${redirectedFrom(url, redirects as ArchivedRedirect[])}; the capture Wayback served for that URL ${served}`
              : `The capture of ${url} that Wayback served ${served}`,
            { mediaType, replayUrl, ...ctx.recoveryFor('non_text_capture') },
            { cause: err },
          );
        }
        const refusal = captureTimestamp === undefined && typeof status === 'number' ? status : 0;
        if (NOT_SERVED.has(refusal)) {
          throw ctx.fail(
            'no_snapshot_available',
            notServedMessage(url, refusal),
            { recovery: { hint: NOT_SERVED_HINT } },
            { cause: err },
          );
        }
        const baseRecovery = ctx.recoveryFor('no_snapshot_available');
        const recovery =
          !input.as_archived &&
          typeof captureTimestamp === 'string' &&
          typeof status === 'number' &&
          status >= 400 &&
          status <= 599
            ? archivedErrorRecovery(
                captureTimestamp,
                typeof replayUrl === 'string' ? replayUrl : undefined,
                url,
                baseRecovery.recovery?.hint ?? '',
              )
            : baseRecovery;
        throw ctx.fail(
          'no_snapshot_available',
          captureTimestamp !== undefined
            ? `The capture of ${url} at ${captureTimestamp} is an archived HTTP ${status} error page — the site returned that error when it was captured, so the capture holds no copy of the page itself.`
            : refusal && refusal !== 404
              ? `The Wayback Machine refused the replay request for ${url} at ${fetching} with HTTP ${refusal}.`
              : timestamp === undefined
                ? `Wayback lists a capture of ${url} at ${fetching}, but could not replay it.`
                : `Wayback could not replay ${url} at timestamp ${fetching}.`,
          recovery,
          { cause: err },
        );
      }
      if (err instanceof McpError && err.code === JsonRpcErrorCode.ServiceUnavailable) {
        // A lookup failure's message already says what could not be looked up. When the
        // service named its own next step (wait out a rate limit, or list captures in
        // history mode), that step and its retry fields replace the generic hint.
        const { recovery, retryable, retryAfter } = err.data ?? {};
        throw ctx.fail(
          'content_fetch_failed',
          fetching !== undefined
            ? `Could not fetch the archived page for ${url} near ${fetching}: ${err.message}`
            : err.message,
          {
            ...ctx.recoveryFor('content_fetch_failed'),
            ...(recovery !== undefined && { recovery }),
            ...(retryable !== undefined && { retryable }),
            ...(retryAfter !== undefined && { retryAfter }),
          },
          { cause: err },
        );
      }
      throw err;
    }
  },

  format: (result) => {
    const count = (n: number) => n.toLocaleString('en-US');
    const matchOffset =
      result.match_offset === undefined ? '' : ` | **Match Offset:** ${count(result.match_offset)}`;
    const pages =
      result.page_count === undefined ? '' : ` | **Pages:** ${count(result.page_count)}`;
    const lines: string[] = [
      `**Replay URL:** ${markdownLink(result.replay_url, result.replay_url)}`,
      `**Resolved Timestamp:** ${escapeMarkdownInline(result.resolved_timestamp)} | **Status:** ${escapeMarkdownInline(result.resolved_status)}${pages}`,
      ...(result.redirect_target === undefined
        ? []
        : [`**Redirect Target:** ${markdownLink(result.redirect_target, result.redirect_target)}`]),
      `**Offset:** ${count(result.char_offset)} | **Max Chars:** ${count(result.max_chars)} | **Total Chars:** ${count(result.total_chars)}${result.has_more ? ` — ${result.char_offset + result.text.length < result.total_chars ? 'more follows' : 'scan incomplete, check for more'} (next offset: ${count(result.char_offset + result.text.length)})` : ' — end of text'}${matchOffset}`,
      '',
      '---',
      '',
      escapeMarkdownInline(result.text),
    ];
    const { links, total_links } = result;
    if (links && total_links !== undefined) {
      lines.push('', `**Links on this page:** ${count(links.length)} of ${count(total_links)}`);
      if (links.length > 0) lines.push('');
      for (const link of links) lines.push(`- ${markdownLink(link.text, link.url)}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
