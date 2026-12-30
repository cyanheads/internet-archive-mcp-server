/**
 * @fileoverview Smoke coverage for every definition shipped by this server.
 * @module tests/smoke/definitions.smoke.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { getArchiveMetadataService } from '@/services/archive-metadata/archive-metadata-service.js';
import { getArchiveSearchService } from '@/services/archive-search/archive-search-service.js';
import { getWaybackService } from '@/services/wayback/wayback-service.js';

vi.mock('@/services/wayback/wayback-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/wayback/wayback-service.js')>()),
  getWaybackService: vi.fn(),
}));
vi.mock('@/services/archive-search/archive-search-service.js', () => ({
  getArchiveSearchService: vi.fn(),
}));
vi.mock('@/services/archive-metadata/archive-metadata-service.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/services/archive-metadata/archive-metadata-service.js')
  >()),
  getArchiveMetadataService: vi.fn(),
}));

import { iaItemResource } from '@/mcp-server/resources/definitions/ia-item.resource.js';
import { iaFindSnapshots } from '@/mcp-server/tools/definitions/ia-find-snapshots.tool.js';
import { iaGetItem } from '@/mcp-server/tools/definitions/ia-get-item.tool.js';
import { iaGetSnapshot } from '@/mcp-server/tools/definitions/ia-get-snapshot.tool.js';
import { iaGetText } from '@/mcp-server/tools/definitions/ia-get-text.tool.js';
import { iaSearchBroadcasts } from '@/mcp-server/tools/definitions/ia-search-broadcasts.tool.js';
import { iaSearchFullText } from '@/mcp-server/tools/definitions/ia-search-full-text.tool.js';
import { iaSearchInside } from '@/mcp-server/tools/definitions/ia-search-inside.tool.js';
import { iaSearchItems } from '@/mcp-server/tools/definitions/ia-search-items.tool.js';
import * as toolDefinitions from '@/mcp-server/tools/definitions/index.js';

const mockWayback = {
  findClosest: vi.fn(),
  buildReplayUrl: vi.fn(),
  fetchContent: vi.fn(),
};
const mockSearch = {
  search: vi.fn(),
  searchBroadcasts: vi.fn(),
  searchFullText: vi.fn(),
};
const mockMetadata = {
  getItem: vi.fn(),
  getTextContent: vi.fn(),
  searchInside: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  (getWaybackService as ReturnType<typeof vi.fn>).mockReturnValue(mockWayback);
  (getArchiveSearchService as ReturnType<typeof vi.fn>).mockReturnValue(mockSearch);
  (getArchiveMetadataService as ReturnType<typeof vi.fn>).mockReturnValue(mockMetadata);
});

describe('tool annotations', () => {
  const tools = Object.values(toolDefinitions);

  it('covers all eight ia_* tools', () => {
    expect(tools.map((t) => t.name).sort()).toEqual([
      'ia_find_snapshots',
      'ia_get_item',
      'ia_get_snapshot',
      'ia_get_text',
      'ia_search_broadcasts',
      'ia_search_full_text',
      'ia_search_inside',
      'ia_search_items',
    ]);
  });

  it.each(tools.map((t) => [t.name, t] as const))(
    '%s advertises read-only access',
    (_name, definition) => {
      expect(definition.annotations?.readOnlyHint).toBe(true);
    },
  );

  it.each(tools.map((t) => [t.name, t] as const))(
    '%s advertises openWorldHint: true (it calls Internet Archive APIs)',
    (_name, definition) => {
      expect(definition.annotations?.openWorldHint).toBe(true);
    },
  );
});

describe('required string inputs', () => {
  it.each([
    ['ia_search_items', 'query', iaSearchItems.input],
    ['ia_search_broadcasts', 'query', iaSearchBroadcasts.input],
    ['ia_search_full_text', 'query', iaSearchFullText.input],
    ['ia_get_item', 'identifier', iaGetItem.input],
    ['ia_get_text', 'identifier', iaGetText.input],
    ['ia_search_inside', 'identifier', iaSearchInside.input],
    ['ia_search_inside', 'query', iaSearchInside.input],
    ['ia_get_snapshot', 'url', iaGetSnapshot.input],
    ['ia_find_snapshots', 'url', iaFindSnapshots.input],
  ] as const)('%s advertises minLength: 1 on %s', (_name, field, input) => {
    const schema = z.toJSONSchema(input, { io: 'input' }) as {
      properties: Record<string, { minLength?: number }>;
      required: string[];
    };
    expect(schema.properties[field]?.minLength).toBe(1);
    expect(schema.required).toContain(field);
  });
});

const itemParams = iaItemResource.params;
assert.isDefined(itemParams);

describe('example identifiers', () => {
  const dead = ['pg1342', 'UndergraduateMathematics'];

  it.each([
    ['ia_get_item', iaGetItem.input.shape.identifier.description],
    ['ia_get_text', iaGetText.input.shape.identifier.description],
    ['ia_search_inside', iaSearchInside.input.shape.identifier.description],
    ['ia://item/{identifier}', itemParams.shape.identifier.description],
  ])('%s identifier description names a resolvable example', (_name, description) => {
    expect(description).toContain('prideprejudice00aust');
    for (const id of dead) expect(description).not.toContain(id);
  });

  it.each([
    ['ia_get_item', iaGetItem.input.shape.identifier.description],
    ['ia_get_text', iaGetText.input.shape.identifier.description],
    ['ia_search_inside', iaSearchInside.input.shape.identifier.description],
  ])('%s identifier description offers the archive.org item URL form', (_name, description) => {
    expect(description).toContain('https://archive.org/details/prideprejudice00aust');
  });

  it('keeps the archive.org item URL form out of the ia://item identifier description', () => {
    expect(itemParams.shape.identifier.description).not.toContain('archive.org/');
  });
});

describe('definition smoke test', () => {
  it('executes ia_find_snapshots in closest mode', async () => {
    mockWayback.findClosest.mockResolvedValue({
      timestamp: '20200101000000',
      snapshotUrl: 'https://web.archive.org/web/20200101000000/https://example.com',
      status: '200',
    });

    const ctx = createMockContext({ errors: iaFindSnapshots.errors });
    const result = await iaFindSnapshots.handler(
      iaFindSnapshots.input.parse({
        url: 'https://example.com',
        mode: 'closest',
        timestamp: '20200101',
      }),
      ctx,
    );

    expect(result.snapshots).toHaveLength(1);
    expect(result.snapshots[0]?.timestamp).toBe('20200101000000');
  });

  it('executes ia_get_snapshot via the exact-timestamp direct path', async () => {
    const replayUrl = 'https://web.archive.org/web/20200101120000/https://example.com';
    mockWayback.buildReplayUrl.mockReturnValue(replayUrl);
    mockWayback.fetchContent.mockResolvedValue({
      text: 'archived page text',
      replayUrl,
      status: '200',
    });

    const ctx = createMockContext({ errors: iaGetSnapshot.errors });
    const result = await iaGetSnapshot.handler(
      iaGetSnapshot.input.parse({ url: 'https://example.com', timestamp: '20200101120000' }),
      ctx,
    );

    expect(result.text).toBe('archived page text');
    expect(result.replay_url).toBe(replayUrl);
    expect(result.resolved_timestamp).toBe('20200101120000');
  });

  it('executes ia_search_items', async () => {
    mockSearch.search.mockResolvedValue({
      effectiveQuery: 'pride and prejudice',
      effectiveSort: ['downloads desc', 'identifier asc'],
      items: [{ identifier: 'pg1342', title: 'Pride and Prejudice', mediatype: 'texts' }],
      totalFound: 1,
      page: 1,
      rows: 50,
    });

    const ctx = createMockContext({ errors: iaSearchItems.errors });
    const result = await iaSearchItems.handler(
      iaSearchItems.input.parse({ query: 'pride and prejudice' }),
      ctx,
    );

    expect(result.total_found).toBe(1);
    expect(result.items[0]?.identifier).toBe('pg1342');
  });

  it('executes ia_search_broadcasts', async () => {
    mockSearch.searchBroadcasts.mockResolvedValue({
      hits: [{ identifier: 'KQED', start_seconds: 0, snippets: ['news'] }],
      total_found: 11,
    });
    const result = await iaSearchBroadcasts.handler(
      iaSearchBroadcasts.input.parse({ query: 'news' }),
      createMockContext({ errors: iaSearchBroadcasts.errors }),
    );
    expect(result.next_page).toBe(2);
    expect(result.hits[0]?.start_seconds).toBe(0);
  });

  it('executes ia_search_full_text', async () => {
    mockSearch.searchFullText.mockResolvedValue({
      hits: [
        {
          identifier: 'seattlecitydirec00seat',
          title: 'Seattle city directory ..',
          file: 'seattlecitydirec00seat_djvu.txt',
          snippets: ['422 Smith Tower'],
        },
      ],
      totalMatches: 9,
    });

    const ctx = createMockContext({ errors: iaSearchFullText.errors });
    const result = await iaSearchFullText.handler(
      iaSearchFullText.input.parse({ query: '"smith tower"' }),
      ctx,
    );

    expect(result.total_matches).toBe(9);
    expect(result.next_offset).toBe(1);
    expect(result.hits[0]?.identifier).toBe('seattlecitydirec00seat');
  });

  it('executes ia_get_item', async () => {
    mockMetadata.getItem.mockResolvedValue({
      metadata: {
        identifier: 'pg1342',
        title: 'Pride and Prejudice',
        mediatype: 'texts',
        other_fields: [],
      },
      files: [
        {
          name: 'pg1342_djvu.xml',
          format: 'DjVuTXT',
          downloadUrl: 'https://archive.org/download/pg1342/pg1342_djvu.xml',
        },
        {
          name: 'pg1342.txt',
          format: 'Plain Text',
          downloadUrl: 'https://archive.org/download/pg1342/pg1342.txt',
        },
      ],
    });

    const ctx = createMockContext({ errors: iaGetItem.errors });
    const result = await iaGetItem.handler(iaGetItem.input.parse({ identifier: 'pg1342' }), ctx);

    expect(result.identifier).toBe('pg1342');
    expect(result.file_count).toBe(2);
  });

  it('executes ia_search_inside', async () => {
    const identifier = 'seattlecitydirec00seat';
    mockMetadata.searchInside.mockResolvedValue({
      identifier,
      query: 'zxvqzzrt98765432',
      source_file: `${identifier}_djvu.txt`,
      matches: [],
      total_matches: 0,
    });
    const result = await iaSearchInside.handler(
      iaSearchInside.input.parse({ identifier, query: 'zxvqzzrt98765432' }),
      createMockContext({ errors: iaSearchInside.errors }),
    );
    expect(result.total_matches).toBe(0);
    expect(result.matches).toEqual([]);
  });

  it('executes ia_get_text', async () => {
    mockMetadata.getTextContent.mockResolvedValue({
      identifier: 'pg1342',
      text: 'It is a truth universally acknowledged',
      hasMore: true,
      sourceFileBytes: 704_139,
      charOffset: 0,
      maxChars: 50_000,
      sourceFile: 'pg1342.txt',
    });

    const ctx = createMockContext({ errors: iaGetText.errors });
    const result = await iaGetText.handler(iaGetText.input.parse({ identifier: 'pg1342' }), ctx);

    expect(result.has_more).toBe(true);
    expect(result.source_file).toBe('pg1342.txt');
  });

  it('executes the ia://item/{identifier} resource', async () => {
    mockMetadata.getItem.mockResolvedValue({
      metadata: {
        identifier: 'pg1342',
        title: 'Pride and Prejudice',
        mediatype: 'texts',
        other_fields: [],
      },
      files: [
        {
          name: 'pg1342.txt',
          format: 'Plain Text',
          downloadUrl: 'https://archive.org/download/pg1342/pg1342.txt',
        },
      ],
    });

    const ctx = createMockContext({ errors: iaItemResource.errors });
    const result = await iaItemResource.handler(itemParams.parse({ identifier: 'pg1342' }), ctx);

    expect(result).toHaveProperty('identifier', 'pg1342');
    expect(result).toHaveProperty('file_count', 1);
  });
});
