/**
 * @fileoverview Tests for the server-specific environment config.
 * @module tests/config/server-config.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** A fresh copy of the module, so its parsed-config cache starts empty. */
const loadConfig = async () => {
  vi.resetModules();
  const { getServerConfig } = await import('@/config/server-config.js');
  return getServerConfig();
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each([
  ['IA_CLAMP_LIMITS', 'clampLimits'],
  ['IA_ALLOW_OMITTED_TIMESTAMP', 'allowOmittedTimestamp'],
] as const)('%s', (variable, field) => {
  it.each([
    ['', true],
    ['true', true],
    ['false', false],
  ] as const)('reads "%s" as %s', async (raw, value) => {
    vi.stubEnv(variable, raw);
    expect((await loadConfig())[field]).toBe(value);
  });

  it('rejects an unknown setting at startup', async () => {
    vi.stubEnv(variable, 'sometimes');
    await expect(loadConfig()).rejects.toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: expect.stringContaining(variable),
    });
  });
});

describe.each([true, false])('page size clamping %s', (clamp) => {
  it('advertises the same bound it enforces after startup', async () => {
    vi.stubEnv('IA_CLAMP_LIMITS', String(clamp));
    vi.resetModules();
    const { getServerConfig, pageSizeInput } = await import('@/config/server-config.js');
    const field = pageSizeInput(2000).default(20).describe('Matches per page');
    getServerConfig();
    const schema = z.toJSONSchema(field, { io: 'input' });
    expect(schema).toMatchObject({ type: 'integer', minimum: 1, default: 20 });
    if (clamp) expect(schema).not.toHaveProperty('maximum');
    else expect(schema.maximum).toBe(2000);
    expect(field.parse(undefined)).toBe(20);
    expect(field.parse(2000)).toBe(2000);
    expect(field.safeParse(2001).success).toBe(clamp);
    for (const invalid of [0, 1.5, 2 ** 53]) expect(field.safeParse(invalid).success).toBe(false);
  });
});

describe('IA_MAX_SNAPSHOT_CHARS', () => {
  it('defaults to 50,000 when unset', async () => {
    vi.stubEnv('IA_MAX_SNAPSHOT_CHARS', '');

    expect((await loadConfig()).maxSnapshotChars).toBe(50_000);
  });

  it.each([
    ['1', 1],
    ['120000', 120_000],
  ])('accepts %s', async (raw, parsed) => {
    vi.stubEnv('IA_MAX_SNAPSHOT_CHARS', raw);

    expect((await loadConfig()).maxSnapshotChars).toBe(parsed);
  });

  it.each([
    ['0', 'too_small'],
    ['-5', 'too_small'],
    ['2.5', 'invalid_type'],
  ])('fails startup on %s, naming the variable', async (raw, code) => {
    vi.stubEnv('IA_MAX_SNAPSHOT_CHARS', raw);

    const err = await loadConfig().catch((e: unknown) => e);

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: expect.stringContaining('IA_MAX_SNAPSHOT_CHARS (maxSnapshotChars)'),
      data: { issues: [expect.objectContaining({ envVar: 'IA_MAX_SNAPSHOT_CHARS', code })] },
    });
  });
});

describe('IA_REQUEST_TIMEOUT_MS', () => {
  it('defaults to 30,000 when unset', async () => {
    vi.stubEnv('IA_REQUEST_TIMEOUT_MS', '');

    expect((await loadConfig()).requestTimeoutMs).toBe(30_000);
  });

  it.each([
    ['1', 1],
    ['3000', 3_000],
    ['120000', 120_000],
  ])('accepts %s', async (raw, parsed) => {
    vi.stubEnv('IA_REQUEST_TIMEOUT_MS', raw);

    expect((await loadConfig()).requestTimeoutMs).toBe(parsed);
  });

  it.each([
    ['0', 'too_small'],
    ['-1000', 'too_small'],
    ['1500.5', 'invalid_type'],
  ])('fails startup on %s, naming the variable', async (raw, code) => {
    vi.stubEnv('IA_REQUEST_TIMEOUT_MS', raw);

    const err = await loadConfig().catch((e: unknown) => e);

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: expect.stringContaining('IA_REQUEST_TIMEOUT_MS (requestTimeoutMs)'),
      data: { issues: [expect.objectContaining({ envVar: 'IA_REQUEST_TIMEOUT_MS', code })] },
    });
  });
});
