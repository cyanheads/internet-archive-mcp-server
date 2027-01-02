/**
 * @fileoverview Revisit record detection, CDX filter construction, and digest resolution.
 * @module services/wayback/cdx-revisits
 */

import type { CdxRecord } from './cdx-page.js';

/** CDX media type recorded for an unchanged recapture referencing an earlier WARC record. */
export const REVISIT_MIMETYPE = 'warc/revisit';

/**
 * Base32 SHA-1 digest of a zero-byte payload. Redirects (301/302), 204s, and empty 200s share
 * this digest, so a filtered CDX page can hide conflicting statuses; revisits carrying it
 * must verify through the unfiltered `!statuscode:-` follow-up rather than on-page rows alone.
 */
export const EMPTY_BODY_DIGEST = '3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ';

/**
 * Extra raw CDX rows requested on filtered exact-URL pages so small limits (such as `limit: 1`)
 * resolve nearby originals on-page in one request and absorb dropped revisits without looping.
 */
export const REVISIT_FETCH_CUSHION = 20;

/** Maximum unique unknown revisit digests queried in the single follow-up CDX lookup (avoids HTTP 414). */
export const MAX_FOLLOWUP_DIGESTS = 30;

/** Maximum rows requested in the single follow-up digest lookup. */
export const FOLLOWUP_CDX_LIMIT = 1_000;

/** Maximum extra follow-up queries to rescue unknown digests starved out of a capped batch. */
export const MAX_RESCUE_QUERIES = 3;

/** Maximum retries for a capped multi-digest positive-match settlement query. */
export const MAX_SETTLE_RETRIES = 2;

/**
 * Java-regex metacharacters. CDX reads a `filter` value as a Java regex, so each is escaped for
 * a media type or digest to match only itself.
 */
const REGEX_METACHARACTERS = /[\\^$.|?*+()[\]{}]/g;

/** Escape Java-regex metacharacters for a CDX `filter` value. */
function escapeCdxRegex(value: string): string {
  return value.replace(REGEX_METACHARACTERS, '\\$&');
}

/** Active revisit-resolution criteria for an exact-URL non-`urlkey` filtered history query. */
export interface RevisitFilterConfig {
  /** Lowercased media type when filtering by a non-revisit type; undefined when omitted or `warc/revisit`. */
  resolvedMimetypeFilter?: string | undefined;
  /** 3-digit HTTP status code filter when set. */
  statusFilter?: string | undefined;
}

/** Observed non-revisit capture metadata for one content digest. */
export interface DigestInfo {
  /** Unique normalized media type across non-revisit rows, `'ambiguous'` on disagreement, or undefined. */
  mimetype: string | 'ambiguous' | undefined;
  /** Unique HTTP status across non-revisit rows, `'ambiguous'` on disagreement, or undefined. */
  status: string | 'ambiguous' | undefined;
}

/** Result of applying resolved digest metadata to a raw CDX page slice. */
export interface RevisitResolutionResult {
  /** Whether at least one unresolved row in the consumed prefix fell past `MAX_FOLLOWUP_DIGESTS`. */
  hitDigestCap: boolean;
  /** Matching rows (up to `targetCount`), paired with their index in the input slice. */
  kept: { record: CdxRecord; rawIndex: number }[];
  /** Whether at least one unresolved row in the consumed prefix came from an unsettled capped digest. */
  lookupCapped: boolean;
  /** Digests resolved to non-matches in the consumed prefix, never ambiguous or unknown ones. */
  mismatches: Set<string>;
  /** Positions in the primary listing whose revisit metadata could not be resolved. */
  unresolved: { rawIndex: number; timestamp: string }[];
}

/** Whether a CDX row is a revisit record (`statuscode: "-"` or `mimetype: "warc/revisit"`). */
export function isRevisitRecord(record: Pick<CdxRecord, 'statuscode' | 'mimetype'>): boolean {
  return record.statuscode === '-' || record.mimetype?.toLowerCase() === REVISIT_MIMETYPE;
}

/**
 * Normalize a CDX `mimetype` value to match CDX's `(?i)<type>(?:$|;)` filter semantics:
 * lowercased media type before any `;` parameter separator.
 */
