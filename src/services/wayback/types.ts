/**
 * @fileoverview Domain types for the Wayback Machine service.
 * @module services/wayback/types
 */

import type { CdxRecord } from './cdx-page.js';

/** The capture nearest a requested timestamp, or the latest one when none is given, from the Wayback replay or the Availability/CDX fallback. */
export interface ClosestSnapshot {
  /** Set when closest mode fell back from the replay to the Availability API / CDX lookup, which prefers 2xx captures. */
  notice?: string;
  /** Replay URL of the capture on https://web.archive.org. */
  snapshotUrl: string;
  /** HTTP status at capture time when known (`-` for a CDX revisit record). */
  status?: string;
  /** Timestamp of the capture in YYYYMMDDHHMMSS format. */
  timestamp: string;
}

/** Paginated CDX history result. */
export interface CdxHistoryResult {
  /**
   * What paging by CDX's own key can omit — a wildcard url, or a key the server did not issue —
   * plus the fields needed to continue or restart if cursor storage was unavailable.
   */
  notice?: string;
  /** CDX records for this page. */
  records: CdxRecord[];
  /** Opaque resume key for fetching the next page, if available. */
  resumeKey?: string;
  /** An omitted revisit or incomplete collapse can leave an empty page inconclusive. */
  unconfirmed?: boolean;
}

/**
 * An archived redirect a replay passed through: a capture of the 3xx the site itself sent,
 * which Wayback replays with that status and the capture's `Memento-Datetime`.
 */
export interface ArchivedRedirect {
  /**
   * Timestamp (YYYYMMDDHHMMSS) of the redirect capture, from its `Memento-Datetime`; the header
   * as sent when it is not an HTTP date.
   */
  captureTimestamp: string;
  /** The HTTP status the site redirected with when it was captured. */
  status: number;
  /** Where it points: the original URL of the Wayback capture URL in its `Location`. */
  target: string;
}

/**
 * How a replay's redirects ended without a readable capture. The first three follow an
 * archived redirect and concern its target: Wayback has not archived it (a 404 with no
 * `Memento-Datetime`), its capture is an archived error page, or Wayback refused to replay
 * it. The rest can end any chain: a `Location` already requested, a redirect past
 * `MAX_REPLAY_REDIRECTS`, a 3xx with no `Location`, or one that is unparseable, not http(s),
 * or off the Wayback hosts.
 * `captureTimestamp` is set when the 3xx that ended the chain is itself an archived redirect.
 */
export type RedirectDeadEnd =
  | { kind: 'not_archived' }
  | { kind: 'archived_error'; status: number; captureTimestamp: string; replayUrl?: string }
  | { kind: 'refused'; status: number }
  | { kind: 'loop'; url: string }
  | { kind: 'too_many_redirects' }
  | { kind: 'no_location'; status: number; captureTimestamp?: string }
  | { kind: 'bad_location'; status: number; location: string; captureTimestamp?: string };

/** A link in a capture's page text. */
export interface PageLink {
  /**
   * Absolute UTF-16 offset in the capture where the link's first occurrence starts: its
   * text, or for an occurrence with none (an image-only link), the end of the text before it.
   */
  offset: number;
  /**
   * The link's text as it reads in the page text, on one line: the first non-empty text among
   * its occurrences; empty when none has any, as for an image-only link.
   */
  text: string;
  /** Where it points: an absolute http(s) URL, fragment dropped. */
  url: string;
}

/** Fetched snapshot content. */
export interface SnapshotContent {
  /**
   * The page's links, each target once in document order (ascending `offset`); set only when
   * `fetchContent` was asked for links, and empty for a capture that is not HTML.
   */
  links?: PageLink[] | undefined;
  /** Counts through the scanned prefix and the first phrase match, for a paged read. */
  page?: {
    totalChars: number;
    matchOffset?: number;
    totalLinks?: number;
    provisionalBase?: boolean;
  };
  /** Total page count of a PDF capture; absent on HTML, plain-text, and redirect captures. */
  pageCount?: number | undefined;
  /** The scan ran short of time after reaching the requested offset. */
  partial?: boolean;
  /** True when a PDF capture has no extractable text on any page (e.g. a scanned image PDF). */
  pdfNoTextLayer?: boolean | undefined;
  /**
   * The archived redirects the replay followed to the served capture, in order; absent when
   * it passed through none. Wayback's own redirects to a nearest capture are not listed.
   */
  redirects?: ArchivedRedirect[] | undefined;
  /**
   * Set only by an as-archived read (`fetchContent`'s `asArchived`): where the capture
   * redirects, as an absolute http(s) URL without its fragment — an archived redirect's
   * `Location` target, or the URL an HTML capture's meta refresh names when that is not the
   * page's own URL. Absent when the capture names neither.
   */
  redirectTarget?: string | undefined;
  /**
   * Replay URL of the capture Wayback served — where the replay's redirects ended; its `id_`
   * form after an as-archived read.
   */
  replayUrl: string;
  /** HTTP status Wayback replayed the served capture with. */
  status: string;
  /**
   * The requested text: an HTML page
   * stripped to plain text, or another text type's body as archived; empty for an archived
   * redirect an as-archived read ended on.
   */
  text: string;
  /** Capture timestamp (YYYYMMDDHHMMSS) read from `replayUrl`, or from a valid `Memento-Datetime` when the replay answered directly on a shorter timestamp. */
  timestamp?: string | undefined;
  /** When the read stopped before EOF, how many leading bytes were scanned. */
  truncatedAtBytes?: number | undefined;
}
