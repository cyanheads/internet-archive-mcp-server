/**
 * @fileoverview Upstream-failure coverage for ia_get_item, ia_get_text, and the
 * ia://item resource — the real ArchiveMetadataService, fetchWithTimeout, and retry loop,
 * with only the Metadata API and download HTTP boundary stubbed. Every failure class
 * (header timeout, stalled body, refused or dropped connection, 5xx, 429, 4xx, HTML or
 * unparseable body) is checked for its declared reason, its recovery hint, its attempt
 * count, and the absence of the upstream body, on both the structuredContent and content[]
 * surfaces.
 * @module tests/integration/archive-metadata-failures.int.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  type FetchMockResponder,
} from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  afterAll,
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { iaItemResource } from '@/mcp-server/resources/definitions/ia-item.resource.js';
import { iaGetItem } from '@/mcp-server/tools/definitions/ia-get-item.tool.js';
import { iaGetText } from '@/mcp-server/tools/definitions/ia-get-text.tool.js';
import { initArchiveMetadataService } from '@/services/archive-metadata/archive-metadata-service.js';
import { answerAfter, inSequence } from '../helpers/fetch-responders.js';
import { runToolContract } from '../helpers/run-tool-contract.js';

const itemParams = iaItemResource.params;
assert.isDefined(itemParams);

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

/** The call deadline at the default IA_REQUEST_TIMEOUT_MS (30 s). */
const CALL_DEADLINE_MS = 55_000;

/** 100 ms inside the default 30 s request timeout. */
const JUST_INSIDE_MS = 29_900;

const ID = 'a-volume';
const FILE = 'a-volume_djvu.txt';

/** Unmatched requests throw — no test in this file reaches the network. */
const http = createFetchMock();

const isMetadata = (r: Request) => r.url.startsWith('https://archive.org/metadata/');
const isDownload = (r: Request) => r.url.startsWith('https://archive.org/download/');
const calls = (match: (r: Request) => boolean) => http.calls.filter((c) => match(c.request));

const routeMetadata = (respond: FetchMockResponder) => http.route({ match: isMetadata, respond });
const routeDownload = (respond: FetchMockResponder) => http.route({ match: isDownload, respond });

/** The Metadata API URL each caller reads: ia_get_text the file list alone, the others the whole record. */
const RECORD_URL = `https://archive.org/metadata/${ID}`;
const FILE_LIST_URL = `${RECORD_URL}/files`;

/** A text item's metadata: its file list at FILE_LIST_URL, its whole record at RECORD_URL. */
const MANIFEST: FetchMockResponder = (request) => {
  const files = [{ name: FILE, format: 'DjVuTXT', size: '119000000' }];
  return request.url === FILE_LIST_URL
    ? Response.json({ result: files })
    : Response.json({ metadata: { identifier: ID, title: 'A Volume', mediatype: 'texts' }, files });
};

/** The archive.org error page an upstream non-2xx carries, which must never reach the caller. */
const ERROR_PAGE = '<!DOCTYPE html><html><body>upstream-error-page-marker</body></html>';
const status =
  (code: number, headers: Record<string, string> = {}) =>
  () =>
    new Response(ERROR_PAGE, {
      status: code,
      headers: { 'content-type': 'text/html', ...headers },
    });

/** A responder that never answers until the request's signal aborts. */
const hang: FetchMockResponder = (request) =>
  new Promise((_, reject) => {
    request.signal.addEventListener('abort', () => reject(request.signal.reason));
  });

/** The message of a call that ran out of its 55 s deadline waiting on `upstream`. */
const deadlineMessage = (upstream: string) =>
  `${upstream} did not finish within the 55 s call deadline.`;
const METADATA_API = 'The Internet Archive Metadata API';
const DOWNLOAD = `The download of "${FILE}"`;

/** Headers arrive with `head` as the first body bytes; the rest never comes until the request's signal aborts. */
const stall = (head: string) => (request: Request) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(head));
        request.signal.addEventListener('abort', () => controller.error(request.signal.reason));
      },
    }),
  );

/** A refused connection, as the runtime's `fetch` rejects with it. */
const refused: FetchMockResponder = () =>
  Promise.reject(
    new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
        code: 'ECONNREFUSED',
      }),
    }),
  );

/** Headers and `head` arrive, then the connection drops, as undici rejects the body read. */
const dropped =
  (head: string): FetchMockResponder =>
  () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(head));
          queueMicrotask(() => controller.error(new TypeError('terminated')));
        },
      }),
    );

const contentText = (result: ToolResult): string =>
  result.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');

const errorOf = (result: ToolResult) =>
  (
    result.structuredContent as {
      error: { code: number; message: string; data: Record<string, unknown> };
    }
  ).error;

const hint = (
  errors: readonly { reason: string; recovery: string }[] | undefined,
  reason: string,
) => {
  const entry = errors?.find((e) => e.reason === reason);
  if (!entry) throw new Error(`contract declares no ${reason}`);
  return entry.recovery;
};

/** Runs a tool under fake timers to completion, reporting the fake time it took. */
const runTimed = async (run: () => Promise<ToolResult>) => {
  vi.useFakeTimers();
  const start = Date.now();
  const pending = run();
  await vi.runAllTimersAsync();
  const result = await pending;
  return { result, elapsedMs: Date.now() - start };
};

const getItem = () => runToolContract(iaGetItem, { identifier: ID });
const getText = (charOffset = 0) =>
  runToolContract(iaGetText, { identifier: ID, char_offset: charOffset });

/** Keep production tenant state across contract-runner requests (the runner creates a context per call). */
const session = (state = createMockContext().state) => {
  const definition = {
    ...iaGetText,
    handler: (
      input: Parameters<typeof iaGetText.handler>[0],
      ctx: Parameters<typeof iaGetText.handler>[1],
    ) => {
      Object.assign(ctx, { state });
      return iaGetText.handler(input, ctx);
    },
  };
  return (input: Record<string, unknown>) =>
    runToolContract(definition, { identifier: ID, ...input });
};

/** The upstream body never reaches either surface. */
const expectNoBody = (result: ToolResult) => {
  const data = errorOf(result).data;
  expect(data).not.toHaveProperty('body');
  expect(data).not.toHaveProperty('responseBody');
  expect(JSON.stringify(result.structuredContent)).not.toContain('upstream-error-page-marker');
  expect(contentText(result)).not.toContain('upstream-error-page-marker');
};

/**
 * `archive_unavailable` with `recovery` on both surfaces, no upstream body, not marked
 * unretryable, and no internal operation label.
 */
const expectUnavailable = (result: ToolResult, recovery: string) => {
  expect(result.structuredContent).toMatchObject({
    error: {
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'archive_unavailable', recovery: { hint: recovery } },
    },
  });
  expect(contentText(result)).toContain(`Recovery: ${recovery}`);
  expect(errorOf(result).data).not.toHaveProperty('retryable');
  expect(errorOf(result).data).not.toHaveProperty('operation');
  expect(contentText(result)).not.toContain('not retryable');
  expectNoBody(result);
};

beforeAll(() => {
  initArchiveMetadataService(
    { mcpServerVersion: '0.0.0-test' } as AppConfig,
    createInMemoryStorage(),
  );
  http.install();
});

afterAll(() => {
  http.restore();
});

beforeEach(() => {
  http.reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ia_get_text manifest spelling', () => {
  it('allows only the exact spelling when an entry lacks a name', async () => {
    routeMetadata(() =>
      Response.json({ result: [{ name: 'Cafe\u0301.txt', format: 'Text' }, {}] }),
    );
    routeDownload(() => new Response('hello'));
    const alias = await runToolContract(iaGetText, { identifier: ID, file: 'Café.txt' });
    expect(alias.structuredContent).toHaveProperty('error.data.reason', 'archive_unavailable');
    const exact = await runToolContract(iaGetText, { identifier: ID, file: 'Cafe\u0301.txt' });
    expect(exact.structuredContent).toMatchObject({ source_file: 'Cafe\u0301.txt', text: 'hello' });
    expect(calls(isDownload)).toHaveLength(1);
  });

  it('reads a caption named by a URL using the stored spelling on both surfaces', async () => {
    routeMetadata(Response.json({ result: [{ name: 'Cafe\u0301.srt', format: 'SubRip' }] }));
    routeDownload(() => new Response('hello'));
    const result = await runToolContract(iaGetText, {
      identifier: 'https://archive.org/download/a-volume/Caf%C3%A9.srt',
    });
    expect(result.structuredContent).toMatchObject({
      source_file: 'Cafe\u0301.srt',
      text: 'hello',
    });
    expect(contentText(result)).toContain('Cafe\u0301.srt');
    expect(calls(isDownload)[0]?.request.url).toBe(
      'https://archive.org/download/a-volume/Cafe%CC%81.srt',
    );
  });

  it.each(['Café.txt', 'café.txt', 'Cafe.txt', 'Ｃafé.txt'])(
    'keeps unreadable exact names and non-equivalent inputs invalid (%s)',
    async (file) => {
      routeMetadata(
        Response.json({
          result: [
            { name: 'Cafe\u0301.txt', format: 'Text' },
            { name: 'Café.txt', format: 'Metadata' },
          ],
        }),
      );
      const result = await runToolContract(iaGetText, { identifier: ID, file });
      expect(result.structuredContent).toHaveProperty('error.data.reason', 'invalid_file');
      expect(contentText(result)).toContain('invalid_file');
      expect(calls(isDownload)).toHaveLength(0);
    },
  );

  it('lists all ambiguous spellings without inferring eligibility', async () => {
    const names = ['Åö.txt', 'A\u030aö.txt'];
    routeMetadata(
      Response.json({
        result: names.map((name, i) => ({ name, format: i ? 'Metadata' : 'Text' })),
      }),
    );
    const result = await runToolContract(iaGetText, { identifier: ID, file: 'Åo\u0308.txt' });
    expect(result.structuredContent).toHaveProperty('error.data.reason', 'invalid_file');
    expect(result.structuredContent).toHaveProperty(
      'error.data.recovery.hint',
      expect.stringContaining('ia_get_item'),
    );
    for (const name of names) {
      expect(result.structuredContent).toHaveProperty(
        'error.message',
        expect.stringContaining(name),
      );
      expect(contentText(result)).toContain(name);
    }
    expect(calls(isDownload)).toHaveLength(0);
  });
});