export function normalizeMimetype(mimetype: string): string {
  const semi = mimetype.indexOf(';');
  return (semi < 0 ? mimetype : mimetype.slice(0, semi)).toLowerCase();
}

/**
 * Whether an exact-URL history query needs revisit admission and digest resolution.
 * Returns `undefined` for wildcards, `collapse: "urlkey"`, unfiltered queries, and
 * `mimetype_filter: "warc/revisit"` without `status_filter`.
 */
export function revisitFilterConfig(
  params: {
    collapse?: string | undefined;
    statusFilter?: string | undefined;
    mimetypeFilter?: string | undefined;
  },
  exact: boolean,
): RevisitFilterConfig | undefined {
  if (!exact || (params.collapse ?? 'timestamp:8') === 'urlkey') return;
  const resolvedMimetypeFilter =
    params.mimetypeFilter && params.mimetypeFilter !== REVISIT_MIMETYPE
      ? params.mimetypeFilter
      : undefined;
  if (!params.statusFilter && !resolvedMimetypeFilter) return;
  return {
    ...(params.statusFilter && { statusFilter: params.statusFilter }),
    ...(resolvedMimetypeFilter && { resolvedMimetypeFilter }),
  };
}

/**
 * Coverage notice for filtered `collapse: "urlkey"` or wildcard queries, where CDX filters
 * match original captures only and exclude unchanged `warc/revisit` recaptures.
 */
export function originalOnlyFilterNotice(
  params: {
    collapse?: string | undefined;
    statusFilter?: string | undefined;
    mimetypeFilter?: string | undefined;
  },
  exact: boolean,
): string | undefined {
  const urlkey = (params.collapse ?? 'timestamp:8') === 'urlkey';
  if (exact && !urlkey) return;
  const hasFilter =
    params.statusFilter !== undefined ||
    (params.mimetypeFilter !== undefined && params.mimetypeFilter !== REVISIT_MIMETYPE);
  if (!hasFilter) return;
  return urlkey
    ? 'Filtered urlkey listings match original captures only (excluding warc/revisit recaptures), so dates and counts may omit later recaptures.'
    : 'Filtered wildcard listings match original captures only (excluding warc/revisit recaptures), so results may omit later recaptures.';
}

/**
 * CDX `statuscode` filter. Uses a plain capturing group `(<status>|-)` when admitting revisits
 * because live CDX returns HTTP 500 on `(?:<status>|-)`.
 */
export function cdxStatusFilter(status: string, admitRevisits: boolean): string {
  return admitRevisits ? `statuscode:(${status}|-)` : `statuscode:${status}`;
}

/**
 * CDX `mimetype` filter. Matches case-insensitively with `(?i)` up to end-of-field or `;`,
 * admitting `warc/revisit` alongside the target media type when `admitRevisits` is true.
 * Places `(?i)` outside the outer group because live CDX returns HTTP 500 on `(?:(?i)...)`.
 */
export function cdxMimetypeFilter(mimetype: string, admitRevisits = false): string {
  const escaped = escapeCdxRegex(mimetype);
  return admitRevisits
    ? `mimetype:(?i)(?:${escaped}(?:$|;)|${REVISIT_MIMETYPE})`
    : `mimetype:(?i)${escaped}(?:$|;)`;
}

/** CDX uses Java regular expressions for both positive and negated digest filters. */
export function digestFilter(digests: readonly string[]): string {
  const escaped = digests.map(escapeCdxRegex);
  return `digest:${escaped.length === 1 ? escaped[0] : `(${escaped.join('|')})`}`;
}

/**
 * Build the bounded follow-up CDX query that looks up non-revisit captures for `digests`
 * across the URL's full history (no `from`, no `collapse`). Includes `timestamp` and `original`
 * so `readCdxPage` can parse the response directly.
 */
export function buildDigestFollowUpParams(
  url: string,
  digests: readonly string[],
): URLSearchParams {
  const qp = new URLSearchParams({
    url,
    output: 'json',
    fl: 'timestamp,original,statuscode,mimetype,digest',
    limit: String(FOLLOWUP_CDX_LIMIT),
  });
  qp.append('filter', digestFilter(digests));
  qp.append('filter', '!statuscode:-');
  return qp;
}

