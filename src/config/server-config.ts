/**
 * @fileoverview Server-specific configuration for internet-archive-mcp-server.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  clampLimits: z
    .stringbool()
    .default(true)
    .describe('Serve larger page sizes at the per-call cap.'),
  allowOmittedTimestamp: z
    .stringbool()
    .default(true)
    .describe('Read an omitted ia_get_snapshot timestamp as blank.'),
  userAgent: z
    .string()
    .optional()
    .describe('Custom User-Agent string for Internet Archive API requests.'),
  requestTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .default(30_000)
    .describe(
      'The per-request timeout in milliseconds covers headers and body. CDX history, full-text and broadcast searches, and PDF bodies after the replay headers use the remaining call budget of max(55 s, IA_REQUEST_TIMEOUT_MS).',
    ),
  maxSnapshotChars: z.coerce
    .number()
    .int()
    .min(1)
    .default(50_000)
    .describe(
      'Default and maximum characters per ia_get_text and ia_get_snapshot page (a larger max_chars is served at it).',
    ),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

let _config: ServerConfig | undefined;

export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    clampLimits: 'IA_CLAMP_LIMITS',
    allowOmittedTimestamp: 'IA_ALLOW_OMITTED_TIMESTAMP',
    userAgent: 'IA_USER_AGENT',
    requestTimeoutMs: 'IA_REQUEST_TIMEOUT_MS',
    maxSnapshotChars: 'IA_MAX_SNAPSHOT_CHARS',
  });
  return _config;
}

/**
 * Tool registration inspects metadata before setup loads the environment. Read the
 * configured maximum lazily so tools/list and dispatch use the same startup setting.
 * The safe-integer check stays in force even without an advertised maximum.
 */
export function pageSizeInput(cap: number) {
  return z
    .number()
    .int()
    .min(1)
    .refine(
      (size) => size <= cap || getServerConfig().clampLimits,
      `Request at most ${cap} per call.`,
    )
    .meta({
      get maximum() {
        return _config?.clampLimits === false ? cap : undefined;
      },
    });
}

/** Returns the User-Agent header value, falling back to the default. */
export function getUserAgent(version: string): string {
  const cfg = getServerConfig();
  return (
    cfg.userAgent ??
    `internet-archive-mcp-server/${version} (github.com/cyanheads/internet-archive-mcp-server)`
  );
}