describe('Metadata and download handling that stays as it was', () => {
  it('ia_get_text serves a page from the manifest and the download', async () => {
    routeMetadata(MANIFEST);
    routeDownload(() => new Response('Chapter one. It was a dark night.'));

    const result = await runToolContract(iaGetText, { identifier: ID, max_chars: 11 });

    expect(result.structuredContent).toMatchObject({
      text: 'Chapter one',
      has_more: true,
      source_file: FILE,
      source_file_bytes: 119_000_000,
    });
    expect(contentText(result)).toContain('Chapter one');
    expect(calls(isMetadata)).toHaveLength(1);
    expect(calls(isDownload)).toHaveLength(1);
  });

  it.each([
    [401, 'login-required'],
    [403, 'limited collection'],
  ])('answers a download %i as download_forbidden after one request', async (code) => {
    routeMetadata(MANIFEST);
    routeDownload(status(code));

    const { result } = await runTimed(() => getText());

    const recovery = hint(iaGetText.errors, 'download_forbidden');
    expect(recovery).toContain('ia_search_full_text');
    expect(recovery).toContain(
      'identifier:"polksseattleking0000vari" AND "Fremont Seattle Public Library"~5',
    );
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Forbidden,
        data: {
          reason: 'download_forbidden',
          identifier: ID,
          file: FILE,
          recovery: { hint: recovery },
        },
      },
    });
    expect(contentText(result)).toContain(`Recovery: ${escapeMarkdownInline(recovery)}`);
    expect(calls(isDownload)).toHaveLength(1);
  });

  it.each([
    ['ia_get_item', getItem, iaGetItem],
    ['ia_get_text', () => getText(), iaGetText],
  ] as const)('%s answers {} as item_not_found after one request', async (_name, run, def) => {
    routeMetadata(() => Response.json({}));

    const { result } = await runTimed(run);

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'item_not_found', recovery: { hint: hint(def.errors, 'item_not_found') } },
      },
    });
    expect(calls(isMetadata)).toHaveLength(1);
  });

  it('ia_get_text answers a manifest without a text file as no_text_file, with no download', async () => {
    routeMetadata(() => Response.json({ result: [{ name: 'a.mp4', format: 'MPEG4' }] }));

    const { result } = await runTimed(() => getText());

    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_text_file' } },
    });
    expect(calls(isDownload)).toHaveLength(0);
  });
});

describe('ia_get_text conditional Range continuation transport', () => {
  const bytes = new TextEncoder().encode('A📜Б\ufeffCDE');
  const etag = '"stable"';
  const initial = () =>
    new Response(bytes, { headers: { etag, 'content-length': String(bytes.length) } });
  const validRange: FetchMockResponder = (request) => {
    const start = Number(request.headers.get('range')?.slice(6, -1));
    return new Response(bytes.subarray(start), {
      status: 206,
      headers: {
        etag,
        'content-length': String(bytes.length - start),
        'content-range': `bytes ${start}-${bytes.length - 1}/${bytes.length}`,
      },
    });
  };

  beforeEach(() =>
    routeMetadata(() =>
      Response.json({
        result: [
          { name: FILE, format: 'DjVuTXT', size: String(bytes.length), md5: 'manifest-md5' },
        ],
      }),
    ),
  );

  it('follows tokens beyond the second page with both surfaces and conditional identity requests', async () => {
    routeDownload(inSequence(initial, validRange));
    const run = session();
    const expected = new TextDecoder().decode(bytes);
    let continuation: string | undefined;
    for (let offset = 0; offset < expected.length; offset += 2) {
      const result = await run({ max_chars: 2, ...(continuation && { continuation }) });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        text: expected.slice(offset, offset + 2),
        char_offset: offset,
        max_chars: 2,
        has_more: offset + 2 < expected.length,
      });
      continuation = (result.structuredContent as { next_continuation?: string }).next_continuation;
      if (continuation) expect(contentText(result)).toContain(continuation);
      expect(iaGetText.output.parse(result.structuredContent).text).toBe(
        expected.slice(offset, offset + 2),
      );
    }
    expect(continuation).toBeUndefined();
    const downloads = calls(isDownload);
    expect(downloads).toHaveLength(Math.ceil(expected.length / 2));
    expect(downloads.map(({ request }) => request.headers.get('accept-encoding'))).toEqual(
      downloads.map(() => 'identity'),
    );
    expect(downloads.slice(1).map(({ request }) => request.headers.get('if-range'))).toEqual(
      downloads.slice(1).map(() => etag),
    );
    expect(downloads[1]?.request.headers.get('range')).toBe('bytes=1-');
  });

  it.each([
    ['ignored range', () => initial(), 'range_unavailable'],
    [
      'wrong start',
      () =>
        new Response(bytes, {
          status: 206,
          headers: { etag, 'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}` },
        }),
      'range_unavailable',
    ],
    [
      'wrong total',
      () =>
        new Response(bytes, { status: 206, headers: { etag, 'content-range': 'bytes 1-98/99' } }),
      'invalid_continuation',
    ],
    [
      'changed validator',
      () =>
        new Response(bytes, {
          status: 206,
          headers: {
            etag: '"changed"',
            'content-range': `bytes 1-${bytes.length - 1}/${bytes.length}`,
          },
        }),
      'invalid_continuation',
    ],
    [
      'gzip representation',
      () =>
        new Response(bytes, {
          status: 206,
          headers: {
            etag,
            'content-encoding': 'gzip',
            'content-range': `bytes 1-${bytes.length - 1}/${bytes.length}`,
          },
        }),
      'range_unavailable',
    ],
    [
      'unsatisfiable range',
      () =>
        new Response(null, {
          status: 416,
          headers: { etag, 'content-range': `bytes */${bytes.length}` },
        }),
      'range_unavailable',
    ],
    [
      'missing Content-Range',
      () => new Response(bytes, { status: 206, headers: { etag } }),
      'range_unavailable',
    ],
    [
      'mismatched Content-Length',
      () =>
        new Response(bytes, {
          status: 206,
          headers: {
            etag,
            'content-length': '999',
            'content-range': `bytes 1-${bytes.length - 1}/${bytes.length}`,
          },
        }),
      'range_unavailable',
    ],
    [
      'early EOF',
      () =>
        new Response(null, {
          status: 206,
          headers: { etag, 'content-range': `bytes 1-${bytes.length - 1}/${bytes.length}` },
        }),
      'range_unavailable',
    ],
  ] as const)(
    'rejects %s before decoding and follows offset recovery',
    async (_label, respond, reason) => {
      routeDownload(inSequence(initial, respond, initial));
      const run = session();
      const first = await run({ max_chars: 2 });
      const token = (first.structuredContent as { next_continuation: string }).next_continuation;
      const result = await run({ max_chars: 2, continuation: token });
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason,
          char_offset: 2,
          retryable: false,
          recovery: { hint: expect.stringContaining('char_offset 2') },
        },
      });
      expect(contentText(result)).toContain('char_offset 2');
      const recovered = await run({ max_chars: 2, char_offset: 2 });
      expect(recovered.structuredContent).toMatchObject({
        text: new TextDecoder().decode(bytes).slice(2, 4),
        char_offset: 2,
      });
      expect(calls(isDownload)).toHaveLength(3);
    },
  );

  it('rejects altered or unknown references and ambiguous pagination without any upstream request', async () => {
    http.reset();
    http.route({ match: () => true, respond: () => new Response('unexpected request') });
    const run = session();
    for (const continuation of ['modified', '00000000-0000-0000-0000-000000000000']) {
      const result = await run({ continuation });
      expect(errorOf(result).data.reason).toBe('invalid_continuation');
      expect(contentText(result)).toContain('char_offset 0');
    }
    const ambiguous = await run({ continuation: 'opaque', char_offset: 0 });
    expect(errorOf(ambiguous).data.reason).toBe('ambiguous_pagination');
    expect(contentText(ambiguous)).toContain('Supply continuation alone');
    expect(http.calls).toHaveLength(0);
  });

  it.each([undefined, 'W/"weak"'])(
    'preserves offset success without a strong ETag (%s), disclosing the next offset on both surfaces',
    async (validator) => {
      routeDownload(() => new Response(bytes, { headers: validator ? { etag: validator } : {} }));
      const result = await session()({ max_chars: 2, continuation: '   ' });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        text: 'A\ud83d',
        notice: expect.stringContaining('char_offset 2'),
      });
      expect(result.structuredContent).not.toHaveProperty('next_continuation');
      expect(contentText(result)).toContain('char_offset 2');
    },
  );

  it('preserves the successful page and next-offset recovery on both surfaces when cursor storage is unavailable', async () => {
    routeDownload(initial);
    const ctx = createMockContext();
    vi.spyOn(ctx.state, 'set').mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Storage unavailable'),
    );
    const run = session(ctx.state);
    const result = await run({ max_chars: 2 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      text: 'A\ud83d',
      char_offset: 0,
      notice: expect.stringContaining('char_offset 2'),
    });
    expect(result.structuredContent).not.toHaveProperty('next_continuation');
    expect(contentText(result)).toContain('char_offset 2');
    const next = await run({ char_offset: 2, max_chars: 2 });
    expect(next.structuredContent).toMatchObject({ text: '\udcdcБ', char_offset: 2 });
  });

  it('uses offset success when neither the response nor manifest supplies a byte length', async () => {
    http.reset();
    routeMetadata(() => Response.json({ result: [{ name: FILE, format: 'DjVuTXT' }] }));
    routeDownload(() => new Response(bytes, { headers: { etag } }));
    const result = await session()({ max_chars: 2 });
    expect(result.structuredContent).toMatchObject({
      text: 'A\ud83d',
      notice: expect.stringContaining('byte length'),
    });
    expect(contentText(result)).toContain('char_offset 2');
    expect(result.structuredContent).not.toHaveProperty('next_continuation');
  });

  it.each([
    ['md5', { md5: 'replaced-md5' }],
    ['size', { size: String(bytes.length + 1) }],
  ])(
    'reads the file list again for a continuation and rejects one whose %s changed, before a ranged download',
    async (_label, change) => {
      http.reset();
      let entry = {
        name: FILE,
        format: 'DjVuTXT',
        size: String(bytes.length),
        md5: 'manifest-md5',
      };
      routeMetadata(() => Response.json({ result: [entry] }));
      routeDownload(inSequence(initial, validRange));
      const run = session();
      const first = await run({ max_chars: 2 });
      const token = (first.structuredContent as { next_continuation: string }).next_continuation;
      entry = { ...entry, ...change };

      const result = await run({ max_chars: 2, continuation: token });

      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_continuation', char_offset: 2 },
      });
      expect(contentText(result)).toContain('char_offset 2');
      expect(calls(isMetadata).map(({ request }) => request.url)).toEqual([
        FILE_LIST_URL,
        FILE_LIST_URL,
      ]);
      expect(calls(isDownload)).toHaveLength(1);
    },
  );
});