/**
 * Build the filtered positive-match CDX query that checks whether candidate mismatch digests
 * have any non-revisit original matching `config` across full history. Uses `limit=1` (no
 * `collapse`) for a single digest, and `collapse=digest` with `limit=1000` for multiple digests.
 */
export function buildPositiveMatchParams(
  url: string,
  digests: readonly string[],
  config: RevisitFilterConfig,
): URLSearchParams {
  const single = digests.length === 1;
  const qp = new URLSearchParams({
    url,
    output: 'json',
    fl: 'timestamp,original,statuscode,mimetype,digest',
    limit: single ? '1' : String(FOLLOWUP_CDX_LIMIT),
  });
  if (!single) qp.set('collapse', 'digest');
  qp.append('filter', digestFilter(digests));
  qp.append('filter', '!statuscode:-');
  qp.append('filter', `!mimetype:(?i)${REVISIT_MIMETYPE}`);
  if (config.statusFilter) qp.append('filter', cdxStatusFilter(config.statusFilter, false));
  if (config.resolvedMimetypeFilter) {
    qp.append('filter', cdxMimetypeFilter(config.resolvedMimetypeFilter, false));
  }
  return qp;
}

/**
 * Build the filtered conflict-check CDX query that checks whether candidate matching digests
 * have any non-revisit original conflicting with an expected `statuscode` or normalized
 * `mimetype` across full history. Uses `limit=1` (no `collapse`) for a single digest, and
 * `collapse=digest` with `limit=1000` for multiple digests.
 */
export function buildConflictMatchParams(
  url: string,
  digests: readonly string[],
  conflict: { field: 'status'; value: string } | { field: 'mimetype'; value: string },
): URLSearchParams {
  const single = digests.length === 1;
  const qp = new URLSearchParams({
    url,
    output: 'json',
    fl: 'timestamp,original,statuscode,mimetype,digest',
    limit: single ? '1' : String(FOLLOWUP_CDX_LIMIT),
  });
  if (!single) qp.set('collapse', 'digest');
  qp.append('filter', digestFilter(digests));
  qp.append('filter', '!statuscode:-');
  qp.append('filter', `!mimetype:(?i)${REVISIT_MIMETYPE}`);
  qp.append(
    'filter',
    conflict.field === 'status'
      ? `!${cdxStatusFilter(conflict.value, false)}`
      : `!${cdxMimetypeFilter(conflict.value, false)}`,
  );
  return qp;
}

/** Whether `info` has conflicting original metadata under `config` (never safe to exclude). */
export function isAmbiguousForConfig(
  info: DigestInfo | undefined,
  config: RevisitFilterConfig,
): boolean {
  return (
    info !== undefined &&
    (info.status === 'ambiguous' ||
      (config.resolvedMimetypeFilter !== undefined && info.mimetype === 'ambiguous'))
  );
}

/** Whether `info` is absent or missing a field required to evaluate `config`. */
export function isIncompleteForConfig(
  info: DigestInfo | undefined,
  config: RevisitFilterConfig,
): boolean {
  return (
    !info ||
    (config.statusFilter !== undefined && info.status === undefined) ||
    (config.resolvedMimetypeFilter !== undefined && info.mimetype === undefined)
  );
}

/** Whether `info` is an unambiguous non-match against `config` (with all required fields observed). */
export function isMismatchForConfig(
  info: DigestInfo | undefined,
  config: RevisitFilterConfig,
): boolean {
  if (!info || isAmbiguousForConfig(info, config) || isIncompleteForConfig(info, config)) {
    return false;
  }
  if (config.statusFilter !== undefined && info.status !== config.statusFilter) return true;
  return (
    config.resolvedMimetypeFilter !== undefined && info.mimetype !== config.resolvedMimetypeFilter
  );
}

/**
 * Index non-revisit captures by digest into `target` (or a new Map). Disagreement on status
 * or normalized mimetype across non-revisit rows sharing a digest marks that field `'ambiguous'`.
 * Pass `skipEmptyBody: true` when indexing a status/mimetype-filtered page so `EMPTY_BODY_DIGEST`
 * routes to the unfiltered `!statuscode:-` follow-up instead of trusting filtered on-page rows.
 */
