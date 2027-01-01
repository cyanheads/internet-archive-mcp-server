/**
 * @fileoverview Tool for retrieving readable text or caption content from an Internet Archive item.
 * @module mcp-server/tools/definitions/ia-get-text
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  getArchiveMetadataService,
  type TextFileSummary,
} from '@/services/archive-metadata/archive-metadata-service.js';
import { requireItemReference } from '@/services/archive-metadata/item-reference.js';
import { startCallDeadline } from '@/services/call-deadline.js';
import { compilePhrase } from '@/services/phrase-matcher.js';

/** Quoted values as an "or" list: `"a"`, `"a" or "b"`, `"a", "b", or "c"`. */
const orList = (values: string[]): string => {
  const quoted = values.map((v) => `"${v}"`);
  return quoted.length <= 2
    ? quoted.join(' or ')
    : `${quoted.slice(0, -1).join(', ')}, or ${quoted.at(-1)}`;
};

/** How many readable text files the default pick chose among, and how to list and read the rest. */
const textFilesNotice = ({ count, formats, unformatted }: TextFileSummary): string => {
  const lists =
    formats.length === 0
      ? 'The unfiltered ia_get_item manifest lists them'
      : `ia_get_item with format ${orList(formats)} lists them${unformatted > 0 ? `, except ${unformatted} with no format, listed only in the unfiltered manifest` : ''}`;
  return `This item has ${count} readable text files; this page is from the default one, source_file. ${lists}. Pass another one's name as file to read it.`;
};