describe('Metadata API failures surface as archive_unavailable', () => {
  describe.each([
    ['ia_get_item', getItem, iaGetItem, RECORD_URL],
    ['ia_get_text', () => getText(), iaGetText, FILE_LIST_URL],
  ] as const)('%s', (_name, run, def, url) => {
    const declared = () => hint(def.errors, 'archive_unavailable');

    // Every case below fails on the read this caller makes: the whole record, or the file list alone.
    afterEach(() => {
      expect(calls(isMetadata).map(({ request }) => request.url)).toEqual(
        calls(isMetadata).map(() => url),
      );
    });

    it.each([
      ['headers never arrive', hang],
      ['the body stalls', stall('{"metadata":')],
    ])(
      'retries a first timeout (%s) once, and the call deadline cuts the second request',
      async (_label, respond) => {
        routeMetadata(respond);

        const { result, elapsedMs } = await runTimed(run);

        expect(calls(isMetadata)).toHaveLength(2);
        expect(elapsedMs).toBe(CALL_DEADLINE_MS);
        expectUnavailable(result, declared());
        expect(errorOf(result).message).toBe(deadlineMessage(METADATA_API));
        expect(calls(isDownload)).toHaveLength(0);
      },
    );

    it.each([
      ['headers never arrive', hang],
      ['the body stalls', stall('{"metadata":')],
    ])('serves the second answer after a first timeout (%s)', async (_label, respond) => {
      routeMetadata(inSequence(respond, MANIFEST));
      routeDownload(() => new Response('Chapter one. It was a dark night.'));

      const { result } = await runTimed(run);

      expect(result.isError).toBeFalsy();
      expect(calls(isMetadata)).toHaveLength(2);
      if (def === iaGetItem) {
        expect(result.structuredContent).toMatchObject({ identifier: ID, title: 'A Volume' });
        expect(contentText(result)).toContain('A Volume');
      } else {
        expect(result.structuredContent).toMatchObject({
          text: 'Chapter one. It was a dark night.',
        });
        expect(contentText(result)).toContain('Chapter one. It was a dark night.');
      }
    });

    it('keeps the 5xx ladder after a first timeout: four attempts in all', async () => {
      routeMetadata(inSequence(hang, status(503)));

      const { result } = await runTimed(run);

      expect(calls(isMetadata)).toHaveLength(4);
      expectUnavailable(result, declared());
      expect(errorOf(result).message).toContain('HTTP 503');
    });

    it('sends no fourth request after a timeout, a 5xx, and a second stall the deadline cuts', async () => {
      routeMetadata(inSequence(hang, status(503), hang));

      const { result, elapsedMs } = await runTimed(run);

      expect(calls(isMetadata)).toHaveLength(3);
      expect(elapsedMs).toBe(CALL_DEADLINE_MS);
      expectUnavailable(result, declared());
      expect(errorOf(result).message).toBe(deadlineMessage(METADATA_API));
    });

    it.each([
      ['a refused connection', refused],
      ['a connection dropped mid-body', dropped('{"metadata":')],
      ['an HTTP 503', status(503)],
      ['an HTTP 500', status(500)],
      ['an HTML page on a 200', () => new Response(ERROR_PAGE)],
      ['an unparseable body', () => new Response('{"metadata": {')],
    ])('answers %s after four attempts', async (_label, respond) => {
      routeMetadata(respond);

      const { result } = await runTimed(run);

      expect(calls(isMetadata)).toHaveLength(4);
      expectUnavailable(result, declared());
    });

    it('answers a 429 after one request with a hint to wait the Retry-After seconds', async () => {
      routeMetadata(status(429, { 'retry-after': '120' }));

      const { result } = await runTimed(run);

      expect(calls(isMetadata)).toHaveLength(1);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'archive_unavailable',
            status: 429,
            retryAfter: 120,
            recovery: { hint: expect.stringContaining('wait 120 seconds') },
          },
        },
      });
      expect(contentText(result)).toContain('wait 120 seconds');
      expect(errorOf(result).data).not.toHaveProperty('retryable');
      expectNoBody(result);
    });

    it.each([400, 403, 404, 410, 451])(
      'answers an HTTP %i after one request as a refusal a retry cannot fix',
      async (code) => {
        routeMetadata(status(code));

        const { result } = await runTimed(run);

        expect(calls(isMetadata)).toHaveLength(1);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            message: expect.stringContaining(`HTTP ${code}`),
            data: {
              reason: 'archive_unavailable',
              status: code,
              retryable: false,
              recovery: { hint: expect.stringContaining('ia_search_items') },
            },
          },
        });
        expect(contentText(result)).toContain('ia_search_items');
        expect(contentText(result)).not.toContain(declared());
        expectNoBody(result);
      },
    );

    it.each([
      ['an error body for a sub-path identifier', { error: "Couldn't get 'b' for item a" }],
      ['a field value for a sub-path identifier', { result: 27 }],
    ])('answers %s as item_not_found after one request', async (_label, body) => {
      routeMetadata(() => Response.json(body));

      const { result } = await runTimed(run);

      expect(calls(isMetadata)).toHaveLength(1);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'item_not_found',
            recovery: { hint: hint(def.errors, 'item_not_found') },
          },
        },
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain("Couldn't get");
    });

    it('keeps a caller cancellation a cancellation after one request', async () => {
      routeMetadata(hang);
      const controller = new AbortController();

      const pending =
        def === iaGetItem
          ? runToolContract(
              iaGetItem,
              { identifier: ID },
              { context: { signal: controller.signal } },
            )
          : runToolContract(
              iaGetText,
              { identifier: ID },
              { context: { signal: controller.signal } },
            );
      await vi.waitFor(() => expect(calls(isMetadata)).toHaveLength(1));
      controller.abort();
      const result = await pending;

      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
      expect(errorOf(result).data?.reason).toBeUndefined();
      expect(calls(isMetadata)).toHaveLength(1);
    });
  });

  it('ia_get_text answers a Metadata API redirect loop as archive_unavailable naming it, unretried', async () => {
    routeMetadata(
      (request) => new Response(null, { status: 302, headers: { location: request.url } }),
    );

    const { result } = await runTimed(() => getText());

    expectUnavailable(result, hint(iaGetText.errors, 'archive_unavailable'));
    expect(errorOf(result).message).toBe(`${METADATA_API} redirected more than 127 times.`);
    expect(contentText(result)).not.toContain('Request the final URL directly');
    // One ladder attempt: the request and the 127 redirects followed before the refusal.
    expect(calls(isMetadata)).toHaveLength(128);
    expect(calls(isDownload)).toHaveLength(0);
  });

  it('ia://item answers a Metadata API 503 as archive_unavailable with its own hint', async () => {
    routeMetadata(status(503));
    const ctx = createMockContext({ errors: iaItemResource.errors });

    vi.useFakeTimers();
    const pending = Promise.resolve(
      iaItemResource.handler(itemParams.parse({ identifier: ID }), ctx),
    ).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await pending;

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'archive_unavailable',
        recovery: { hint: hint(iaItemResource.errors, 'archive_unavailable') },
      },
    });
    expect(err).not.toHaveProperty('data.body');
    expect(calls(isMetadata)).toHaveLength(4);
  });
});

describe('ia_get_text download failures surface as archive_unavailable', () => {
  const declared = () => hint(iaGetText.errors, 'archive_unavailable');

  beforeEach(() => {
    routeMetadata(MANIFEST);
  });

  it('retries a first download header timeout once, and the call deadline cuts the second', async () => {
    routeDownload(hang);

    const { result, elapsedMs } = await runTimed(() => getText());

    expect(calls(isDownload)).toHaveLength(2);
    expect(calls(isMetadata)).toHaveLength(1);
    expect(elapsedMs).toBe(CALL_DEADLINE_MS);
    expectUnavailable(result, declared());
    expect(errorOf(result).message).toBe(deadlineMessage(DOWNLOAD));
  });

  it('answers a deep page whose read stalls mid-file at the call deadline, with no partial text', async () => {
    /** The file streams 1 MiB of text, then stops before the page at char_offset 5,000,000. */
    routeDownload(stall('x'.repeat(1024 * 1024)));

    const { result, elapsedMs } = await runTimed(() => getText(5_000_000));

    expect(calls(isDownload)).toHaveLength(2);
    expect(elapsedMs).toBe(CALL_DEADLINE_MS);
    expectUnavailable(result, declared());
    expect(errorOf(result).message).toBe(deadlineMessage(DOWNLOAD));
    expect(result.structuredContent).not.toHaveProperty('text');
    expect(declared()).toMatch(/cut off by the call deadline, a retry can stall the same way/);
  });

  it.each([
    ['headers never arrive', hang],
    ['the body stalls', stall('Chapter')],
  ])('serves the page from a second download after a first timeout (%s)', async (_l, respond) => {
    routeDownload(inSequence(respond, () => new Response('Chapter one. It was a dark night.')));

    const { result } = await runTimed(() => getText());

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      text: 'Chapter one. It was a dark night.',
      has_more: false,
      source_file: FILE,
    });
    expect(contentText(result)).toContain('Chapter one. It was a dark night.');
    expect(calls(isDownload)).toHaveLength(2);
    expect(calls(isMetadata)).toHaveLength(1);
  });

  it('gives the metadata request its timeout retry, then cuts the stalled download at the call deadline', async () => {
    http.reset();
    routeMetadata(inSequence(hang, MANIFEST));
    routeDownload(inSequence(hang, () => new Response('Chapter one.')));

    const { result, elapsedMs } = await runTimed(() => getText());

    expect(calls(isMetadata)).toHaveLength(2);
    expect(calls(isDownload)).toHaveLength(1);
    expect(elapsedMs).toBe(CALL_DEADLINE_MS);
    expectUnavailable(result, declared());
    expect(errorOf(result).message).toBe(deadlineMessage(DOWNLOAD));
  });

  it.each([
    ['a refused connection', refused],
    ['a connection dropped mid-body', dropped('Chapter one.')],
    ['an HTTP 503', status(503)],
    ['an HTTP 502', status(502)],
  ])('answers %s after four download attempts', async (_label, respond) => {
    routeDownload(respond);

    const { result } = await runTimed(() => getText());

    expect(calls(isDownload)).toHaveLength(4);
    expect(calls(isMetadata)).toHaveLength(1);
    expectUnavailable(result, declared());
  });

  it('answers a download 429 after one request with a hint to wait', async () => {
    routeDownload(status(429));

    const { result } = await runTimed(() => getText());

    expect(calls(isDownload)).toHaveLength(1);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'archive_unavailable',
          status: 429,
          recovery: { hint: expect.stringContaining('wait several minutes') },
        },
      },
    });
    expect(errorOf(result).data).not.toHaveProperty('retryable');
    expectNoBody(result);
  });

  it.each([404, 410, 451])(
    'answers a download %i after one request, pointing at the manifest',
    async (code) => {
      routeDownload(status(code));

      const { result } = await runTimed(() => getText());

      expect(calls(isDownload)).toHaveLength(1);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.stringContaining(`HTTP ${code}`),
          data: {
            reason: 'archive_unavailable',
            status: code,
            retryable: false,
            recovery: { hint: expect.stringContaining('ia_get_item') },
          },
        },
      });
      expect(contentText(result)).not.toContain(declared());
      expectNoBody(result);
    },
  );

  it('keeps a caller cancellation during the download a cancellation after one request', async () => {
    routeDownload(hang);
    const controller = new AbortController();

    const pending = runToolContract(
      iaGetText,
      { identifier: ID },
      { context: { signal: controller.signal } },
    );
    await vi.waitFor(() => expect(calls(isDownload)).toHaveLength(1));
    controller.abort();
    const result = await pending;

    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(errorOf(result).data?.reason).toBeUndefined();
    expect(calls(isDownload)).toHaveLength(1);
  });
});