export function indexNonRevisitDigests(
  records: readonly CdxRecord[],
  target: Map<string, DigestInfo> = new Map(),
  options?: { skipEmptyBody?: boolean },
): Map<string, DigestInfo> {
  const skipEmptyBody = options?.skipEmptyBody === true;
  for (const record of records) {
    if (!record.digest || isRevisitRecord(record)) continue;
    if (skipEmptyBody && record.digest.toUpperCase() === EMPTY_BODY_DIGEST) continue;
    const status = record.statuscode;
    const mimetype = record.mimetype ? normalizeMimetype(record.mimetype) : undefined;
    const existing = target.get(record.digest);
    if (!existing) {
      target.set(record.digest, { status, mimetype });
      continue;
    }
    if (status !== undefined) {
      if (existing.status === undefined) existing.status = status;
      else if (existing.status !== status) existing.status = 'ambiguous';
    }
    if (mimetype !== undefined) {
      if (existing.mimetype === undefined) existing.mimetype = mimetype;
      else if (existing.mimetype !== mimetype) existing.mimetype = 'ambiguous';
    }
  }
  return target;
}

type RevisitOutcome =
  | { kind: 'match'; record: CdxRecord }
  | { kind: 'mismatch'; digest: string }
  | { kind: 'unresolved' }
  | { kind: 'unknown'; digest: string };

function evaluateRow(
  record: CdxRecord,
  digestMap: ReadonlyMap<string, DigestInfo>,
  config: RevisitFilterConfig,
): RevisitOutcome {
  if (!isRevisitRecord(record)) return { kind: 'match', record };
  if (!record.digest) return { kind: 'unresolved' };
  const info = digestMap.get(record.digest);
  if (!info) return { kind: 'unknown', digest: record.digest };
  if (isAmbiguousForConfig(info, config)) return { kind: 'unresolved' };
  if (isIncompleteForConfig(info, config)) return { kind: 'unknown', digest: record.digest };
  if (isMismatchForConfig(info, config)) return { kind: 'mismatch', digest: record.digest };
  return {
    kind: 'match',
    record: info.status !== undefined ? { ...record, statuscode: info.status } : record,
  };
}

/**
 * Collect unique unknown revisit digests from the prefix of `rows` needed to guarantee
 * `targetCount` definite matches, so cushion rows past `limit + 1` matches never trigger a
 * follow-up lookup.
 */
export function collectUnknownDigests(
  rows: readonly CdxRecord[],
  onPageMap: ReadonlyMap<string, DigestInfo>,
  config: RevisitFilterConfig,
  targetCount: number,
): string[] {
  const unknown = new Set<string>();
  let definiteMatches = 0;
  for (const row of rows) {
    if (definiteMatches >= targetCount) break;
    const outcome = evaluateRow(row, onPageMap, config);
    if (outcome.kind === 'match') definiteMatches++;
    else if (outcome.kind === 'unknown') unknown.add(outcome.digest);
  }
  return [...unknown];
}

/**
 * Filter and resolve revisit rows in `rows` using `digestMap`, stopping once `targetCount`
 * matching rows are collected. Matching revisits keep `mimetype: "warc/revisit"` and report the
 * resolved `statuscode`.
 */
export function applyRevisitResolution(
  rows: readonly CdxRecord[],
  digestMap: ReadonlyMap<string, DigestInfo>,
  config: RevisitFilterConfig,
  targetCount: number,
  overflowDigests?: ReadonlySet<string>,
  unsettledCappedDigests?: ReadonlySet<string>,
): RevisitResolutionResult {
  const kept: RevisitResolutionResult['kept'] = [];
  const mismatches = new Set<string>();
  const unresolved: RevisitResolutionResult['unresolved'] = [];
  let hitDigestCap = false;
  let lookupCapped = false;
  for (const [rawIndex, row] of rows.entries()) {
    if (kept.length >= targetCount) break;
    const outcome = evaluateRow(row, digestMap, config);
    if (
      outcome.kind === 'match' &&
      (!isRevisitRecord(row) || !row.digest || !unsettledCappedDigests?.has(row.digest))
    ) {
      kept.push({ record: outcome.record, rawIndex });
    } else if (outcome.kind === 'mismatch' && !unsettledCappedDigests?.has(outcome.digest)) {
      mismatches.add(outcome.digest);
    } else {
      // Unsettled digests from a capped lookup may still have matching or conflicting originals beyond the sample.
      unresolved.push({ rawIndex, timestamp: row.timestamp });
      if (row.digest && overflowDigests?.has(row.digest)) hitDigestCap = true;
      if (row.digest && unsettledCappedDigests?.has(row.digest)) lookupCapped = true;
    }
  }
  return { kept, mismatches, unresolved, hitDigestCap, lookupCapped };
}

