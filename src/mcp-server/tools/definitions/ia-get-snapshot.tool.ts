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
    case 'not_archived':
      return 'the Wayback Machine has not archived that URL';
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
    "Fetch the archived content of a URL at a specific Wayback Machine timestamp, or of the capture a Wayback capture URL such as a replay_url names. Any 1–14 digit timestamp goes directly to the Wayback replay and resolves to the capture nearest it (near the end of the period for fewer than 14 digits) regardless of HTTP status, with no Availability/CDX fallback; omitting timestamp or passing a blank string (without a capture URL) looks up the latest 2xx capture via the Availability API, then CDX. Returns the capture as text — an HTML page as readable plain text in lines, its markup stripped and its table cells separated by tabs, another text type (plain text, JSON, XML, JavaScript) as stored — and the replay URL of the capture Wayback served, for browser access. With include_links, it also returns the links on the page as text and URL, so a linked page can be read next. With as_archived, it reads the capture as archived, from its id_ form, instead of following its redirects to another capture: a captured HTTP redirect comes back as itself, redirect_target names where that redirect, or the meta refresh of an HTML capture, points, and a captured 4xx or 5xx error page returns its text with resolved_status set to that status and a notice saying the site served an error page (Wayback's own errors without Memento-Datetime still fail). A capture of a PDF, image, or other non-text file fails as non_text_capture. Long text comes one page at a time: has_more says to continue and total_chars counts the text scanned so far, and char_offset reads further — pass it with the url and timestamp the notice names, so every page comes from the same capture; after an archived redirect that url differs from the one sent. To jump to a passage, pass find with a phrase: the page starts at its first match at or after char_offset, and match_offset reports where; the char_offset the next-page notice names, passed with the same find, searches on from the end of that page. Use ia_find_snapshots first to discover valid timestamps for a URL.",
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
        'Target Wayback timestamp: 1–14 digits — YYYYMMDDHHMMSS or a prefix of it — or an ISO 8601 date or UTC date-time such as "2020-01-01" or "2020-01-01T12:00:00Z". Any 1–14 digits go straight to the replay (web/<digits>/<url>, or web/<digits>id_/<url> with as_archived) with no Availability/CDX fallback: a full 14 digits reads that capture or the one Wayback redirects it to, and a shorter value names a period and resolves to the capture nearest its end regardless of HTTP status ("2015" can resolve to one from early January 2016; an archived error page fails as no_snapshot_available unless as_archived is true). Omit timestamp or pass a blank string to use the timestamp of a Wayback capture URL passed as url, else the latest 2xx capture via the Availability API (then CDX). A server that requires timestamp accepts a blank string. Example: "20200101120000" for noon on January 1, 2020.',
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
        'Maximum characters this page holds. Defaults to the server-configured maximum (IA_MAX_SNAPSHOT_CHARS, typically 50 000); a larger value is served at that maximum, with a notice.',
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
        "Read the capture as archived, from its id_ form (web.archive.org/web/<timestamp>id_/<url>), rather than following its replay's redirects to another capture. Wayback's own redirect to the nearest capture is still followed. A capture of the site's own HTTP redirect is returned as itself — resolved_status its status (such as 301), empty text, and redirect_target where it points — with no further request; an HTML capture's meta refresh sets redirect_target beside its text. A capture whose archived status is 4xx or 5xx (carrying Memento-Datetime) returns its text immediately with resolved_status set to that status and a notice saying the site served an error page; paging, find, include_links, and meta-refresh redirect_target work as usual, while a non-text error body still fails as non_text_capture and a Wayback error without Memento-Datetime (such as an excluded-site 403) still fails. Links, base URLs and meta refreshes in raw HTML keep any Wayback capture URLs the author wrote. replay_url is then the id_ URL, and another text type is read from that one response. A capture of a redirect to another form of the same URL, such as http:// to https://, is still answered with Wayback's redirect to a capture of the target, which resolved_timestamp names. Keep it set for the next page, as the next-page notice does, so every page comes from the same capture as archived.",
      ),
  }),

  output: z.object({
    text: z
      .string()
      .describe(
        "One page of the capture's text: up to max_chars characters from char_offset. An HTML page is reduced to readable plain text in lines: scripts, styles, comments, and tags removed and character references decoded; each block element (paragraph, heading, list item, table row) and <br> starts a new line; the cells of a table row are separated by tabs, empty cells included; the tags of text-level elements (a, b, i, span, sup, …) add no space, so text the page writes without a space has none, though a link and the element beside it keep one space between two words outside CJK text; <pre> text keeps its spacing and line breaks, and elsewhere a whitespace run reads as one space and blank lines collapse to one. Left out are a <template>'s content, unless it declares a shadow root, and the content of an inline element (span, a, sup, …) the page hides with its own hidden attribute or inline display:none style; content hidden by a class, a stylesheet, or a hidden block element stays. Another text type (plain text, JSON, XML, JavaScript) is the body as archived, line breaks and markup kept. Larger captures stream beyond the first 4 MiB as needed to reach this page or finish a search.",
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
    replay_url: z
      .string()
      .describe(
        `Wayback Machine replay URL (https://web.archive.org) of the capture the text came from — where the replay's redirects ended: Wayback's own to the nearest capture, and archived redirects (a capture of the site's own 3xx, which the notice names), followed for up to ${MAX_REPLAY_REDIRECTS} redirects on the Wayback Machine. With as_archived it is an id_ URL, and an archived redirect ends the read instead of being followed.`,
      ),
    resolved_timestamp: z
      .string()
      .describe(
        'Timestamp (YYYYMMDDHHMMSS) of the capture the text came from, read from replay_url (or a valid Memento-Datetime when the replay answered directly on a shorter timestamp), falling back to the requested timestamp digits when neither supplies 14 digits.',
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
        'With as_archived, states when the site served a 4xx or 5xx error page and the returned text is that error page (not emitted for 3xx redirects). Names the timestamp, HTTP status and target of each archived redirect followed. The text comes from the capture served for the final target. Also reports an over-limit max_chars or a scan stopped before EOF. When has_more is true, gives the url, timestamp, char_offset and any enabled include_links or as_archived for the next page. Without find, a positive offset at or past the end names the final length or says the text is empty. A find miss names the url, timestamp, starting offset and as_archived when enabled.',
      ),
  },

  errors: [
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
      when: `No capture exists near the requested timestamp for this URL; without as_archived, the capture there is an archived error page — the HTTP 4xx or 5xx the site itself returned when it was captured (with as_archived true, archived 4xx/5xx pages return their text with a notice, while Wayback's own errors without Memento-Datetime still fail); the Wayback Machine refused the replay request with an HTTP 4xx, as it does for a site excluded from the archive; the replay's redirects reach no readable capture — the target of an archived redirect (a capture of the site's own 3xx) was never archived, is an archived error page, or was refused, or the redirects loop, run past ${MAX_REPLAY_REDIRECTS}, or reach a 3xx with no Location or a Location that is not an http(s) Wayback Machine URL — answered after one attempt; or, when timestamp is omitted or blank, the closest-capture lookup answered HTTP 403, 410, or 451, the Wayback Machine declining to serve the URL at all.`,
      recovery:
        'Use ia_find_snapshots in history mode to discover what snapshots actually exist for this URL; status_filter "200" lists only captures with readable content.',
      severity: 'warning',
    },
    {
      reason: 'non_text_capture',
      code: JsonRpcErrorCode.NotFound,
      when: 'The capture Wayback served is not text — a PDF, image, archive, or other non-text media type — so it holds no text to return.',
      recovery:
        'Download the original file from the replay URL the message names, or use ia_find_snapshots in history mode to find a capture of this URL whose mimetype is HTML or another text type.',
      severity: 'warning',
    },
    {
      reason: 'content_fetch_failed',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The archived page could not be fetched — the Wayback Machine answered HTTP 429, or 408, 425, or 5xx after retries, did not answer within the request timeout, or could not be reached, or refused the unmodified (id_) form of a text capture it had replayed, or that form's redirects reached no readable capture — or, when timestamp was omitted or blank, its latest 2xx capture could not be looked up: the closest-capture lookup found no capture or answered HTTP 429, or 408, 425, or 5xx after retries, an unreadable response, or an error in place of a capture, and its CDX fallback failed or had no time left; or the lookup refused the request with another 4xx, did not answer within the request timeout, or could not be reached; or the lookup and the fetch together did not finish within the call's 55 s deadline (the request timeout when that is longer). Also returned when a scan times out before reaching the page or completing a search, temporary storage fails, or a required HTML attribute exceeds 4,194,304 characters.",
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
        const { captureTimestamp, deadEnd, mediaType, redirects, replayUrl, status } =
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
          const served = `is ${mediaType}, not text, so it has no text to return; the original file is at ${replayUrl}.`;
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
              : `No capture found at ${url} for timestamp ${fetching}.`,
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
    const lines: string[] = [
      `**Replay URL:** ${markdownLink(result.replay_url, result.replay_url)}`,
      `**Resolved Timestamp:** ${escapeMarkdownInline(result.resolved_timestamp)} | **Status:** ${escapeMarkdownInline(result.resolved_status)}`,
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
