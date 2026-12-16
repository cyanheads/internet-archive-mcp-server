/**
 * @fileoverview Tests for the ia://item/{identifier} resource.
 * @module tests/resources/ia-item.resource.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { iaItemResource } from '@/mcp-server/resources/definitions/ia-item.resource.js';
import type { CallDeadline } from '@/services/call-deadline.js';

vi.mock('@/services/archive-metadata/archive-metadata-service.js', () => ({
  getArchiveMetadataService: vi.fn(),
}));

import { getArchiveMetadataService } from '@/services/archive-metadata/archive-metadata-service.js';

const mockService = {
  getItem: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  (getArchiveMetadataService as ReturnType<typeof vi.fn>).mockReturnValue(mockService);
});

const itemParams = iaItemResource.params;
assert.isDefined(itemParams);

describe('iaItemResource', () => {
  it('keeps the declared total and update time without including the partial manifest', async () => {
    const { ArchiveMetadataService } = await vi.importActual<
      typeof import('@/services/archive-metadata/archive-metadata-service.js')
    >('@/services/archive-metadata/archive-metadata-service.js');
    vi.mocked(getArchiveMetadataService).mockReturnValue(
      new ArchiveMetadataService(
        { mcpServerVersion: '0.0.0-test' } as AppConfig,
        createInMemoryStorage(),
      ),
    );
    const http = createFetchMock([
      {
        match: 'https://archive.org/metadata/partial',
        respond: Response.json({
          metadata: {},
          files_count: 2,
          files: [{ name: 'one' }, null],
          item_last_updated: 1790791603,
        }),
      },
    ]);
    http.install();
    try {
      expect(
        await iaItemResource.handler(
          { identifier: 'partial' },
          createMockContext({ errors: iaItemResource.errors }),
        ),
      ).toEqual({
        identifier: 'partial',
        other_fields: [],
        file_count: 2,
        item_last_updated: '2026-09-30T18:06:43Z',
      });
    } finally {
      http.restore();
    }
  });

  it('returns metadata snapshot for a found item', async () => {
    mockService.getItem.mockResolvedValue({
      metadata: {
        identifier: 'pg1342',
        title: 'Pride and Prejudice',
        creator: 'Jane Austen',
        mediatype: 'texts',
        date: '1813',
        description: 'Classic novel.',
        subject: ['fiction', 'romance'],
        collection: ['gutenberg'],
        licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
        language: 'English',
      },
      files: [
        { name: 'pg1342.txt', downloadUrl: 'https://archive.org/download/pg1342/pg1342.txt' },
        { name: 'pg1342.pdf', downloadUrl: 'https://archive.org/download/pg1342/pg1342.pdf' },
      ],
    });

    const ctx = createMockContext({ errors: iaItemResource.errors });
    const params = itemParams.parse({ identifier: 'pg1342' });
    const result = (await iaItemResource.handler(params, ctx)) as Record<string, unknown>;

    expect(result.identifier).toBe('pg1342');
    expect(result.title).toBe('Pride and Prejudice');
    expect(result.creator).toBe('Jane Austen');
    expect(result.mediatype).toBe('texts');
    expect(result.file_count).toBe(2);
    // Resource should not include the file manifest itself, only file_count
    expect(result.files).toBeUndefined();
  });

  it('returns an array-valued language unchanged', async () => {
    mockService.getItem.mockResolvedValue({
      metadata: { identifier: 'multi-lang', language: ['German', 'English', 'French'] },
      files: [],
    });

    const ctx = createMockContext({ errors: iaItemResource.errors });
    const params = itemParams.parse({ identifier: 'multi-lang' });
    const result = (await iaItemResource.handler(params, ctx)) as Record<string, unknown>;

    expect(result).toEqual({
      identifier: 'multi-lang',
      language: ['German', 'English', 'French'],
      file_count: 0,
    });
  });

  it('returns a list-valued title and date unchanged', async () => {
    mockService.getItem.mockResolvedValue({
      metadata: {
        identifier: '00hamigoog',
        title: ['Afganistan ', 'Афганистанъ '],
        date: ['1', '2'],
      },
      files: [],
    });

    const ctx = createMockContext({ errors: iaItemResource.errors });
    const params = itemParams.parse({ identifier: '00hamigoog' });
    const result = (await iaItemResource.handler(params, ctx)) as Record<string, unknown>;

    expect(result).toEqual({
      identifier: '00hamigoog',
      title: ['Afganistan ', 'Афганистанъ '],
      date: ['1', '2'],
      file_count: 0,
    });
  });

  it('returns the catalog, access, and description fields the service maps, without the manifest', async () => {
    const metadata = {
      identifier: 'blackreconstruc00dubo',
      description: 'First line\nSecond line',
      publisher: 'New York, Harcourt, Brace and Company',
      isbn: ['9780313328770', '0313328773'],
      oclc_id: '85792390',
      lccn: '35008545',
      openlibrary_edition: 'OL6320138M',
      openlibrary_work: 'OL28614W',
      volume: '2',
      access_restricted: true,
      image_count: 770,
    };
    mockService.getItem.mockResolvedValue({
      metadata,
      files: [
        {
          name: 'blackreconstruc00dubo_djvu.txt',
          private: true,
          downloadUrl:
            'https://archive.org/download/blackreconstruc00dubo/blackreconstruc00dubo_djvu.txt',
        },
      ],
    });

    const ctx = createMockContext({ errors: iaItemResource.errors });
    const params = itemParams.parse({ identifier: 'blackreconstruc00dubo' });
    const result = (await iaItemResource.handler(params, ctx)) as Record<string, unknown>;

    expect(result).toEqual({ ...metadata, file_count: 1 });
  });

  it('returns a stored description read by the real ArchiveMetadataService, a text-level tag read as nothing (#75)', async () => {
    const { ArchiveMetadataService } = await vi.importActual<
      typeof import('@/services/archive-metadata/archive-metadata-service.js')
    >('@/services/archive-metadata/archive-metadata-service.js');
    (getArchiveMetadataService as ReturnType<typeof vi.fn>).mockReturnValue(
      new ArchiveMetadataService(
        { mcpServerVersion: '0.0.0-test' } as AppConfig,
        createInMemoryStorage(),
      ),
    );
    const http = createFetchMock([
      {
        method: 'GET',
        match: 'https://archive.org/metadata/recorded-live-1977',
        respond: Response.json({
          metadata: {
            identifier: 'recorded-live-1977',
            description: 'Recorded <i>live</i>, 1977.',
          },
          files: [],
        }),
      },
    ]);
    http.install();
    try {
      const ctx = createMockContext({ errors: iaItemResource.errors });
      const params = itemParams.parse({ identifier: 'recorded-live-1977' });
      const result = await iaItemResource.handler(params, ctx);

      // The whole object the resource's JSON contents serialize.
      expect(result).toStrictEqual({
        identifier: 'recorded-live-1977',
        description: 'Recorded live, 1977.',
        other_fields: [],
        file_count: 0,
      });
      expect(http.calls).toHaveLength(1);
    } finally {
      http.restore();
    }
  });

  it('returns list-valued rights, licenseurl, volume, mediatype, and Open Library IDs unchanged', async () => {
    const metadata = {
      identifier: 'kinematographyea1931kine',
      mediatype: ['texts', 'texts'],
      licenseurl: [
        'https://opensource.org/licenses/MIT',
        'http://creativecommons.org/licenses/by-nc-sa/3.0',
      ],
      rights: ['Accessible without restriction.', 'Archived under fair use.'],
      volume: ['1931', '18'],
      openlibrary_edition: ['OL1M', 'OL2M'],
      openlibrary_work: ['OL1W', 'OL2W'],
    };
    mockService.getItem.mockResolvedValue({ metadata, files: [] });

    const ctx = createMockContext({ errors: iaItemResource.errors });
    const params = itemParams.parse({ identifier: 'kinematographyea1931kine' });
    const result = (await iaItemResource.handler(params, ctx)) as Record<string, unknown>;

    expect(result).toEqual({ ...metadata, file_count: 0 });
  });

  it('returns publicdate and addeddate as the service maps them, and lists them in its description', async () => {
    const metadata = {
      identifier: 'achristmascarol19505gut',
      title: 'A Christmas Carol',
      publicdate: '2014-10-24 16:15:43',
      addeddate: '2006-12-06',
    };
    mockService.getItem.mockResolvedValue({ metadata, files: [] });

    const ctx = createMockContext({ errors: iaItemResource.errors });
    const params = itemParams.parse({ identifier: 'achristmascarol19505gut' });
    const result = (await iaItemResource.handler(params, ctx)) as Record<string, unknown>;

    expect(result).toEqual({ ...metadata, file_count: 0 });
    expect(iaItemResource.description).toContain(
      ', date, publicdate and addeddate (when the item was made public and when it was added to the Archive), license,',
    );
  });

  it('returns runtime as the service maps it, without the files’ track details, and lists it in its description', async () => {
    const metadata = {
      identifier: 'pride_and_prejudice_librivox',
      title: 'Pride and Prejudice',
      mediatype: 'audio',
      runtime: '13:06:44',
    };
    mockService.getItem.mockResolvedValue({
      metadata,
      files: [
        {
          name: 'prideandprejudice_01-03_austen.mp3',
          title: 'Chapters 1-3',
          track: '1/37',
          length: '1133.07',
          downloadUrl:
            'https://archive.org/download/pride_and_prejudice_librivox/prideandprejudice_01-03_austen.mp3',
        },
      ],
    });

    const ctx = createMockContext({ errors: iaItemResource.errors });
    const params = itemParams.parse({ identifier: 'pride_and_prejudice_librivox' });
    const result = (await iaItemResource.handler(params, ctx)) as Record<string, unknown>;

    expect(result).toEqual({ ...metadata, file_count: 1 });
    expect(iaItemResource.description).toContain(
      ', volume, the running time (runtime) of an audio or video item, the page-image count',
    );
  });

  it('returns prideprejudice00aust’s contributor and ARK read by the real ArchiveMetadataService, and names the nine provenance fields in its description', async () => {
    const { ArchiveMetadataService } = await vi.importActual<
      typeof import('@/services/archive-metadata/archive-metadata-service.js')
    >('@/services/archive-metadata/archive-metadata-service.js');
    (getArchiveMetadataService as ReturnType<typeof vi.fn>).mockReturnValue(
      new ArchiveMetadataService(
        { mcpServerVersion: '0.0.0-test' } as AppConfig,
        createInMemoryStorage(),
      ),
    );
    // Part of the record as the Metadata API returns it (2026-12-09).
    const http = createFetchMock([
      {
        method: 'GET',
        match: 'https://archive.org/metadata/prideprejudice00aust',
        respond: Response.json({
          metadata: {
            identifier: 'prideprejudice00aust',
            title: 'Pride and prejudice',
            mediatype: 'texts',
            contributor: 'New York Public Library',
            publisher: 'London : George Allen',
            'identifier-ark': 'ark:/13960/t7mp4z90b',
          },
          files: [{ name: 'prideprejudice00aust_djvu.txt', format: 'DjVuTXT' }],
        }),
      },
    ]);
    http.install();
    try {
      const ctx = createMockContext({ errors: iaItemResource.errors });
      const result = await iaItemResource.handler({ identifier: 'prideprejudice00aust' }, ctx);

      expect(result).toStrictEqual({
        identifier: 'prideprejudice00aust',
        title: 'Pride and prejudice',
        mediatype: 'texts',
        publisher: 'London : George Allen',
        contributor: 'New York Public Library',
        identifier_ark: 'ark:/13960/t7mp4z90b',
        other_fields: [],
        file_count: 1,
      });
      expect(http.calls).toHaveLength(1);
    } finally {
      http.restore();
    }
    expect(iaItemResource.description).toContain(
      ', publisher, contributor (such as the library holding a scanned book), ISBN, OCLC and LCCN numbers, ARK identifier (identifier_ark), Open Library edition and work IDs,',
    );
    expect(iaItemResource.description).toContain(
      ', the page-image count of a text item, coverage (a place or period), source and notes (free text, as stored), the venue, lineage, taper, and transferer of a recording, whether the item is access-restricted,',
    );
  });

  it('returns a recording’s venue, coverage, source, lineage, taper, transferer, and notes as the service maps them', async () => {
    const metadata = {
      identifier: 'gd77-05-08.sbd.hicks.4982.sbeok.shnf',
      venue: 'Barton Hall, Cornell University',
      coverage: 'Ithaca, NY',
      source: 'Matrix (see notes)',
      lineage: ['MP4 > MP4box > MP4', 'WAV > Audacity > FLAC'],
      taper: 'Steve Maizner',
      transferer: 'Rob Eaton',
      notes:
        'freshly remastered Betty Board with AUD splices, by Rob Eaton;\n\nBetty Board Portion',
    };
    mockService.getItem.mockResolvedValue({ metadata, files: [] });

    const ctx = createMockContext({ errors: iaItemResource.errors });
    const result = await iaItemResource.handler({ identifier: metadata.identifier }, ctx);

    expect(result).toEqual({ ...metadata, file_count: 0 });
  });

  it('describes what it holds, not who reads it', () => {
    expect(iaItemResource.description).toMatch(
      /, and file count, without the file manifest, which ia_get_item lists\.$/,
    );
    expect(iaItemResource.description).toContain('license, rights, possible_copyright_status,');
    expect(iaItemResource.description).toContain('other_fields');
    expect(iaItemResource.description).not.toMatch(/agents|injectable/);
  });

  it('returns possible_copyright_status and sorted other_fields through the real service (#118)', async () => {
    const { ArchiveMetadataService } = await vi.importActual<
      typeof import('@/services/archive-metadata/archive-metadata-service.js')
    >('@/services/archive-metadata/archive-metadata-service.js');
    vi.mocked(getArchiveMetadataService).mockReturnValue(
      new ArchiveMetadataService(
        { mcpServerVersion: '0.0.0-test' } as AppConfig,
        createInMemoryStorage(),
      ),
    );
    const http = createFetchMock([
      {
        match: 'https://archive.org/metadata/with-extra',
        respond: Response.json({
          metadata: {
            identifier: 'with-extra',
            'possible-copyright-status': 'NOT_IN_COPYRIGHT',
            sponsor: 'Acme',
            color: 'B&W',
          },
          files: [],
        }),
      },
    ]);
    http.install();
    try {
      const result = await iaItemResource.handler(
        { identifier: 'with-extra' },
        createMockContext({ errors: iaItemResource.errors }),
      );
      expect(result).toStrictEqual({
        identifier: 'with-extra',
        possible_copyright_status: 'NOT_IN_COPYRIGHT',
        other_fields: ['color', 'sponsor'],
        file_count: 0,
      });
    } finally {
      http.restore();
    }
  });

  it('returns neither reviews nor num_reviews for an item with reviews (#119)', async () => {
    const { ArchiveMetadataService } = await vi.importActual<
      typeof import('@/services/archive-metadata/archive-metadata-service.js')
    >('@/services/archive-metadata/archive-metadata-service.js');
    vi.mocked(getArchiveMetadataService).mockReturnValue(
      new ArchiveMetadataService(
        { mcpServerVersion: '0.0.0-test' } as AppConfig,
        createInMemoryStorage(),
      ),
    );
    const http = createFetchMock([
      {
        match: 'https://archive.org/metadata/with-reviews',
        respond: Response.json({
          metadata: { identifier: 'with-reviews', title: 'Reviewed' },
          files: [],
          reviews: [{ reviewer: 'a', reviewtitle: 't', stars: '5', reviewbody: 'b' }, null],
        }),
      },
    ]);
    http.install();
    try {
      const result = await iaItemResource.handler(
        { identifier: 'with-reviews' },
        createMockContext({ errors: iaItemResource.errors }),
      );
      expect(result).toStrictEqual({
        identifier: 'with-reviews',
        title: 'Reviewed',
        other_fields: [],
        file_count: 0,
      });
    } finally {
      http.restore();
    }
  });

  it('returns only identifier and file_count=0 for sparse metadata ({})', async () => {
    mockService.getItem.mockResolvedValue({
      metadata: { identifier: 'sparse-item' },
      files: [],
    });

    const ctx = createMockContext({ errors: iaItemResource.errors });
    const params = itemParams.parse({ identifier: 'sparse-item' });
    const result = (await iaItemResource.handler(params, ctx)) as Record<string, unknown>;

    expect(result.identifier).toBe('sparse-item');
    expect(result.title).toBeUndefined();
    expect(result.file_count).toBe(0);
  });

  it('throws item_not_found when metadata API returns {} (empty-body = not found)', async () => {
    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    mockService.getItem.mockRejectedValue(
      notFound('Item "bad-id" not found in the Internet Archive.', {
        reason: 'item_not_found',
        identifier: 'bad-id',
      }),
    );

    const ctx = createMockContext({ errors: iaItemResource.errors });
    const params = itemParams.parse({ identifier: 'bad-id' });

    await expect(iaItemResource.handler(params, ctx)).rejects.toMatchObject({
      data: { reason: 'item_not_found' },
    });
  });

  it('throws item_not_found when the item is dark (restricted)', async () => {
    // Dark items: service detects is_dark: true and throws item_not_found
    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    mockService.getItem.mockRejectedValue(
      notFound('Item "dark-item" is dark (restricted) in the Internet Archive.', {
        reason: 'item_not_found',
        identifier: 'dark-item',
      }),
    );

    const ctx = createMockContext({ errors: iaItemResource.errors });
    const params = itemParams.parse({ identifier: 'dark-item' });

    await expect(iaItemResource.handler(params, ctx)).rejects.toMatchObject({
      data: { reason: 'item_not_found' },
    });
  });

  describe('the call deadline (#55)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("binds the deadline to the reader's signal, so a reader who left past 55 s gets the cancellation", async () => {
      const caller = new AbortController();
      const cancelled = requestCancelled(
        'fetch GET https://archive.org/metadata/pg1342 was aborted.',
      );
      /**
       * The read outlives its deadline and the reader leaves; the service checks the deadline
       * before its next request, which then fails as the cancellation it is.
       */
      mockService.getItem.mockImplementation(
        (_identifier: string, _ctx: unknown, deadline: CallDeadline) => {
          vi.advanceTimersByTime(56_000);
          caller.abort();
          deadline.assertTimeLeft();
          return Promise.reject(cancelled);
        },
      );
      const ctx = createMockContext({ errors: iaItemResource.errors, signal: caller.signal });

      await expect(
        iaItemResource.handler(itemParams.parse({ identifier: 'pg1342' }), ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
        message: cancelled.message,
      });
    });
  });

  describe('list', () => {
    const unexpected = (): never => {
      throw new Error('The static resource list should not call the client');
    };
    const list = () =>
      iaItemResource.list!({
        mcpReq: {
          id: 1,
          method: 'resources/list',
          signal: new AbortController().signal,
          requestState: () => undefined,
          send: unexpected,
          notify: unexpected,
          log: unexpected,
          elicitInput: unexpected,
          requestSampling: unexpected,
        },
      });

    it('returns at least one resource entry with uri and name', async () => {
      const listing = await list();
      expect(listing.resources).toBeInstanceOf(Array);
      expect(listing.resources.length).toBeGreaterThan(0);
      for (const r of listing.resources) {
        expect(r).toHaveProperty('uri');
        expect(r).toHaveProperty('name');
      }
    });

    it('lists resources with the ia:// URI scheme', async () => {
      const listing = await list();
      expect(listing.resources.every((r) => r.uri.startsWith('ia://'))).toBe(true);
    });

    it('advertises a public, non-dark example item', async () => {
      const listing = await list();
      expect(listing.resources).toEqual([
        expect.objectContaining({
          uri: 'ia://item/prideprejudice00aust',
          name: expect.stringContaining('Pride and Prejudice'),
        }),
      ]);
    });
  });

  describe('case-insensitive identifier lookup (#117)', () => {
    it('returns the stored identifier with no notice on a single different-case match', async () => {
      const { ArchiveMetadataService } = await vi.importActual<
        typeof import('@/services/archive-metadata/archive-metadata-service.js')
      >('@/services/archive-metadata/archive-metadata-service.js');
      const lookup = vi.fn().mockResolvedValue({
        exactPresent: false,
        matches: ['GratefulDead'],
        truncated: false,
      });
      vi.mocked(getArchiveMetadataService).mockReturnValue(
        new ArchiveMetadataService(
          { mcpServerVersion: '0.0.0-test' } as AppConfig,
          createInMemoryStorage(),
          lookup,
        ),
      );
      const http = createFetchMock([
        { match: 'https://archive.org/metadata/gratefuldead', respond: Response.json({}) },
        {
          match: 'https://archive.org/metadata/GratefulDead',
          respond: Response.json({
            metadata: { identifier: 'GratefulDead', title: 'Grateful Dead' },
            files: [],
          }),
        },
      ]);
      http.install();
      try {
        const result = await iaItemResource.handler(
          { identifier: 'gratefuldead' },
          createMockContext({ errors: iaItemResource.errors }),
        );
        expect(result).toStrictEqual({
          identifier: 'GratefulDead',
          title: 'Grateful Dead',
          other_fields: [],
          file_count: 0,
        });
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(http.calls).toHaveLength(2);
      } finally {
        http.restore();
      }
    });

    it('keeps item_not_found and lists candidates in recovery.hint on multiple matches', async () => {
      const { ArchiveMetadataService } = await vi.importActual<
        typeof import('@/services/archive-metadata/archive-metadata-service.js')
      >('@/services/archive-metadata/archive-metadata-service.js');
      const lookup = vi.fn().mockResolvedValue({
        exactPresent: false,
        matches: ['FooBar', 'FOOBAR'],
        truncated: false,
      });
      vi.mocked(getArchiveMetadataService).mockReturnValue(
        new ArchiveMetadataService(
          { mcpServerVersion: '0.0.0-test' } as AppConfig,
          createInMemoryStorage(),
          lookup,
        ),
      );
      const http = createFetchMock([
        { match: 'https://archive.org/metadata/foobar', respond: Response.json({}) },
      ]);
      http.install();
      try {
        await expect(
          iaItemResource.handler(
            { identifier: 'foobar' },
            createMockContext({ errors: iaItemResource.errors }),
          ),
        ).rejects.toMatchObject({
          message: 'Item "foobar" not found in the Internet Archive.',
          data: {
            reason: 'item_not_found',
            identifier: 'foobar',
            recovery: {
              hint: 'Identifiers are case-sensitive; try one of the matching identifiers: "FooBar", "FOOBAR".',
            },
          },
        });
      } finally {
        http.restore();
      }
    });

    it('documents case-sensitive lookup on params.identifier without mentioning archive.org/', () => {
      const desc = itemParams.shape.identifier.description ?? '';
      expect(desc).toContain('case-sensitive');
      expect(desc).not.toContain('archive.org/');
    });
  });
});