/**
 * Fill empty time groups in the primary listing without replacing a verified revisit.
 * The primary index, even for a replacement, is the position CDX must resume before.
 */
export function fillTimeGroups(
  resolution: RevisitResolutionResult,
  originals: readonly CdxRecord[],
  width: number,
  config: RevisitFilterConfig,
): number {
  const group = (record: Pick<CdxRecord, 'timestamp'>) => record.timestamp.slice(0, width);
  const matches = new Map<string, CdxRecord>();
  for (const row of originals) {
    if (
      isRevisitRecord(row) ||
      (config.statusFilter && row.statuscode !== config.statusFilter) ||
      (config.resolvedMimetypeFilter &&
        (!row.mimetype || normalizeMimetype(row.mimetype) !== config.resolvedMimetypeFilter))
    )
      continue;
    const key = group(row);
    if (!matches.has(key)) matches.set(key, row);
  }
  for (const { record } of resolution.kept) matches.delete(group(record));
  let recovered = 0;
  for (const slot of resolution.unresolved) {
    const key = group(slot);
    const record = matches.get(key);
    if (!record) continue;
    resolution.kept.push({ record, rawIndex: slot.rawIndex });
    matches.delete(key);
    recovered++;
  }
  if (recovered) resolution.kept.sort((a, b) => a.rawIndex - b.rawIndex);
  return recovered;
}

/** Notice disclosing revisit rows omitted from a filtered exact-URL page. */
export function unresolvedRevisitsNotice(
  unresolvedCount: number,
  options: { hitDigestCap?: boolean; lookupFailed?: boolean; lookupCapped?: boolean } = {},
): string | undefined {
  if (unresolvedCount <= 0) return;
  const noun = unresolvedCount === 1 ? 'revisit capture' : 'revisit captures';
  const verb = unresolvedCount === 1 ? 'was' : 'were';
  const reasons: string[] = [];
  if (options.lookupFailed) reasons.push('the digest lookup failed');
  if (options.hitDigestCap) reasons.push('the per-page digest lookup cap was reached');
  if (options.lookupCapped) reasons.push('the digest lookup reached its row limit');
  const detail =
    reasons.length > 0
      ? ` (${reasons.join('; ')})`
      : ' (missing or ambiguous original capture metadata)';
  return `${unresolvedCount} ${noun} could not be resolved against the filter${detail} and ${verb} omitted.`;
}

/**
 * Pick the nearest capture from a `queryCdxClosest` window, preferring the first `200` row
 * or the first revisit row whose digest matches a `200` row and no non-`200` non-revisit row
 * in the same window. Falls back to `records[0]` when none matches.
 */
export function pickCdxClosest(records: readonly CdxRecord[]): CdxRecord | undefined {
  const digestMap = indexNonRevisitDigests(records);
  for (const row of records) {
    if (row.statuscode === '200') return row;
    if (
      isRevisitRecord(row) &&
      row.digest !== undefined &&
      digestMap.get(row.digest)?.status === '200'
    ) {
      return { ...row, statuscode: '200' };
    }
  }
  return records[0];
}

/** Join non-empty notice clauses into one string, or undefined when none are present. */
export function joinNotices(first: string, ...rest: (string | undefined)[]): string;
export function joinNotices(...parts: (string | undefined)[]): string | undefined;
export function joinNotices(...parts: (string | undefined)[]): string | undefined {
  const present = parts.filter((part): part is string => Boolean(part));
  return present.length > 0 ? present.join(' ') : undefined;
}