describe('ia_get_text find (#70)', () => {
  const etag = '"stable"';
  /** Two bytes a character before the search's partial match, so byte and character offsets differ. */
  const head = `${'Ä'.repeat(1_000)} Pride and Prejudice. Pemb`;
  const full = `${head}erley  as  with  it, and the house stood well. ${'z'.repeat(200)}`;
  const bytes = new TextEncoder().encode(full);
  /** Where "Pemb", the partial match the stall cuts, begins: the earliest place a match can still begin. */
  const RESUME = head.length - 'Pemb'.length;
  const resumeByte = new TextEncoder().encode(full.slice(0, RESUME)).length;
  const identity = { etag, 'content-length': String(bytes.length) };
  const whole: FetchMockResponder = () => new Response(bytes, { headers: identity });
  /** Headers and every byte through the partial match arrive; the rest never does. */
  const stallInMatch: FetchMockResponder = (request) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(head));
          request.signal.addEventListener('abort', () => controller.error(request.signal.reason));
        },
      }),
      { headers: identity },
    );
  const fromRange: FetchMockResponder = (request) => {
    const start = Number(/^bytes=(\d+)-$/.exec(request.headers.get('range') ?? '')?.[1]);
    return new Response(bytes.subarray(start), {
      status: 206,
      headers: {
        etag,
        'content-length': String(bytes.length - start),
        'content-range': `bytes ${start}-${bytes.length - 1}/${bytes.length}`,
      },
    });
  };
  const stopped = `The search of "${FILE}" stopped before the download's request timeout or the call deadline could cut it off. No match begins from char_offset 0 up to char_offset ${RESUME}, where the search resumes.`;

  beforeEach(() =>
    routeMetadata(() =>
      Response.json({
        result: [
          { name: FILE, format: 'DjVuTXT', size: String(bytes.length), md5: 'manifest-md5' },
        ],
      }),
    ),
  );

  it('fails a find whose download stalls as find_incomplete at 29 s after one download, with its offset and continuation on both surfaces', async () => {
    routeDownload(stallInMatch);
    expect(full.indexOf('Pemberley')).toBe(RESUME);

    const { result, elapsedMs } = await runTimed(() =>
      session()({ find: 'Pemberley', max_chars: 20 }),
    );

    expect(calls(isDownload)).toHaveLength(1);
    expect(elapsedMs).toBe(29_000);
    const error = errorOf(result);
    const token = error.data.next_continuation as string;
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    const resume = `Call again with the same find and continuation ${token}.`;
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: stopped,
      data: { reason: 'find_incomplete', char_offset: RESUME, recovery: { hint: resume } },
    });
    expect(error.data).not.toHaveProperty('retryable');
    const text = contentText(result);
    expect(text).toContain(`Error: ${stopped}`);
    expect(text).toContain(`Recovery: ${resume}`);
    expect(text).toContain('(reason find_incomplete)');
    expectNoBody(result);
  });

  it('resumes from find_incomplete by continuation, ranged from its byte, or by char_offset, to the match one uninterrupted search finds', async () => {
    routeDownload(inSequence(stallInMatch, fromRange, whole, whole));
    const run = session();
    const { result: incomplete } = await runTimed(() => run({ find: 'Pemberley', max_chars: 20 }));
    vi.useRealTimers();
    const { next_continuation: continuation, char_offset } = errorOf(incomplete).data as {
      next_continuation: string;
      char_offset: number;
    };

    const byContinuation = await run({ find: 'Pemberley', max_chars: 20, continuation });
    const byOffset = await run({ find: 'Pemberley', max_chars: 20, char_offset });
    const uninterrupted = await run({ find: 'Pemberley', max_chars: 20 });

    const page = {
      text: full.slice(RESUME, RESUME + 20),
      char_offset: RESUME,
      match_offset: RESUME,
      max_chars: 20,
      has_more: true,
      source_file: FILE,
      source_file_bytes: bytes.length,
    };
    for (const result of [byContinuation, byOffset, uninterrupted]) {
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject(page);
      expect(contentText(result)).toContain(`**Match Offset:** ${RESUME.toLocaleString()}`);
    }
    const downloads = calls(isDownload);
    expect(downloads).toHaveLength(4);
    expect(downloads[1]?.request.headers.get('range')).toBe(`bytes=${resumeByte}-`);
    expect(downloads[1]?.request.headers.get('if-range')).toBe(etag);
    expect(downloads[2]?.request.headers.get('range')).toBeNull();
  });

  /** The message of a find that could not search past its start offset `start` before the stop. */
  const tooSlow = (start: number) =>
    `The download of "${FILE}" was too slow to search past char_offset ${start} before its request timeout or the call deadline would have cut it off.`;

  /** The find failed as a read without find does: archive_unavailable, no find_incomplete, no resume recipe. */
  const expectStalled = (result: ToolResult, start: number) => {
    expectUnavailable(result, hint(iaGetText.errors, 'archive_unavailable'));
    expect(errorOf(result).message).toBe(tooSlow(start));
    expect(contentText(result)).toContain(`Error: ${tooSlow(start)}`);
    expect(Object.keys(errorOf(result).data).sort()).toEqual(['reason', 'recovery']);
    for (const surface of [JSON.stringify(result.structuredContent), contentText(result)]) {
      expect(surface).not.toContain('find_incomplete');
      expect(surface).not.toContain('Call again');
    }
  };

  it('fails a find whose download stalls before char_offset as archive_unavailable after one download, as the read without find fails, on both surfaces', async () => {
    /** 1 MiB of text arrives, then nothing, far short of char_offset 5,000,000. */
    routeDownload(stall('x'.repeat(1024 * 1024)));

    const { result, elapsedMs } = await runTimed(() =>
      runToolContract(iaGetText, { identifier: ID, char_offset: 5_000_000, find: 'Pemberley' }),
    );
    vi.useRealTimers();

    expect(calls(isDownload)).toHaveLength(1);
    expect(elapsedMs).toBe(29_000);
    expectStalled(result, 5_000_000);

    // The same read without find: the same code, reason, and hint, after a second download.
    const { result: withoutFind } = await runTimed(() => getText(5_000_000));
    expect(calls(isDownload)).toHaveLength(3);
    expect(errorOf(withoutFind)).toMatchObject({
      code: errorOf(result).code,
      message: deadlineMessage(DOWNLOAD),
      data: errorOf(result).data,
    });
  });

  /** The walks' text: "Pemberley" at char 50,176 (byte 100,352), after two-byte characters only. */
  const WALK_AT = 50_176;
  const walkText = `${'Ä'.repeat(WALK_AT)}Pemberley  stood well. ${'z'.repeat(200)}`;
  const walkBytes = new TextEncoder().encode(walkText);
  /** Characters one hop at 1 KiB a second decodes before its stop: 28 chunks of 512 two-byte characters. */
  const HOP_CHARS = 28 * 512;

  /**
   * Serves `walkText` slowly: download `n` (0-based) sends `chunkKib(n)` KiB a second, the first
   * 1.5 s after the headers, so 28 chunks arrive before a search stops at 29 s. With `etag`, it
   * honors a conditional Range from the byte the request names.
   */
  const throttled =
    (chunkKib: (n: number) => number, walkEtag?: string): FetchMockResponder =>
    (request) => {
      const size = chunkKib(calls(isDownload).length - 1) * 1_024;
      const range = /^bytes=(\d+)-$/.exec(request.headers.get('range') ?? '');
      const start = range && request.headers.get('if-range') === walkEtag ? Number(range[1]) : 0;
      let at = start;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const body = new ReadableStream<Uint8Array>(
        {
          pull: (controller) =>
            new Promise<void>((resolve) => {
              const delayMs = at === start ? 1_500 : 1_000;
              timer = setTimeout(() => {
                if (at >= walkBytes.length) controller.close();
                else controller.enqueue(walkBytes.subarray(at, at + size));
                at += size;
                resolve();
              }, delayMs);
            }),
          cancel: () => clearTimeout(timer),
        },
        { highWaterMark: 0 },
      );
      return new Response(body, {
        status: start > 0 ? 206 : 200,
        headers: {
          ...(walkEtag !== undefined && { etag: walkEtag }),
          'content-length': String(walkBytes.length - start),
          ...(start > 0 && {
            'content-range': `bytes ${start}-${walkBytes.length - 1}/${walkBytes.length}`,
          }),
        },
      });
    };

  /** One call under fake timers, run to completion, and the downloads it sent. */
  const hop = async (call: () => Promise<ToolResult>) => {
    vi.useFakeTimers();
    const before = calls(isDownload).length;
    const pending = call();
    await vi.runAllTimersAsync();
    const result = await pending;
    vi.useRealTimers();
    return { downloads: calls(isDownload).length - before, result };
  };

  /**
   * From char_offset 0, call again as each find_incomplete names — its continuation when it names
   * one, else its char_offset — until a call ends any other way, or 10 calls.
   */
  const walk = async () => {
    const run = session();
    const hops: { downloads: number; result: ToolResult }[] = [];
    let input: Record<string, unknown> = { find: 'Pemberley', max_chars: 20 };
    while (hops.length < 10) {
      const next = await hop(() => run(input));
      hops.push(next);
      const data = next.result.isError ? errorOf(next.result).data : undefined;
      if (data?.reason !== 'find_incomplete') break;
      input = {
        find: 'Pemberley',
        max_chars: 20,
        ...(data.next_continuation
          ? { continuation: data.next_continuation }
          : { char_offset: data.char_offset }),
      };
    }
    return hops;
  };

  /** The search from char_offset 0 as one call that nothing interrupts. */
  const uninterrupted = async () =>
    (
      await hop(() =>
        runToolContract(iaGetText, { identifier: ID, find: 'Pemberley', max_chars: 20 }),
      )
    ).result;

  /** The recovery of a search that advanced to `at` from a download with no ETag. */
  const offsetHint = (at: number) =>
    `Call again with the same find and char_offset ${at}. That call reads the file from its first byte, so it searches past char_offset ${at} only if the download runs faster than this one did; no continuation is available because the download lacks a stable identity validator or byte length.`;

  /** Each hop a find_incomplete at the next HOP_CHARS boundary, with `hintFor`'s recovery. */
  const expectStops = (
    hops: { downloads: number; result: ToolResult }[],
    hintFor: (data: Record<string, unknown>, at: number) => string,
  ) => {
    hops.forEach(({ result }, k) => {
      const at = (k + 1) * HOP_CHARS;
      const error = errorOf(result);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: {
          reason: 'find_incomplete',
          char_offset: at,
          recovery: { hint: hintFor(error.data, at) },
        },
      });
      expect(contentText(result)).toContain(`Recovery: ${hintFor(error.data, at)}`);
    });
  };

  it('walks a slow download by continuation, each hop ranged from the last stop, to the match one uninterrupted search finds', async () => {
    let fast = false;
    routeDownload(throttled(() => (fast ? 1_024 : 1), etag));

    const hops = await walk();
    fast = true;
    const whole = await uninterrupted();

    expect(hops.map((h) => h.downloads)).toEqual([1, 1, 1, 1]);
    expectStops(hops.slice(0, 3), (data) => {
      expect(data.next_continuation).toMatch(/^[0-9a-f-]{36}$/);
      return `Call again with the same find and continuation ${data.next_continuation}.`;
    });
    const hit = hops[3]?.result as ToolResult;
    expect(hit.isError).toBeFalsy();
    expect(hit.structuredContent).toMatchObject({
      match_offset: WALK_AT,
      text: walkText.slice(WALK_AT, WALK_AT + 20),
    });
    const { next_continuation: _a, ...hitPage } = hit.structuredContent as Record<string, unknown>;
    const { next_continuation: _b, ...wholePage } = whole.structuredContent as Record<
      string,
      unknown
    >;
    expect(hitPage).toEqual(wholePage);
    expect(
      calls(isDownload)
        .slice(0, 4)
        .map((c) => c.request.headers.get('range')),
    ).toEqual([null, ...[1, 2, 3].map((k) => `bytes=${2 * k * HOP_CHARS}-`)]);
  });

  it('walks a slow download by char_offset with no cursor to store, and ends at the hop that cannot search past its start', async () => {
    routeDownload(throttled(() => 1));

    const hops = await walk();

    expect(hops.map((h) => h.downloads)).toEqual([1, 1]);
    expectStops(hops.slice(0, 1), (data, at) => {
      expect(data).not.toHaveProperty('next_continuation');
      return offsetHint(at);
    });
    expectStalled(hops[1]?.result as ToolResult, HOP_CHARS);
    expect(calls(isDownload).every((c) => c.request.headers.get('range') === null)).toBe(true);
  });

  it('walks a download that runs faster each time by char_offset with no cursor, advancing every hop to the match', async () => {
    let fast = false;
    routeDownload(throttled((n) => (fast ? 1_024 : n + 1)));

    const hops = await walk();
    fast = true;
    const whole = await uninterrupted();

    expect(hops.map((h) => h.downloads)).toEqual([1, 1, 1, 1]);
    expectStops(hops.slice(0, 3), (_data, at) => offsetHint(at));
    expect(hops[3]?.result.structuredContent).toEqual(whole.structuredContent);
    expect(hops[3]?.result.structuredContent).toMatchObject({ match_offset: WALK_AT });
  });

  it('starts a hit page where the page at its char_offset without find starts, on both surfaces', async () => {
    const text = `${'Ä'.repeat(300)} P  ember  ley.  Pem- \nberley.  Pemberley  as  with  it, ${'z'.repeat(100)}`;
    const at = text.indexOf('Pemberley');
    routeDownload(() => new Response(text));

    const found = await runToolContract(iaGetText, {
      identifier: ID,
      find: 'PEMBERLEY',
      max_chars: 40,
    });
    const offset = await runToolContract(iaGetText, {
      identifier: ID,
      char_offset: at,
      max_chars: 40,
    });

    const { match_offset, ...page } = found.structuredContent as Record<string, unknown>;
    expect(match_offset).toBe(at);
    expect(page).toEqual(offset.structuredContent);
    expect(page.char_offset).toBe(at);
    const matchLine = ` | **Match Offset:** ${at.toLocaleString()}`;
    expect(contentText(found)).toContain(matchLine);
    expect(contentText(found).replace(matchLine, '')).toBe(contentText(offset));
  });

  it.each([
    ['U+0085, which String#trim keeps', '\u0085'],
    ['U+FEFF, which String#trim strips', String.fromCodePoint(0xfeff)],
  ])('answers a find of only %s exactly as the call without find', async (_label, find) => {
    routeDownload(() => new Response('Chapter one. It was a dark night.'));

    const without = await runToolContract(iaGetText, { identifier: ID, max_chars: 11 });
    const blank = await runToolContract(iaGetText, { identifier: ID, max_chars: 11, find });

    expect(blank.structuredContent).toEqual(without.structuredContent);
    expect(blank.content).toEqual(without.content);
    expect(JSON.stringify(blank.structuredContent)).not.toContain('No match');
  });
});