export const iaGetText = tool('ia_get_text', {
  title: 'Get Internet Archive Item Text',
  description:
    'Retrieve readable OCR DjVuTXT, plain text, or SubRip/WebVTT caption files from an Internet Archive item, including public-domain books, documents, scanned periodicals, and audio/video transcripts. For one scan, pass leaf from ia_search_inside and its source_file as file. Otherwise read one text or caption file: the one file names, or by default the first DjVuTXT file (else Text, Plain Text, another .txt file, SubRip/.srt, or Web Video Text Tracks/.vtt). Caption files are returned verbatim with cue numbers and timestamps. An item can hold several, such as one per volume or language; a notice then gives the count. Set max_chars for page size, then pass next_continuation as continuation with the same identifier and omit char_offset. Direct char_offset access remains available. To jump to a passage, pass find with a phrase: the page starts at its first match at or after char_offset or the continuation\'s position, and match_offset reports where; that page\'s next_continuation, passed back with the same find, searches on from the page\'s end. To list an item\'s readable files by format, call ia_get_item with format "DjVuTXT", "SubRip", or "Web Video Text Tracks". For a scan page to cite, use ia_search_inside.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    identifier: z
      .string()
      .trim()
      .min(1, 'Must not be blank — provide an item identifier from ia_search_items.')
      .describe(
        'Use a case-sensitive identifier from ia_search_items such as "prideprejudice00aust" or an item URL such as https://archive.org/details/prideprejudice00aust (also download, stream, metadata or embed). A download, stream or storage URL can supply the filename when file is omitted. If the item is missing, a unique case variant is reported with its stored spelling in notice. The recovery hint lists multiple matches.',
      ),
    max_chars: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        'Characters per page. Defaults to the server maximum (normally 50,000). Larger values are capped with a notice. Use a smaller value for shorter excerpts.',
      ),
    char_offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "Character offset to start reading from (default 0); with find, where the search starts. With leaf, offsets count from the start of that scan. For sequential file pages use next_continuation as continuation instead. Omit char_offset when using continuation. Without find, an offset above 0 at or past the end of the file returns empty text and a notice giving the file's length in characters.",
      ),
    leaf: z
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Scan leaf from ia_search_inside. Reads one page of DjVu XML OCR for the selected DjVuTXT volume (default first). Omit find and continuation. Page within this leaf by adding max_chars to char_offset while has_more is true.',
      ),
    continuation: z
      .string()
      .trim()
      .optional()
      .describe(
        'Opaque next_continuation from the previous page. Omit char_offset when using it; blank is omitted.',
      ),
    file: z
      .string()
      .optional()
      .describe(
        'Text or caption filename from ia_get_item, e.g. "Strabo 02 Geography 3-5_djvu.txt" or "Doctorin1946.asr.srt". An exact name wins. Otherwise a unique Unicode NFC match uses the stored spelling. Case and accents matter. Use format DjVuTXT, Text, Plain Text, SubRip, or Web Video Text Tracks, or a .txt, .srt, or .vtt name whose format is not Metadata. Omit to read the first DjVuTXT file, else Text, Plain Text, another .txt file, SubRip or .srt, or Web Video Text Tracks or .vtt. With continuation, omit it or name the same file. Blank is omitted.',
      ),
    find: z
      .string()
      .max(500)
      .trim()
      .optional()
      .describe(
        "A literal phrase of at most 500 characters to find in the file read; the page then starts at its first match at or after char_offset or the continuation's position. Letters match regardless of case, one character to one (ß never matches ss); a whitespace run in the phrase matches any whitespace run in the text, line breaks included; straight and curly single quotes and modifier apostrophe (' \u{2018} \u{2019} \u{201a} \u{201b} \u{02bc}), straight and curly double quotes (\" \u{201c} \u{201d} \u{201e} \u{201f}), and dashes and minus (- \u{2010} \u{2011} \u{2012} \u{2013} \u{2014} \u{2015} \u{2212}: hyphen-minus, hyphen, non-breaking hyphen, figure dash, en dash, em dash, horizontal bar, minus) match one another within each group, one character to one (returned text is unchanged); every other character (including primes, backtick, guillemets, fullwidth quotes, and accents) matches itself. OCR misreads, words hyphenated across line ends, and cue numbers or timestamps between caption cues break a phrase, so prefer a short, distinctive one. Blank is omitted.",
      ),
  }),

  output: z.object({
    leaf: z.number().optional().describe('Verified scan leaf in the selected volume.'),
    printed_page: z.string().optional().describe('Printed page label when mapped to the scan.'),
    reader_url: z.string().optional().describe('BookReader URL for the requested scan.'),
    next_continuation: z
      .string()
      .optional()
      .describe(
        'Opaque next-page token; use as continuation with the same identifier and omit char_offset. Expires after one hour.',
      ),
    text: z.string().describe('The text slice starting at char_offset up to max_chars characters.'),
    char_offset: z
      .number()
      .describe(
        'Character offset used for this response: with find, where its first match begins (equal to match_offset), or where the search started when nothing matched.',
      ),
    match_offset: z
      .number()
      .optional()
      .describe(
        'With find, the character offset where its first match begins, equal to char_offset. Omitted when find matched nothing or was not given.',
      ),
    max_chars: z
      .number()
      .describe(
        'Maximum characters this response could hold — the requested max_chars, or the server maximum when the request exceeded it.',
      ),
    has_more: z
      .boolean()
      .describe(
        'True when there is more text beyond this slice. Use next_continuation, or add max_chars to char_offset if no token is available.',
      ),
    source_file: z
      .string()
      .describe(
        'Text filename. With leaf, reuse this DjVuTXT filename as file to select the same volume.',
      ),
    source_file_bytes: z
      .number()
      .optional()
      .describe(
        'Size of the source text file in bytes, from the item manifest — a byte count, not a character count (non-ASCII text takes several bytes per character). Omitted with leaf or when the manifest lists no size.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Explains a correction to the identifier’s letter case, a max_chars cap, volume selection, a past-end offset, a find miss or how to continue with char_offset when a continuation is unavailable.',
      ),
  },

  enrichmentTrailer: {
    notice: { render: (value) => escapeMarkdownInline(String(value)) },
  },

  errors: [
    {
      reason: 'incompatible_leaf',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A leaf was supplied with find or continuation.',
      recovery: 'Omit find and continuation to read one leaf, or omit leaf to read the file.',
    },
    {
      reason: 'leaf_unavailable',
      code: JsonRpcErrorCode.NotFound,
      when: 'The volume does not map this leaf or BookReader returned no verifiable scan.',
      recovery:
        'Check the leaf and DjVuTXT filename with ia_search_inside, or omit leaf to read the text file.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_continuation',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A continuation is unknown, expired, belongs to another item, or its file changed or no longer matches the supplied name unambiguously.',
      recovery:
        'Omit continuation and restart with char_offset 0, or use the offset named in the error.',
      thrownBy: 'service',
    },
    {
      reason: 'range_unavailable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The download ignored or returned an invalid conditional byte range.',
      recovery: 'Omit continuation and retry with the char_offset named in the error.',
      thrownBy: 'service',
    },
    {
      reason: 'ambiguous_pagination',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Both a nonblank continuation and char_offset were supplied.',
      recovery: 'Supply continuation alone, or omit continuation and provide char_offset.',
    },
    {
      reason: 'find_incomplete',
      code: JsonRpcErrorCode.Timeout,
      when: "With find, the search stopped before the download's request timeout or the call deadline would have cut it off, once past its start, or at a later char_offset it reached with a continuation stored there; or the first match was found past a whitespace run longer than the text one call holds, so the call names the match's char_offset instead of returning its page.",
      recovery:
        'Call again with the same find and the continuation the error names. With no continuation, pass the char_offset it names: that call reads the file from its first byte, so after a stop it searches further only if the download runs faster.',
      thrownBy: 'service',
    },
    {
      reason: 'item_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The identifier does not exist in the Internet Archive.',
      recovery:
        'Verify the identifier using ia_search_items or check the Internet Archive website.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_identifier',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'identifier holds "/" or ":" but is not an archive.org item URL: a URL on another site, a Wayback Machine capture, or an archive.org page that names no item.',
      recovery:
        'Pass a bare identifier from ia_search_items, such as "prideprejudice00aust", or an archive.org item URL that names one, such as https://archive.org/details/prideprejudice00aust or its download, stream, metadata, or embed form.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_file',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The supplied or URL-derived filename is missing from the manifest, ambiguous after Unicode normalization, or not readable text or captions (leaf requires DjVuTXT).',
      recovery:
        'Pass a file name ia_get_item lists with format DjVuTXT, Text, Plain Text, SubRip, or Web Video Text Tracks, or a .txt, .srt, or .vtt file whose format is not Metadata, or omit file for the default readable file; download any other format from its download_url.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'no_text_file',
      code: JsonRpcErrorCode.NotFound,
      when: 'A leaf read lacks a DjVuTXT volume or its DjVu XML, or a file read has no readable text file: no DjVuTXT, Text, Plain Text, SubRip, or Web Video Text Tracks file, and no .txt, .srt, or .vtt file other than Metadata sidecars.',
      recovery:
        'Use ia_get_item to review the file manifest and find an alternative format for download.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'download_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      when: 'The Archive denied access to the download or scan with HTTP 401 or 403.',
      recovery:
        'Check access on the Archive website or choose a public volume. For a restricted collection, try ia_search_full_text with the bare item identifier, e.g. identifier:"polksseattleking0000vari" AND "Fremont Seattle Public Library"~5. Proximity allows gaps and reordering. Indexed volumes may yield short snippets without scan numbers. Hits, full text and complete coverage are not guaranteed.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'archive_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The Archive timed out, was unreachable, rate-limited or refused the read, or returned an error or unusable metadata. The manifest may be too incomplete to identify a text file, or a find search may have made no progress within the call deadline (normally 55 s).',
      recovery:
        'The Internet Archive is temporarily unavailable or overloaded; retry in a few minutes. When the message names the download as timed out or cut off by the call deadline, a retry can stall the same way; the download_url ia_get_item lists for the file serves it whole.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const deadline = startCallDeadline(ctx.signal);
    const svc = getArchiveMetadataService();
    // Read before a continuation's identifier is compared, so a URL matches the bare identifier.
    const item = requireItemReference(input.identifier, ctx);
    const ceiling = getServerConfig().maxSnapshotChars;
    // The page size is what bounds a call's memory and upstream read, so it never exceeds the ceiling.
    const maxChars = Math.min(input.max_chars ?? ceiling, ceiling);
    const continuation = input.continuation || undefined;
    if (continuation && input.char_offset !== undefined) throw ctx.fail('ambiguous_pagination');
    const charOffset = input.char_offset ?? 0;
    const file = input.file?.trim() ? input.file : item.file;
    // The service's own test, not the schema's String#trim (which keeps U+0085): only White_Space is blank.
    const find = input.find !== undefined && compilePhrase(input.find) ? input.find : undefined;

    if (input.leaf !== undefined && (continuation || find)) throw ctx.fail('incompatible_leaf');
    const result = await svc.getTextContent(item.identifier, maxChars, charOffset, ctx, deadline, {
      ...(input.leaf !== undefined && { leaf: input.leaf }),
      continuation,
      file,
      find,
    });

    ctx.log.info('Text content retrieved', {
      identifier: result.identifier,
      sourceFile: result.sourceFile,
      sourceFileBytes: result.sourceFileBytes,
      sliceChars: result.text.length,
      hasMore: result.hasMore,
    });

    // One string: a later ctx.enrich.notice() call replaces an earlier one.
    const notices: string[] = [];
    if (result.identifier !== item.identifier) {
      notices.push(
        `No item is named "${item.identifier}"; identifiers are case-sensitive, so this read "${result.identifier}".`,
      );
    }
    if (find !== undefined && result.matchOffset === undefined) {
      notices.push(
        `No match for find in "${result.sourceFile}" from char_offset ${result.charOffset.toLocaleString('en-US')} to its end. Straight and curly quotes and dash variants match each other; other punctuation must match exactly. OCR misreads and words hyphenated across line ends break a phrase; a shorter or different phrase may still match.`,
      );
    }
    // totalChars comes only with a page read to the end without find; the empty page at 0 of an empty file needs no notice.
    if (
      result.totalChars !== undefined &&
      result.charOffset > 0 &&
      result.charOffset >= result.totalChars
    ) {
      const target = result.scan
        ? `leaf ${result.scan.leaf} of "${result.sourceFile}"`
        : `"${result.sourceFile}"`;
      notices.push(
        result.totalChars === 0
          ? `char_offset ${result.charOffset} is past the end of ${target}, which is empty.`
          : `char_offset ${result.charOffset} is at or past the end of ${target} (${result.totalChars} characters); use a char_offset below ${result.totalChars}.`,
      );
    }
    if (result.continuationNotice) notices.push(result.continuationNotice);
    // The clamp stops at the clamp: has_more, next_continuation, and the service's continuation notice say where to go next.
    if (input.max_chars !== undefined && input.max_chars > ceiling) {
      notices.push(
        `max_chars ${input.max_chars.toLocaleString('en-US')} is above this server's maximum of ${ceiling.toLocaleString('en-US')} characters per call, so this page holds up to ${ceiling.toLocaleString('en-US')}.`,
      );
    }
    if (result.textFiles) notices.push(textFilesNotice(result.textFiles));
    if (result.volumeCount !== undefined)
      notices.push(
        `This item lists ${result.volumeCount} DjVuTXT files. Only "${result.sourceFile}" was read. Use ia_get_item with format "DjVuTXT" to select another file.`,
      );
    if (notices.length) ctx.enrich.notice(notices.join(' '));

    return {
      text: result.text,
      char_offset: result.charOffset,
      ...(result.matchOffset !== undefined && { match_offset: result.matchOffset }),
      max_chars: maxChars,
      has_more: result.hasMore,
      source_file: result.sourceFile,
      ...result.scan,
      ...(result.nextContinuation && { next_continuation: result.nextContinuation }),
      ...(result.sourceFileBytes !== undefined && { source_file_bytes: result.sourceFileBytes }),
    };
  },

  format: (result) => {
    const nextOffset = result.char_offset + result.max_chars;
    const fileSize =
      result.source_file_bytes === undefined
        ? ''
        : ` | **File Size:** ${result.source_file_bytes.toLocaleString()} bytes`;
    const matchOffset =
      result.match_offset === undefined
        ? ''
        : ` | **Match Offset:** ${result.match_offset.toLocaleString()}`;
    const lines: string[] = [
      ...(result.next_continuation ? [`**Next continuation:** ${result.next_continuation}`] : []),
      `**Source:** ${escapeMarkdownInline(result.source_file)}${fileSize}`,
      ...(result.reader_url !== undefined && result.leaf !== undefined
        ? [
            `${markdownLink(`Leaf ${result.leaf}`, result.reader_url)}${result.printed_page ? ` · Printed page ${escapeMarkdownInline(result.printed_page)}` : ''}`,
          ]
        : []),
      `**Max Chars:** ${result.max_chars.toLocaleString()} | **Offset:** ${result.char_offset.toLocaleString()}${result.has_more ? ` — more follows (next offset: ${nextOffset.toLocaleString()})` : result.leaf !== undefined ? ' — end of scan' : ' — end of document'}${matchOffset}`,
      '',
      '---',
      '',
      escapeMarkdownInline(result.text),
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
