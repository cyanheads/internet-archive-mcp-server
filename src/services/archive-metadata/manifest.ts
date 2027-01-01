/**
 * @fileoverview Read the same named entries from an item record and its /files endpoint.
 * @module services/archive-metadata/manifest
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { invalidParams, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { ArchiveFile } from './types.js';

const FILE_FIELDS = [
  'format',
  'size',
  'md5',
  'title',
  'track',
  'length',
  'source',
  'original',
] as const;

/** True when `value` is a non-null, non-array object. */
export function isEntry(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Missing names prevent ruling out a file even when no reliable total was supplied. */
export function manifest(identifier: string, entries: unknown, count?: unknown) {
  const files: ArchiveFile[] = [];
  const base = `https://archive.org/download/${encodeURIComponent(identifier)}/`;
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (!isEntry(entry)) continue;
      const { name } = entry;
      if (typeof name !== 'string' || !name || !name.isWellFormed()) continue;
      const file: ArchiveFile = { name, downloadUrl: `${base}${encodeURIComponent(name)}` };
      for (const field of FILE_FIELDS) {
        const value = entry[field];
        if (typeof value === 'string' && value !== '') file[field] = value;
      }
      if (entry.private === 'true') file.private = true;
      files.push(file);
    }
  }
  const declaredFileCount =
    typeof count === 'number' && Number.isSafeInteger(count) && count > files.length
      ? count
      : undefined;
  return {
    files,
    declaredFileCount,
    incomplete:
      declaredFileCount !== undefined || !Array.isArray(entries) || entries.length !== files.length,
  };
}

/**
 * Resolve the caller's spelling before checking format. A partial list can hide an exact
 * match or another alias. On resume only the cursor's stored filename may be returned.
 */
export function namedFile(
  files: ArchiveFile[],
  name: string,
  incomplete: boolean,
  ctx: Context,
  pinnedName?: string,
): ArchiveFile | undefined {
  const exact = files.find((f) => f.name === name);
  if (exact) return pinnedName === undefined || name === pinnedName ? exact : undefined;
  if (incomplete || name === pinnedName) return;

  const normalized = name.normalize('NFC');
  const matches = files.filter((f) => f.name.normalize('NFC') === normalized);
  if (pinnedName !== undefined)
    return matches.length === 1 && matches[0]?.name === pinnedName ? matches[0] : undefined;
  if (matches.length > 1) {
    throw invalidParams(
      `Several files match after Unicode normalization. Pass an exact filename from ${JSON.stringify(matches.map((f) => f.name))}.`,
      { reason: 'invalid_file', file: name, ...ctx.recoveryFor('invalid_file') },
    );
  }
  return matches[0];
}

/** An incomplete list cannot support a definitive file miss. */
export function incompleteManifest(ctx: Context) {
  return serviceUnavailable(
    'The Archive returned an incomplete file list. It is unclear whether the requested file exists.',
    {
      reason: 'archive_unavailable',
      ...ctx.recoveryFor('archive_unavailable'),
    },
  );
}