describe('one call deadline spans every Metadata API and download request', () => {
  let random: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Backoff without jitter: exactly 1 s, then 2 s, then 4 s.
    random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  afterEach(() => {
    random.mockRestore();
  });

  it.each([
    ['ia_get_item', getItem, iaGetItem],
    ['ia_get_text', () => getText(), iaGetText],
  ] as const)(
    '%s settles at 55 s when every Metadata API answer is a 503 just inside the request timeout',
    async (_name, run, def) => {
      routeMetadata(answerAfter(JUST_INSIDE_MS, status(503)));

      const { result, elapsedMs } = await runTimed(run);

      expect(elapsedMs).toBe(CALL_DEADLINE_MS);
      expect(calls(isMetadata)).toHaveLength(2);
      expect(calls(isDownload)).toHaveLength(0);
      expectUnavailable(result, hint(def.errors, 'archive_unavailable'));
      expect(errorOf(result).message).toBe(deadlineMessage(METADATA_API));
      expect(contentText(result)).toContain(deadlineMessage(METADATA_API));
    },
  );

  it.each([
    ['ia_get_item', getItem, iaGetItem],
    ['ia_get_text', () => getText(), iaGetText],
  ] as const)(
    '%s ends at the 503 whose 2 s backoff would outlast the deadline, never sleeping past 55 s',
    async (_name, run, def) => {
      // A 503 at 29.9 s, then its retry, sent at 30.9 s, answering a 503 at 54.5 s.
      routeMetadata(
        inSequence(answerAfter(JUST_INSIDE_MS, status(503)), answerAfter(23_600, status(503))),
      );

      const { result, elapsedMs } = await runTimed(run);

      expect(elapsedMs).toBe(54_500);
      expect(calls(isMetadata)).toHaveLength(2);
      expect(calls(isDownload)).toHaveLength(0);
      expectUnavailable(result, hint(def.errors, 'archive_unavailable'));
      expect(errorOf(result).message).toBe(deadlineMessage(METADATA_API));
      expect(contentText(result)).toContain(deadlineMessage(METADATA_API));
    },
  );

  it('ia://item settles at 55 s under the same 503s, naming the deadline', async () => {
    routeMetadata(answerAfter(JUST_INSIDE_MS, status(503)));
    const ctx = createMockContext({ errors: iaItemResource.errors });

    vi.useFakeTimers();
    const start = Date.now();
    const pending = Promise.resolve(
      iaItemResource.handler(itemParams.parse({ identifier: ID }), ctx),
    ).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await pending;

    expect(Date.now() - start).toBe(CALL_DEADLINE_MS);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: deadlineMessage(METADATA_API),
      data: {
        reason: 'archive_unavailable',
        recovery: { hint: hint(iaItemResource.errors, 'archive_unavailable') },
      },
    });
    expect(err).not.toHaveProperty('data.retryable');
    expect(calls(isMetadata)).toHaveLength(2);
  });

  it('ia_get_text gives the download only what the slow metadata request left', async () => {
    routeMetadata(answerAfter(JUST_INSIDE_MS, MANIFEST));
    routeDownload(answerAfter(JUST_INSIDE_MS, status(503)));

    const { result, elapsedMs } = await runTimed(() => getText());

    expect(elapsedMs).toBe(CALL_DEADLINE_MS);
    expect(calls(isMetadata)).toHaveLength(1);
    expect(calls(isDownload)).toHaveLength(1);
    expectUnavailable(result, hint(iaGetText.errors, 'archive_unavailable'));
    expect(errorOf(result).message).toBe(deadlineMessage(DOWNLOAD));
  });

  it('ia_get_text sends no download once 1 ms or less of the deadline remains', async () => {
    // A first timeout at 30 s, its retry from 31 s answering at 54.999 s.
    routeMetadata(inSequence(hang, answerAfter(23_999, MANIFEST)));
    routeDownload(() => new Response('Chapter one.'));

    const { result, elapsedMs } = await runTimed(() => getText());

    expect(elapsedMs).toBe(CALL_DEADLINE_MS - 1);
    expect(calls(isMetadata)).toHaveLength(2);
    expect(calls(isDownload)).toHaveLength(0);
    expectUnavailable(result, hint(iaGetText.errors, 'archive_unavailable'));
    expect(errorOf(result).message).toBe(deadlineMessage(DOWNLOAD));
  });

  it('ia_get_text still serves a chained answer that lands inside the deadline', async () => {
    routeMetadata(answerAfter(JUST_INSIDE_MS, MANIFEST));
    routeDownload(answerAfter(20_000, () => new Response('Chapter one.')));

    const { result, elapsedMs } = await runTimed(() => getText());

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ text: 'Chapter one.' });
    expect(contentText(result)).toContain('Chapter one.');
    expect(elapsedMs).toBe(JUST_INSIDE_MS + 20_000);
  });

  it.each([
    ['ia_get_item', iaGetItem],
    ['ia_get_text', iaGetText],
  ] as const)('%s keeps a cancellation during a backoff a cancellation', async (_name, def) => {
    routeMetadata(status(503));
    const controller = new AbortController();
    vi.useFakeTimers();

    const pending = runToolContract(
      def,
      { identifier: ID },
      { context: { signal: controller.signal } },
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(calls(isMetadata)).toHaveLength(1);
    controller.abort();
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(errorOf(result).data?.reason).toBeUndefined();
    expect(errorOf(result).message).not.toMatch(/deadline|timed out/);
    expect(calls(isMetadata)).toHaveLength(1);
  });
});

