/**
 * @fileoverview Private working storage for a single streamed document.
 * @module services/scan-storage
 */

import type { DatabaseSync } from 'node:sqlite';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

/**
 * SQLite's empty filename opens a private temporary database, automatically removed on
 * close, including when the scan is cancelled. Only large scans need the module.
 */
export class ScanStorage {
  private database?: DatabaseSync;

  get db(): DatabaseSync {
    if (!this.database) {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
      this.database = new DatabaseSync('');
      this.database.exec(
        'PRAGMA temp_store=FILE; PRAGMA cache_size=-2048; PRAGMA journal_mode=OFF; BEGIN',
      );
    }
    return this.database;
  }

  close(): void {
    this.database?.close();
  }
}

/** Report a local spill failure without exposing any captured text or filesystem paths. */
export function storageError(error: unknown): unknown {
  if (error instanceof Error && 'code' in error && String(error.code).includes('SQLITE')) {
    return serviceUnavailable(
      'Temporary storage for this capture is unavailable.',
      {
        retryable: false,
        recovery: {
          hint: 'Check space in the temporary directory or open the capture in a browser.',
        },
      },
      { cause: error },
    );
  }
  return error;
}