describe('ia_get_text text file selection', () => {
  const STRABO = 'Strabo08Geography17AndIndex';
  const VOLUME_2 = 'Strabo 02 Geography 3-5_djvu.txt';
  const volumeNames = [
    'Strabo 01 Geography 1-2_djvu.txt',
    VOLUME_2,
    ...[3, 4, 5, 6, 7].map((n) => `Strabo 0${n} Geography_djvu.txt`),
    'Strabo 08 Geography 17 and index_djvu.txt',
  ];
  const volumeText = (name: string) => `Text of ${name}.`;

  /** The Strabo file list: per volume, page images, its DjVuTXT, and gzipped OCR search text. */
  const routeStrabo = () =>
    routeMetadata(() =>
      Response.json({
        result: volumeNames.flatMap((name) => [
          { name: name.replace('_djvu.txt', '_jp2.zip'), format: 'Single Page Processed JP2 ZIP' },
          { name, format: 'DjVuTXT', size: String(volumeText(name).length) },
          { name: name.replace('_djvu.txt', '_hocr_searchtext.txt.gz'), format: 'OCR Search Text' },
        ]),
      }),
    );

  /** Each volume served by its download URL, with conditional Range for continuations. */
  const routeVolumes = () =>
    routeDownload((request) => {
      const name = decodeURIComponent(request.url.slice(request.url.lastIndexOf('/') + 1));
      const bytes = new TextEncoder().encode(volumeText(name));
      const start = Number(request.headers.get('range')?.slice(6, -1) ?? 0);
      return new Response(bytes.subarray(start), {
        status: start > 0 ? 206 : 200,
        headers: {
          etag: '"stable"',
          'content-length': String(bytes.length - start),
          ...(start > 0 && {
            'content-range': `bytes ${start}-${bytes.length - 1}/${bytes.length}`,
          }),
        },
      });
    });

  /** Tool calls sharing one tenant state, so a continuation from one call resolves in the next. */
  const session = () => {
    const { state } = createMockContext();
    const definition = {
      ...iaGetText,
      handler: (
        input: Parameters<typeof iaGetText.handler>[0],
        ctx: Parameters<typeof iaGetText.handler>[1],
      ) => iaGetText.handler(input, Object.assign(ctx, { state })),
    };
    return (input: z.input<typeof iaGetText.input>) => runToolContract(definition, input);
  };

  const downloadedFiles = () =>
    calls(isDownload).map(({ request }) =>
      decodeURIComponent(request.url.slice(request.url.lastIndexOf('/') + 1)),
    );

  it('reads volume 2 by file, and its continuation continues volume 2 with file omitted', async () => {
    routeStrabo();
    routeVolumes();
    const run = session();

    const first = await run({ identifier: STRABO, file: VOLUME_2, max_chars: 10 });
    const token = (first.structuredContent as { next_continuation: string }).next_continuation;
    const second = await run({ identifier: STRABO, continuation: token, max_chars: 10 });

    expect(first.structuredContent).toMatchObject({
      text: volumeText(VOLUME_2).slice(0, 10),
      source_file: VOLUME_2,
      has_more: true,
    });
    expect(contentText(first)).toContain(token);
    expect(second.structuredContent).toMatchObject({
      text: volumeText(VOLUME_2).slice(10, 20),
      char_offset: 10,
      source_file: VOLUME_2,
    });
    expect(contentText(second)).toContain(`**Source:** ${VOLUME_2}`);
    expect(first.structuredContent).not.toHaveProperty('notice');
    expect(second.structuredContent).not.toHaveProperty('notice');
    expect(downloadedFiles()).toEqual([VOLUME_2, VOLUME_2]);
    expect(calls(isDownload)[1]?.request.headers.get('range')).toBe('bytes=10-');
  });

  it.each([
    ['the same download URL', true],
    ['the bare identifier and the file', false],
  ])('reads volume 2 from its download URL and continues it under %s', async (_label, sameUrl) => {
    routeStrabo();
    routeVolumes();
    const run = session();
    const url = `https://archive.org/download/${STRABO}/Strabo%2002%20Geography%203-5_djvu.txt`;

    const first = await run({ identifier: url, max_chars: 10 });
    const token = (first.structuredContent as { next_continuation: string }).next_continuation;
    const second = await run({
      ...(sameUrl ? { identifier: url } : { identifier: STRABO, file: VOLUME_2 }),
      continuation: token,
      max_chars: 10,
    });

    expect(first.structuredContent).toMatchObject({
      text: volumeText(VOLUME_2).slice(0, 10),
      source_file: VOLUME_2,
    });
    expect(second.structuredContent).toMatchObject({
      text: volumeText(VOLUME_2).slice(10, 20),
      source_file: VOLUME_2,
    });
    expect(calls(isMetadata).map(({ request }) => request.url)).toEqual([
      `https://archive.org/metadata/${STRABO}/files`,
      `https://archive.org/metadata/${STRABO}/files`,
    ]);
    expect(downloadedFiles()).toEqual([VOLUME_2, VOLUME_2]);
  });

  it('answers a download URL naming a file that is not readable text as invalid_file', async () => {
    routeStrabo();
    routeVolumes();

    const result = await runToolContract(iaGetText, {
      identifier: `https://archive.org/download/${STRABO}/Strabo%2001%20Geography%201-2_jp2.zip`,
    });

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_file', file: 'Strabo 01 Geography 1-2_jp2.zip' },
    });
    expect(calls(isDownload)).toHaveLength(0);
  });

  it('reports 8 readable text files on both surfaces when file is omitted', async () => {
    routeStrabo();
    routeVolumes();

    const result = await runToolContract(iaGetText, { identifier: STRABO, max_chars: 10 });

    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(result.structuredContent).toMatchObject({ source_file: volumeNames[0] });
    expect(notice).toContain('This item has 8 readable text files');
    expect(notice).toContain('ia_get_item with format "DjVuTXT" lists them');
    expect(contentText(result)).toContain(notice);
  });

  it('adds no file-count notice for an item with one text file', async () => {
    routeMetadata(MANIFEST);
    routeDownload(() => new Response('Chapter one.'));

    const result = await runToolContract(iaGetText, { identifier: ID });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it.each([
    [
      'an OCR search-text archive',
      'Strabo 02 Geography 3-5_hocr_searchtext.txt.gz',
      'has format "OCR Search Text"',
    ],
    ['a name the manifest lacks', 'missing_djvu.txt', 'lists no file named "missing_djvu.txt"'],
  ])(
    'answers %s as invalid_file on both surfaces, with no download',
    async (_label, file, message) => {
      routeStrabo();
      routeVolumes();

      const result = await runToolContract(iaGetText, { identifier: STRABO, file });

      const recovery = hint(iaGetText.errors, 'invalid_file');
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining(message),
          data: { reason: 'invalid_file', file, recovery: { hint: recovery } },
        },
      });
      expect(contentText(result)).toContain(`Recovery: ${recovery}`);
      expect(calls(isMetadata)).toHaveLength(1);
      expect(calls(isDownload)).toHaveLength(0);
    },
  );

  it('answers an item whose only .txt files are Metadata sidecars as no_text_file, with no download', async () => {
    routeMetadata(() =>
      Response.json({
        result: [
          { name: 'gov.uscourts.mieb.653252.11.0.pdf', format: 'Text PDF' },
          { name: 'gov.uscourts.mieb.653252.11.0.pdf_meta.txt', format: 'Metadata', size: '834' },
          { name: 'gov.uscourts.mieb.653252.docket.xml', format: 'Metadata' },
        ],
      }),
    );

    const result = await runToolContract(iaGetText, { identifier: 'gov.uscourts.mieb.653252' });

    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_text_file' } },
    });
    expect(contentText(result)).toContain(hint(iaGetText.errors, 'no_text_file'));
    expect(calls(isDownload)).toHaveLength(0);
  });

  describe('SubRip and WebVTT caption files (#139)', () => {
    const DOCTORIN = 'Doctorin1946';
    const SRT_FILE = 'Doctorin1946.asr.srt';
    const VTT_FILE = 'Doctorin1946.asr.vtt';
    const SRT_BODY = [
      '1',
      '00:00:01,68 --> 00:00:02,48',
      'When',
      '',
      '15',
      '00:02:21,30 --> 00:02:27,44',
      "This is the story of Canada's brand of",
      'empty tennis Randall is more than a mere',
      '',
      '16',
      '00:02:27,44 --> 00:02:28,48',
      'character a picture.',
      '',
      '17',
      '00:02:29,47 --> 00:02:34,79',
      'He is the personification of the spirit',
      'the ideals the disappointment the',
      '',
    ].join('\n');
    const VTT_BODY = [
      'WEBVTT',
      '',
      '00:00:01.680 --> 00:00:02.480',
      'When',
      '',
      '00:02:29.470 --> 00:02:34.790',
      'He is the personification of the spirit',
      'the ideals the disappointment the',
      '',
    ].join('\n');

    const doctorinFiles = [
      { name: 'Doctorin1946.asr.js', format: 'Unknown', size: '138206' },
      { name: SRT_FILE, format: 'SubRip', size: String(SRT_BODY.length), md5: 'srt-md5' },
      {
        name: VTT_FILE,
        format: 'Web Video Text Tracks',
        size: String(VTT_BODY.length),
        md5: 'vtt-md5',
      },
      {
        name: 'Doctorin1946_intermediate_asr.json',
        format: 'Intermediate ASR JSON',
        size: '20512',
      },
      { name: 'Doctorin1946_whisper_asr.json', format: 'Whisper ASR JSON', size: '292952' },
      { name: 'Doctorin1946_meta.xml', format: 'Metadata', size: '1685' },
    ];

    const routeDoctorin = () => {
      routeMetadata((request) =>
        request.url.endsWith('/files')
          ? Response.json({ result: doctorinFiles })
          : Response.json({
              metadata: { identifier: DOCTORIN, title: 'Doctorin 1946', mediatype: 'movies' },
              server: 'ia800100.us.archive.org',
              dir: `/1/items/${DOCTORIN}`,
              files: doctorinFiles,
            }),
      );
      routeDownload((request) => {
        const name = decodeURIComponent(request.url.slice(request.url.lastIndexOf('/') + 1));
        const body = name === VTT_FILE ? VTT_BODY : SRT_BODY;
        const bytes = new TextEncoder().encode(body);
        const start = Number(request.headers.get('range')?.slice(6, -1) ?? 0);
        return new Response(bytes.subarray(start), {
          status: start > 0 ? 206 : 200,
          headers: {
            'content-type': 'text/plain;charset=UTF-8',
            etag: `"${name}"`,
            'content-length': String(bytes.length - start),
            ...(start > 0 && {
              'content-range': `bytes ${start}-${bytes.length - 1}/${bytes.length}`,
            }),
          },
        });
      });
    };

    it('defaults to SubRip on Doctorin1946, preserves cues verbatim, and emits multi-file notice on both surfaces', async () => {
      routeDoctorin();

      const result = await runToolContract(iaGetText, { identifier: DOCTORIN });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        source_file: SRT_FILE,
        source_file_bytes: SRT_BODY.length,
        text: SRT_BODY,
        has_more: false,
      });
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toBe(
        'This item has 2 readable text files; this page is from the default one, source_file. ia_get_item with format "SubRip" or "Web Video Text Tracks" lists them. Pass another one\'s name as file to read it.',
      );
      expect(contentText(result)).toContain('00:00:01,68 --> 00:00:02,48');
      expect(contentText(result)).toContain(notice);
      expect(calls(isMetadata)).toHaveLength(1);
      expect(calls(isDownload)).toHaveLength(1);
    });

    it('reads explicit WebVTT, pages with continuation and char_offset, and searches with find across both formats', async () => {
      routeDoctorin();
      const run = session();

      // Explicit WebVTT read + find inside a cue
      const vttResult = await run({
        identifier: DOCTORIN,
        file: VTT_FILE,
        find: 'personification of the spirit',
      });
      expect(vttResult.isError).toBeFalsy();
      const expectedVttOffset = VTT_BODY.indexOf('personification of the spirit');
      expect(vttResult.structuredContent).toMatchObject({
        source_file: VTT_FILE,
        char_offset: expectedVttOffset,
        match_offset: expectedVttOffset,
        text: VTT_BODY.slice(expectedVttOffset),
      });
      expect(vttResult.structuredContent).not.toHaveProperty('notice');

      // Continuation paging over SubRip
      const page1 = await run({ identifier: DOCTORIN, file: SRT_FILE, max_chars: 40 });
      const token = (page1.structuredContent as { next_continuation: string }).next_continuation;
      const page2 = await run({ identifier: DOCTORIN, continuation: token, max_chars: 40 });
      expect(page1.structuredContent).toMatchObject({
        source_file: SRT_FILE,
        text: SRT_BODY.slice(0, 40),
        has_more: true,
      });
      expect(page2.structuredContent).toMatchObject({
        source_file: SRT_FILE,
        char_offset: 40,
        text: SRT_BODY.slice(40, 80),
      });

      // find hits inside a SubRip cue, misses across cue timestamp boundary
      const srtHit = await run({
        identifier: DOCTORIN,
        file: SRT_FILE,
        find: 'personification of the spirit',
      });
      const expectedSrtOffset = SRT_BODY.indexOf('personification of the spirit');
      expect(srtHit.structuredContent).toMatchObject({
        source_file: SRT_FILE,
        char_offset: expectedSrtOffset,
        match_offset: expectedSrtOffset,
      });

      const srtCrossCue = await run({
        identifier: DOCTORIN,
        file: SRT_FILE,
        find: 'more than a mere character a picture',
      });
      expect(srtCrossCue.structuredContent).toMatchObject({
        source_file: SRT_FILE,
        text: '',
        has_more: false,
      });
      expect(srtCrossCue.structuredContent).not.toHaveProperty('match_offset');
      expect((srtCrossCue.structuredContent as { notice?: string }).notice).toContain(
        `No match for find in "${SRT_FILE}"`,
      );

      // Past-end char_offset returns empty text with length notice
      const pastEnd = await run({
        identifier: DOCTORIN,
        file: SRT_FILE,
        char_offset: SRT_BODY.length + 10,
      });
      expect(pastEnd.structuredContent).toMatchObject({
        source_file: SRT_FILE,
        text: '',
        has_more: false,
      });
      expect((pastEnd.structuredContent as { notice?: string }).notice).toContain(
        `(${SRT_BODY.length} characters)`,
      );
    });

    it('picks the first WebVTT file on a VTT-only multi-language item and names Web Video Text Tracks in notice', async () => {
      const id = 'County_of_Santa_Clara_Public_Health_-_Livin_through_COVID-19_-_July_24_2020';
      const enVtt = `${id}.en.vtt`;
      const esVtt = `${id}.es.vtt`;
      routeMetadata(() =>
        Response.json({
          result: [
            { name: `${id}.HD.mov`, format: 'h.264 HD', size: '205595065' },
            { name: enVtt, format: 'Web Video Text Tracks', size: '259817' },
            { name: esVtt, format: 'Web Video Text Tracks', size: '41247' },
          ],
        }),
      );
      routeDownload(() => new Response('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nWelcome\n'));

      const result = await runToolContract(iaGetText, { identifier: id });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        source_file: enVtt,
        source_file_bytes: 259817,
      });
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('This item has 2 readable text files');
      expect(notice).toContain('ia_get_item with format "Web Video Text Tracks" lists them.');
      expect(contentText(result)).toContain(notice);
    });

    it('keeps Closed Caption Text .txt ahead of earlier SubRip .srt in broadcast manifests', async () => {
      const id = 'DW_20220227_033000_REV_-_The_Global_Auto_and_Mobility_Show';
      routeMetadata(() =>
        Response.json({
          result: [
            { name: `${id}.asr.js`, format: 'ASR', size: '551679' },
            { name: `${id}.asr.srt`, format: 'SubRip', size: '34920' },
            { name: `${id}.asr.txt`, format: 'Closed Caption Text', size: '28241' },
            { name: `${id}.asr.vtt`, format: 'Web Video Text Tracks', size: '35682' },
          ],
        }),
      );
      routeDownload(() => new Response('Broadcast transcript text.'));

      const result = await runToolContract(iaGetText, { identifier: id });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        source_file: `${id}.asr.txt`,
        text: 'Broadcast transcript text.',
      });
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('This item has 3 readable text files');
      expect(notice).toContain(
        'ia_get_item with format "SubRip", "Closed Caption Text", or "Web Video Text Tracks" lists them.',
      );
    });

    it('rejects Metadata-format .srt/.vtt sidecars as no_text_file and invalid_file with zero downloads', async () => {
      routeMetadata(() =>
        Response.json({
          result: [
            { name: 'clip.mp4', format: 'h.264' },
            { name: 'clip.srt', format: 'Metadata', size: '120' },
            { name: 'clip.vtt', format: 'Metadata', size: '140' },
          ],
        }),
      );

      const defaultRes = await runToolContract(iaGetText, { identifier: 'meta-captions' });
      expect(defaultRes.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_text_file' } },
      });

      const explicitRes = await runToolContract(iaGetText, {
        identifier: 'meta-captions',
        file: 'clip.srt',
      });
      const recovery = hint(iaGetText.errors, 'invalid_file');
      expect(explicitRes.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_file', file: 'clip.srt', recovery: { hint: recovery } },
        },
      });
      expect(contentText(explicitRes)).toContain(`Recovery: ${recovery}`);
      expect(calls(isDownload)).toHaveLength(0);
    });

    it.each([SRT_FILE, VTT_FILE])(
      'rejects leaf mode on %s as invalid_file on both surfaces with zero downloads',
      async (file) => {
        routeDoctorin();

        const result = await runToolContract(iaGetText, {
          identifier: DOCTORIN,
          file,
          leaf: 0,
        });

        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            data: { reason: 'invalid_file' },
          },
        });
        expect(contentText(result)).toContain('DjVuTXT');
        expect(calls(isDownload)).toHaveLength(0);
      },
    );
  });
});

describe('archive.org item URLs as identifiers', () => {
  it.each([
    'https://archive.org/details/prideprejudice00aust',
    'archive.org/details/prideprejudice00aust/page/n5/mode/2up',
    'www.archive.org/embed/prideprejudice00aust',
    'https://archive.org/stream/prideprejudice00aust/prideprejudice00aust_djvu.txt',
  ])('ia_get_item reads %s as prideprejudice00aust', async (identifier) => {
    routeMetadata(() =>
      Response.json({ metadata: { title: 'Pride and Prejudice' }, files: [{ name: 'a.txt' }] }),
    );

    const result = await runToolContract(iaGetItem, { identifier });

    expect(result.structuredContent).toMatchObject({ identifier: 'prideprejudice00aust' });
    expect(contentText(result)).toContain('**Identifier:** prideprejudice00aust');
    expect(calls(isMetadata).map(({ request }) => request.url)).toEqual([
      'https://archive.org/metadata/prideprejudice00aust',
    ]);
  });

  it.each([
    ['ia_get_item', iaGetItem, 'https://example.com/foo', 'invalid_identifier'],
    [
      'ia_get_item',
      iaGetItem,
      'https://web.archive.org/web/2020/https://example.com/',
      'ia_get_snapshot',
    ],
    ['ia_get_text', iaGetText, 'https://example.com/foo', 'invalid_identifier'],
    [
      'ia_get_text',
      iaGetText,
      'https://web.archive.org/web/2020/https://example.com/',
      'ia_get_snapshot',
    ],
  ] as const)(
    '%s answers %s as invalid_identifier before any request',
    async (_name, definition, identifier, term) => {
      http.route({ match: () => true, respond: () => new Response('unexpected request') });

      const result = await runToolContract(definition, { identifier });

      expect(errorOf(result)).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_identifier' },
      });
      expect(contentText(result)).toContain(term);
      expect(http.calls).toHaveLength(0);
    },
  );
});

describe('ia_get_text reads the item file list, never the whole record (#73)', () => {
  it.each([{}, { file: 'absent.txt' }])(
    'cannot establish absence from a partial file list for %j',
    async (input) => {
      routeMetadata(() => Response.json({ result: [{ format: 'DjVuTXT' }] }));
      const result = await session()(input);
      expectUnavailable(result, hint(iaGetText.errors, 'archive_unavailable'));
      expect(contentText(result)).toContain('incomplete');
      expect(http.calls.map(({ request }) => request.url)).toEqual([FILE_LIST_URL]);
    },
  );

  it('still reads a named file from an incomplete list and rejects a listed PDF', async () => {
    routeMetadata(() =>
      Response.json({ result: [null, { name: FILE }, { name: 'scan.pdf', format: 'PDF' }] }),
    );
    routeDownload(() => new Response('still here'));
    const run = session();
    expect((await run({ file: FILE })).structuredContent).toMatchObject({ text: 'still here' });
    expect(errorOf(await run({ file: 'scan.pdf' })).data.reason).toBe('invalid_file');
    expect(calls(isDownload)).toHaveLength(1);
    expect(calls(isMetadata).map(({ request }) => request.url)).toEqual([
      FILE_LIST_URL,
      FILE_LIST_URL,
    ]);
  });

  const MICRO = 'micro_IA40244325_0031';
  const MICRO_FILES_URL = `https://archive.org/metadata/${MICRO}/files`;
  const MICRO_TEXT = `${MICRO}_djvu.txt`;
  const text = 'THE TIMES, LONDON. Parliamentary intelligence, 1 March.';
  const bytes = new TextEncoder().encode(text);
  const etag = '"micro"';

  /** Entries of the item's file list as the Metadata API sends them; no route serves its whole record. */
  const routeMicro = () => {
    http.route({
      match: (r) => r.url === MICRO_FILES_URL,
      respond: () =>
        Response.json({
          result: [
            {
              name: `${MICRO}.pdf`,
              format: 'Text PDF',
              size: '3314364622',
              md5: '7d8aa30a5246bfa352fe8453e615a1fa',
            },
            {
              name: MICRO_TEXT,
              format: 'DjVuTXT',
              size: '62740068',
              md5: '2a409e2bd399ab8846859b780eb42828',
            },
            {
              name: `${MICRO}_files.xml`,
              format: 'Metadata',
              md5: '53ab4377ca648cc2158c5db90bd0ccf0',
            },
            {
              name: `${MICRO}_hocr_searchtext.txt.gz`,
              format: 'OCR Search Text',
              size: '27956772',
              md5: '492a30efc49df36dcc44223a46db0fa2',
            },
            {
              name: `${MICRO}_meta.xml`,
              format: 'Metadata',
              size: '2178',
              md5: '84d5e0ed70f19c826cca3c7c8d73db59',
            },
          ],
        }),
    });
    routeDownload((request) => {
      const start = Number(request.headers.get('range')?.slice(6, -1) ?? 0);
      return new Response(bytes.subarray(start), {
        status: start > 0 ? 206 : 200,
        headers: {
          etag,
          'content-length': String(bytes.length - start),
          ...(start > 0 && {
            'content-range': `bytes ${start}-${bytes.length - 1}/${bytes.length}`,
          }),
        },
      });
    });
  };

  it('requests the file list for a first page and for its continuation, on both surfaces', async () => {
    routeMicro();
    const run = session();

    // Pages of 12 characters begin and end on a letter, which content[] renders as sent.
    const first = await run({ identifier: MICRO, max_chars: 12 });
    const token = (first.structuredContent as { next_continuation: string }).next_continuation;
    const second = await run({ identifier: MICRO, continuation: token, max_chars: 12 });

    expect(first.structuredContent).toMatchObject({
      text: 'THE TIMES, L',
      has_more: true,
      source_file: MICRO_TEXT,
      source_file_bytes: 62_740_068,
    });
    expect(contentText(first)).toContain('THE TIMES, L');
    expect(contentText(first)).toContain(token);
    expect(second.structuredContent).toMatchObject({
      text: 'ONDON. Parli',
      char_offset: 12,
      source_file: MICRO_TEXT,
    });
    expect(contentText(second)).toContain('ONDON. Parli');
    expect(calls(isMetadata).map(({ request }) => request.url)).toEqual([
      MICRO_FILES_URL,
      MICRO_FILES_URL,
    ]);
    expect(calls(isDownload)[1]?.request.headers.get('range')).toBe('bytes=12-');
  });

  it.each([
    ['an unknown item', { error: `Couldn't locate item '${ID}'` }],
    ['a dark item', { error: `Couldn't get 'files' for item ${ID}` }],
    ['an item named files', {}],
    ['a result that is not a list', { result: 27 }],
  ])(
    'answers the file list of %s as item_not_found on both surfaces, after one request and no download',
    async (_label, body) => {
      routeMetadata(() => Response.json(body));

      const { result } = await runTimed(() => getText());

      const message = `Item "${ID}" not found in the Internet Archive, or it is dark (restricted).`;
      const recovery = hint(iaGetText.errors, 'item_not_found');
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message,
          data: { reason: 'item_not_found', identifier: ID, recovery: { hint: recovery } },
        },
      });
      expect(contentText(result)).toContain(message);
      expect(contentText(result)).toContain(`Recovery: ${recovery}`);
      expect(JSON.stringify(result.structuredContent)).not.toContain("Couldn't");
      expect(calls(isMetadata).map(({ request }) => request.url)).toEqual([FILE_LIST_URL]);
      expect(calls(isDownload)).toHaveLength(0);
    },
  );

  it('answers an empty file list as no_text_file on both surfaces, with no download', async () => {
    routeMetadata(() => Response.json({ result: [] }));

    const { result } = await runTimed(() => getText());

    const recovery = hint(iaGetText.errors, 'no_text_file');
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'no_text_file', recovery: { hint: recovery } },
      },
    });
    expect(contentText(result)).toContain(`Recovery: ${recovery}`);
    expect(calls(isMetadata).map(({ request }) => request.url)).toEqual([FILE_LIST_URL]);
    expect(calls(isDownload)).toHaveLength(0);
  });
});

describe.each(['.', '..'])('a bare %s names no item', (identifier) => {
  const message = `Item "${identifier}" not found in the Internet Archive.`;

  beforeEach(() => {
    http.route({ match: () => true, respond: () => new Response('unexpected request') });
  });

  it.each([
    ['ia_get_item', iaGetItem],
    ['ia_get_text', iaGetText],
  ] as const)(
    '%s answers it as item_not_found on both surfaces, before any request',
    async (_name, def) => {
      const { result } = await runTimed(() => runToolContract(def, { identifier }));

      const recovery = hint(def.errors, 'item_not_found');
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message,
          data: { reason: 'item_not_found', identifier, recovery: { hint: recovery } },
        },
      });
      expect(contentText(result)).toContain(`Recovery: ${recovery}`);
      expect(http.calls).toHaveLength(0);
    },
  );

  it('ia://item answers it as item_not_found, before any request', async () => {
    vi.useFakeTimers();
    const pending = Promise.resolve(
      iaItemResource.handler(
        itemParams.parse({ identifier }),
        createMockContext({ errors: iaItemResource.errors }),
      ),
    ).catch((e: unknown) => e);
    await vi.runAllTimersAsync();

    expect(await pending).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message,
      data: {
        reason: 'item_not_found',
        identifier,
        recovery: { hint: hint(iaItemResource.errors, 'item_not_found') },
      },
    });
    expect(http.calls).toHaveLength(0);
  });
});

describe('an item URL whose identifier resolves to no item', () => {
  // archive.org decodes the %2F an encoded "/" becomes and resolves "." and "..": "../" reads its home page.
  it.each([
    ['https://archive.org/details/..%2F', '../'],
    ['https://archive.org/details/a%2F..', 'a/..'],
    // An empty segment names nothing: "a/../" and "./" resolve to the root, as "/metadata/" would.
    ['https://archive.org/details/a%2F..%2F', 'a/../'],
    ['https://archive.org/details/.%2F', './'],
    // A ".." above the root names no item; archive.org would resolve "../a" to "/a", off the API.
    ['https://archive.org/details/..%2Fa', '../a'],
    ['https://archive.org/details/a%2F..%2F..', 'a/../..'],
    ['https://archive.org/details/.%2F.', './.'],
  ])('%s is item_not_found on both tools, before any request', async (url, identifier) => {
    http.route({ match: () => true, respond: () => new Response('unexpected request') });

    for (const def of [iaGetItem, iaGetText]) {
      const { result } = await runTimed(() => runToolContract(def, { identifier: url }));

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message: `Item "${identifier}" not found in the Internet Archive.`,
          data: { reason: 'item_not_found', identifier },
        },
      });
    }
    expect(http.calls).toHaveLength(0);
  });

  it('still reads an identifier whose dot segments resolve to an item', async () => {
    routeMetadata(MANIFEST);

    const { result } = await runTimed(() =>
      runToolContract(iaGetItem, { identifier: 'https://archive.org/details/.%2Fa-volume' }),
    );

    expect(result.isError).toBeFalsy();
    expect(calls(isMetadata).map(({ request }) => request.url)).toEqual([
      'https://archive.org/metadata/.%2Fa-volume',
    ]);
  });

  it('ia_get_item reads a/../b, whose .. resolves to an item, as sent', async () => {
    routeMetadata(MANIFEST);

    const { result } = await runTimed(() =>
      runToolContract(iaGetItem, { identifier: 'https://archive.org/details/a%2F..%2Fb' }),
    );

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ identifier: 'a/../b', title: 'A Volume' });
    expect(calls(isMetadata).map(({ request }) => request.url)).toEqual([
      'https://archive.org/metadata/a%2F..%2Fb',
    ]);
  });

  it('ia_get_text reads ./a-volume, whose . resolves to an item, from its file list', async () => {
    routeMetadata(() =>
      Response.json({ result: [{ name: FILE, format: 'DjVuTXT', size: '119000000' }] }),
    );
    routeDownload(() => new Response('Chapter one. It was a dark night.'));

    const { result } = await runTimed(() =>
      runToolContract(iaGetText, {
        identifier: 'https://archive.org/details/.%2Fa-volume',
        max_chars: 11,
      }),
    );

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ text: 'Chapter one', source_file: FILE });
    expect(calls(isMetadata).map(({ request }) => request.url)).toEqual([
      'https://archive.org/metadata/.%2Fa-volume/files',
    ]);
    expect(calls(isDownload).map(({ request }) => request.url)).toEqual([
      `https://archive.org/download/.%2Fa-volume/${FILE}`,
    ]);
  });
});
