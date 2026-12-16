/**
 * @fileoverview Tool for retrieving metadata and a paged, format-filterable file manifest for an Archive item.
 * @module mcp-server/tools/definitions/ia-get-item
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { pageSizeInput } from '@/config/server-config.js';
import { pushItemHeading, pushLabelledField } from '@/mcp-server/tools/labelled-field.js';
import { pageSize } from '@/mcp-server/tools/page-size.js';
import {
  classifyMetadataFields,
  getArchiveMetadataService,
  normalizeMetadataFields,
} from '@/services/archive-metadata/archive-metadata-service.js';
import { requireItemReference } from '@/services/archive-metadata/item-reference.js';
import { startCallDeadline } from '@/services/call-deadline.js';

/** Files returned per call. A larger `max_files` is served at this cap. */
const MAX_FILES_CAP = 3_000;

/**
 * A license value as a link labelled with itself when it is an absolute http(s) URL, the one
 * form `markdownLink` links; any other value once as literal text, where `markdownLink` would
 * write it twice as `value (value)`.
 */
const urlLink = (url: string): string => {
  const protocol = /[\r\n]/.test(url) ? undefined : URL.parse(url)?.protocol;
  return protocol === 'http:' || protocol === 'https:'
    ? markdownLink(url, url)
    : escapeMarkdownInline(url);
};

export const iaGetItem = tool('ia_get_item', {
  title: 'Get Internet Archive Item',
  description:
    'Retrieve metadata and the file manifest for an Internet Archive item by identifier. Returns title, creator, description (as plain text), the publication date, when the item was made public and when it was added to the Archive, subjects, collections, license, rights, possible_copyright_status, language, publisher, contributor (such as the library holding a scanned book), ISBN, OCLC and LCCN numbers, ARK identifier, Open Library edition and work IDs, volume, the running time of an audio or video item, the page-image count of a text item, coverage (a place or period), source and notes (free text, as stored), the venue, lineage, taper, and transferer of a recording, whether the item is access-restricted, the last item update in UTC, other_fields (sorted names of additional readable metadata keys not mapped directly, fetchable via metadata_fields into other_metadata), num_reviews when readable user reviews exist, the file count, and a page of files, each with its format, size, file role (source), parent filename (original) when recorded, and direct download URL, and for an audio or video file the track title, track number, and duration it is catalogued with; a file marked private cannot be downloaded. Pages hold up to max_files files (default 50, at most 3,000 per call) starting at file_offset; set format to keep a single file type (e.g. "DjVuTXT", "Text PDF", "VBR MP3"). Set metadata_fields to retrieve specific unmapped keys from other_fields, and set max_reviews (default 0, uncapped) with review_offset to retrieve user reviews. The primary tool to act on a search result from ia_search_items. Use ia_get_text to retrieve the readable text of a text item.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    identifier: z
      .string()
      .trim()
      .min(1, 'Must not be blank — provide an item identifier from ia_search_items.')
      .describe(
        'Internet Archive item identifier, e.g. "prideprejudice00aust" (Pride and Prejudice), from ia_search_items results; or an archive.org item URL, such as https://archive.org/details/prideprejudice00aust or its download, stream, metadata, or embed form, read as the identifier it names. Identifiers are case-sensitive; when an item is not found and not dark, the server runs one lookup for an identifier differing only by letter case, reruns once if a single match exists (returning the stored identifier with a notice), or lists candidates in the error recovery hint when several match.',
      ),
    format: z
      .string()
      .optional()
      .describe(
        'Keep only files whose format equals this value, ignoring case — e.g. "DjVuTXT", "Text PDF", "VBR MP3". Applied before paging. Omit to list every format.',
      ),
    max_files: pageSizeInput(MAX_FILES_CAP)
      .default(50)
      .describe(
        'Maximum number of files to return (default 50). One call returns at most 3,000. By default a larger request is served at 3,000 with a notice. Follow file_offset when more files remain.',
      ),
    file_offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based position in the (format-filtered) file list to start from (default 0). To read the next page, add the number of files returned to the previous file_offset, or pass the file_offset the notice names.',
      ),
    metadata_fields: z
      .array(z.string().describe('Exact unmapped metadata key name from other_fields.'))
      .optional()
      .describe(
        'Additional metadata key names to return in other_metadata (typically chosen from other_fields). Entries are trimmed, blanks dropped, deduplicated preserving first-seen order, and matched with exact case. Regular fields and absent names are omitted from other_metadata and reported in notice.',
      ),
    max_reviews: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Maximum number of user reviews to return (default 0, omitting reviews because popular items can hold hundreds of kilobytes of review text). Uncapped per call. Follow review_offset when more reviews remain.',
      ),
    review_offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based position in the item’s review list to start from (default 0). Ignored with a notice when max_reviews is 0. Pass the review_offset the notice names to read the next page.',
      ),
  }),

  output: z.object({
    identifier: z.string().describe('The item identifier.'),
    title: z
      .union([
        z.string().describe('Single title.'),
        z.array(z.string().describe('Title value.')).describe('Multiple title values.'),
      ])
      .optional()
      .describe('Item title when provided; a few records carry a list, relayed as received.'),
    creator: z
      .union([
        z.string().describe('Single creator name.'),
        z.array(z.string().describe('Creator name.')).describe('Multiple creator names.'),
      ])
      .optional()
      .describe('Creator or author name(s) when provided.'),
    description: z
      .union([
        z.string().describe('Single description, as plain text.'),
        z
          .array(z.string().describe('Description, as plain text.'))
          .describe('Multiple descriptions, each as plain text.'),
      ])
      .optional()
      .describe(
        'Item description when provided, converted from the HTML the Archive stores to plain text: <br> and each paragraph, div, or list item start a new line, existing line breaks are kept, and a link reads as its label followed by its URL in parentheses.',
      ),
    mediatype: z
      .union([
        z.string().describe('Single media type.'),
        z.array(z.string().describe('Media type.')).describe('Multiple media types.'),
      ])
      .optional()
      .describe('Media type (texts, audio, movies, etc.); a list is relayed as received.'),
    date: z
      .union([
        z.string().describe('Single date.'),
        z.array(z.string().describe('Date value.')).describe('Multiple date values.'),
      ])
      .optional()
      .describe(
        'Publication date when provided; a few records carry a list, relayed as received. For when the item reached the Archive, see publicdate and addeddate.',
      ),
    publicdate: z
      .union([
        z.string().describe('Single public date.'),
        z.array(z.string().describe('Public date.')).describe('Multiple public dates.'),
      ])
      .optional()
      .describe(
        'When the item was made public on the Archive, as the Metadata API stores it: "YYYY-MM-DD HH:MM:SS" in UTC; a list is relayed as received. Nearly every item has it, dated or not.',
      ),
    addeddate: z
      .union([
        z.string().describe('Single added date.'),
        z.array(z.string().describe('Added date.')).describe('Multiple added dates.'),
      ])
      .optional()
      .describe(
        'When the item was added to the Archive, as the Metadata API stores it: "YYYY-MM-DD HH:MM:SS" in UTC, or on some records a bare "YYYY-MM-DD"; a list is relayed as received.',
      ),
    item_last_updated: z
      .string()
      .optional()
      .describe(
        'Last item update in ISO 8601 UTC. This timestamp alone cannot identify changed files. Compare md5 to check a specific file.',
      ),
    subject: z
      .union([
        z.string().describe('Single subject tag.'),
        z.array(z.string().describe('Subject tag.')).describe('Multiple subject tags.'),
      ])
      .optional()
      .describe('Subject or topic tag(s) when provided.'),
    collection: z
      .union([
        z.string().describe('Single collection identifier.'),
        z
          .array(z.string().describe('Collection identifier.'))
          .describe('Multiple collection identifiers.'),
      ])
      .optional()
      .describe('Collection(s) this item belongs to when provided.'),
    licenseurl: z
      .union([
        z.string().describe('Single license URL.'),
        z.array(z.string().describe('License URL.')).describe('Multiple license URLs.'),
      ])
      .optional()
      .describe('License URL when provided; a few records carry a list, relayed as received.'),
    rights: z
      .union([
        z.string().describe('Single rights statement.'),
        z.array(z.string().describe('Rights statement.')).describe('Multiple rights statements.'),
      ])
      .optional()
      .describe('Rights statement when provided; a few records carry a list, relayed as received.'),
    possible_copyright_status: z
      .union([
        z.string().describe('Single possible copyright status statement.'),
        z
          .array(z.string().describe('Possible copyright status statement.'))
          .describe('Multiple possible copyright status statements.'),
      ])
      .optional()
      .describe(
        'Possible copyright status from the Archive’s possible-copyright-status field when provided (e.g. "NOT_IN_COPYRIGHT"); a list is relayed as received.',
      ),
    language: z
      .union([
        z.string().describe('Single language.'),
        z.array(z.string().describe('Language.')).describe('Multiple languages.'),
      ])
      .optional()
      .describe('Language(s) of the item when provided.'),
    publisher: z
      .union([
        z.string().describe('Single publisher statement.'),
        z
          .array(z.string().describe('Publisher statement.'))
          .describe('Multiple publisher statements.'),
      ])
      .optional()
      .describe(
        'Publisher statement (e.g. "London : George Allen") when provided; a few records carry a list, relayed as received.',
      ),
    contributor: z
      .union([
        z.string().describe('Single contributor.'),
        z.array(z.string().describe('Contributor.')).describe('Multiple contributors.'),
      ])
      .optional()
      .describe(
        'Who supplied the item, such as the library holding a scanned book (e.g. "New York Public Library"), when provided.',
      ),
    volume: z
      .union([
        z.string().describe('Single volume designation.'),
        z
          .array(z.string().describe('Volume designation.'))
          .describe('Multiple volume designations.'),
      ])
      .optional()
      .describe(
        'Volume designation when provided (e.g. "2", "v.6", "ser. 3, v. 10 (1912-16)"); a few records carry a list (e.g. ["1931", "18"]), relayed as received.',
      ),
    isbn: z
      .union([
        z.string().describe('Single ISBN.'),
        z.array(z.string().describe('ISBN.')).describe('Multiple ISBNs.'),
      ])
      .optional()
      .describe('ISBN(s) when provided, as catalogued.'),
    oclc_id: z
      .union([
        z.string().describe('Single OCLC number.'),
        z.array(z.string().describe('OCLC number.')).describe('Multiple OCLC numbers.'),
      ])
      .optional()
      .describe('OCLC (WorldCat) number(s) when provided.'),
    lccn: z
      .union([
        z.string().describe('Single LCCN.'),
        z.array(z.string().describe('LCCN.')).describe('Multiple LCCNs.'),
      ])
      .optional()
      .describe('Library of Congress Control Number(s) when provided.'),
    identifier_ark: z
      .union([
        z.string().describe('Single ARK.'),
        z.array(z.string().describe('ARK.')).describe('Multiple ARKs.'),
      ])
      .optional()
      .describe(
        'Archival Resource Key, a persistent identifier for citing the item (e.g. "ark:/13960/t7mp4z90b"), when provided.',
      ),
    openlibrary_edition: z
      .union([
        z.string().describe('Single Open Library edition ID.'),
        z
          .array(z.string().describe('Open Library edition ID.'))
          .describe('Multiple Open Library edition IDs.'),
      ])
      .optional()
      .describe(
        'Open Library edition ID (e.g. "OL7173379M") when provided; a list is relayed as received.',
      ),
    openlibrary_work: z
      .union([
        z.string().describe('Single Open Library work ID.'),
        z
          .array(z.string().describe('Open Library work ID.'))
          .describe('Multiple Open Library work IDs.'),
      ])
      .optional()
      .describe(
        'Open Library work ID (e.g. "OL66554W") when provided; a list is relayed as received.',
      ),
    runtime: z
      .union([
        z.string().describe('Single running time.'),
        z.array(z.string().describe('Running time.')).describe('Multiple running times.'),
      ])
      .optional()
      .describe(
        'Total running time of an audio or video item as catalogued, e.g. "13:06:44", "20:33", or free text such as "27 min 13 sec"; a list is relayed as received.',
      ),
    venue: z
      .union([
        z.string().describe('Single venue.'),
        z.array(z.string().describe('Venue.')).describe('Multiple venues.'),
      ])
      .optional()
      .describe(
        'Venue of a recorded performance (e.g. "Barton Hall - Cornell University") when provided.',
      ),
    coverage: z
      .union([
        z.string().describe('Single coverage statement.'),
        z
          .array(z.string().describe('Coverage statement.'))
          .describe('Multiple coverage statements.'),
      ])
      .optional()
      .describe(
        'Place or period the item covers, as free text (e.g. "Ithaca, NY"), when provided.',
      ),
    source: z
      .union([
        z.string().describe('Single source statement.'),
        z.array(z.string().describe('Source statement.')).describe('Multiple source statements.'),
      ])
      .optional()
      .describe(
        'Where the item came from, as free text relayed as stored (e.g. a recording chain such as "DFC>TC152>MC", an original medium, or an origin URL), when provided.',
      ),
    lineage: z
      .union([
        z.string().describe('Single lineage.'),
        z.array(z.string().describe('Lineage.')).describe('Multiple lineages.'),
      ])
      .optional()
      .describe(
        'Transfer chain of a recording from its source to these files (e.g. "MC>CDR>EAC>WAV>FLAC") when provided.',
      ),
    taper: z
      .union([
        z.string().describe('Single taper.'),
        z.array(z.string().describe('Taper.')).describe('Multiple tapers.'),
      ])
      .optional()
      .describe('Who recorded the performance, when provided.'),
    transferer: z
      .union([
        z.string().describe('Single transferer.'),
        z.array(z.string().describe('Transferer.')).describe('Multiple transferers.'),
      ])
      .optional()
      .describe('Who transferred the recording to digital files, when provided.'),
    notes: z
      .union([
        z.string().describe('Single note.'),
        z.array(z.string().describe('Note.')).describe('Multiple notes.'),
      ])
      .optional()
      .describe(
        'Free-text notes relayed as stored, line breaks and any HTML included (e.g. a recording’s transfer narrative or a book’s cataloguing notes), when provided.',
      ),
    image_count: z
      .number()
      .optional()
      .describe(
        'Number of scanned page images of a texts item, covers and calibration cards included — not a printed page count. Omitted for other media types, where the Archive counts something else.',
      ),
    access_restricted: z
      .literal(true)
      .optional()
      .describe(
        'Present when the item is in an access-restricted collection, such as a lending library. Whether a download is refused is per file: see each file’s private.',
      ),
    other_fields: z
      .array(z.string().describe('Unmapped metadata key name.'))
      .describe(
        'Own keys in the Archive metadata record outside the mapped regular fields (excluding __proto__) whose value is a non-empty string or list of strings, sorted ascending by UTF-16 code unit. Always returned ([] when none). Pass names in metadata_fields to fetch their values in other_metadata.',
      ),
    other_metadata: z
      .record(
        z.string(),
        z.union([
          z.string().describe('Single metadata value.'),
          z.array(z.string().describe('Metadata value.')).describe('Multiple metadata values.'),
        ]),
      )
      .optional()
      .describe(
        'Values of the unmapped keys requested via metadata_fields, keyed by exact stored name and relayed as stored (any HTML and line breaks included). Omitted when metadata_fields is omitted, empty, or matches nothing.',
      ),
    file_count: z
      .number()
      .describe(
        'File count before filtering and paging. Uses the Archive’s declared total when it exceeds the number of readable manifest entries.',
      ),
    files: z
      .array(
        z
          .object({
            name: z.string().describe('Filename relative to the item.'),
            title: z
              .string()
              .optional()
              .describe(
                'Track or chapter title of an audio or video file, as catalogued. Some derived copies, such as an Ogg made from an MP3, lack it.',
              ),
            track: z
              .string()
              .optional()
              .describe(
                'Track number as catalogued: "1", "01", or "1/37" (track of total); "0" on checksum and file-list files.',
              ),
            length: z
              .string()
              .optional()
              .describe(
                'Duration as catalogued: minutes and seconds ("06:21") or seconds ("381.1", "1133.07"). The copies of one recording can carry different values, so compare lengths within one format.',
              ),
            source: z
              .string()
              .optional()
              .describe(
                'File role in the manifest, such as original, derivative or metadata. Separate from the item’s recording source.',
              ),
            original: z
              .string()
              .optional()
              .describe(
                'Exact parent filename, even when the parent is itself a derivative or outside this page.',
              ),
            format: z.string().optional().describe('File format (e.g., DjVuTXT, MP3, JPEG).'),
            size: z.string().optional().describe('File size in bytes.'),
            md5: z.string().optional().describe('MD5 checksum when provided.'),
            private: z
              .literal(true)
              .optional()
              .describe(
                'Present when the manifest marks this file private: the Archive refuses its download, so ia_get_text cannot read it.',
              ),
            download_url: z.string().describe('Direct download URL for this file.'),
          })
          .describe('A single file in the item manifest.'),
      )
      .describe(
        'This page of the manifest in upstream order — up to max_files files (at most 3,000) from file_offset, after the format filter.',
      ),
    num_reviews: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        'Total number of readable user reviews on the item, including unrated reviews (stars omitted). Present whenever at least one readable review exists (even when max_reviews is 0); omitted when 0.',
      ),
    reviews: z
      .array(
        z
          .object({
            reviewer: z.string().optional().describe('Reviewer name when provided.'),
            title: z.string().optional().describe('Review title when provided.'),
            stars: z
              .number()
              .int()
              .min(1)
              .max(5)
              .optional()
              .describe(
                'Star rating from 1 to 5. Omitted when unrated (upstream "0"), absent, or outside 1–5.',
              ),
            date: z
              .string()
              .optional()
              .describe('Review date as stored in reviewdate (createdate omitted).'),
            body: z
              .string()
              .optional()
              .describe('Full review text relayed as stored, any HTML and line breaks included.'),
          })
          .describe('A single user review.'),
      )
      .optional()
      .describe(
        'Requested page of user reviews in upstream order — up to max_reviews starting at review_offset. Omitted when max_reviews is 0.',
      ),
  }),

  enrichment: {
    truncated: z.boolean().optional().describe('True when more files remain past this page.'),
    shown: z.number().optional().describe('Number of files returned on this page.'),
    cap: z
      .number()
      .optional()
      .describe('The page size applied: max_files, or 3,000 when a larger value was capped.'),
    totalCount: z
      .number()
      .optional()
      .describe('Number of readable manifest entries matching the format filter, before paging.'),
    notice: z
      .string()
      .optional()
      .describe(
        'An identifier matched under a different letter case (naming both spellings), declared and readable counts for a partial manifest or skipped review entries, cap and paging guidance for files and reviews, available formats when the filter matched nothing, and any regular or absent names requested in metadata_fields.',
      ),
  },

  enrichmentTrailer: {
    notice: { render: (value) => escapeMarkdownInline(String(value)) },
  },

  errors: [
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
      reason: 'item_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The identifier does not exist in the Internet Archive.',
      recovery:
        'Verify the identifier using ia_search_items or check the Internet Archive website.',
      severity: 'warning',
      thrownBy: 'service',
    },
    {
      reason: 'archive_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The Internet Archive Metadata API did not answer within the request timeout or the call's 55 s deadline (the request timeout when that is longer), could not be reached, answered HTTP 5xx after retries, 429, or another 4xx, or sent an unreadable response.",
      recovery:
        'The Internet Archive is temporarily unavailable or overloaded; retry in a few minutes.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const deadline = startCallDeadline(ctx.signal);
    const svc = getArchiveMetadataService();
    const { identifier } = requireItemReference(input.identifier, ctx);
    const requestedFields = input.metadata_fields
      ? normalizeMetadataFields(input.metadata_fields)
      : [];
    const item =
      requestedFields.length > 0
        ? await svc.getItem(identifier, ctx, deadline, requestedFields)
        : await svc.getItem(identifier, ctx, deadline);

    const format = input.format?.trim();
    const matched = format
      ? item.files.filter((f) => f.format?.toLowerCase() === format.toLowerCase())
      : item.files;
    const { size: maxFiles, notice } = pageSize(ctx, 'max_files', input.max_files, MAX_FILES_CAP);
    const page = matched.slice(input.file_offset, input.file_offset + maxFiles);
    const nextOffset = input.file_offset + page.length;

    /** Notice segments from every source, flushed once — `notice` is last-wins. */
    const notices: string[] = [];
    if (item.metadata.identifier !== identifier) {
      notices.push(
        `No item is named "${identifier}"; identifiers are case-sensitive, so this returned "${item.metadata.identifier}".`,
      );
    }
    if (notice) notices.push(notice);
    if (item.declaredFileCount !== undefined) {
      notices.push(
        `The manifest is incomplete. Only ${item.files.length} of ${item.declaredFileCount} declared files have readable entries. Filtering and paging cover those entries only.`,
      );
    }
    if (format) {
      ctx.enrich.total(matched.length);
      if (matched.length === 0) {
        const present = [...new Set(item.files.flatMap((f) => (f.format ? [f.format] : [])))];
        notices.push(
          present.length > 0
            ? `No readable entries have format "${format}". Available formats: ${present.join(', ')}.`
            : `No readable entries have format "${format}". None declare a format.`,
        );
      }
    }
    if (matched.length > 0 && input.file_offset >= matched.length) {
      notices.push(
        `file_offset ${input.file_offset} is past the last of ${matched.length} ${format ? 'matching files' : 'files'}; use a file_offset below ${matched.length}.`,
      );
    }
    if (nextOffset < matched.length) {
      notices.push(
        `Showing files ${input.file_offset + 1}–${nextOffset} of ${matched.length}${format ? ' matching' : ''}. Pass file_offset: ${nextOffset} for the next page${format ? '.' : ', or set format to keep one file type.'}`,
      );
    }
    if (requestedFields.length > 0) {
      const { regular, absent } = classifyMetadataFields(
        requestedFields,
        item.metadata.other_fields,
      );
      if (regular.length > 0) {
        const list = regular
          .map((entry) =>
            entry.output ? `${entry.requested} (as ${entry.output})` : entry.requested,
          )
          .join(', ');
        notices.push(
          `Regular ${regular.length === 1 ? 'field' : 'fields'} omitted from other_metadata (already returned directly): ${list}.`,
        );
      }
      if (absent.length > 0) {
        notices.push(
          `Absent metadata ${absent.length === 1 ? 'field' : 'fields'} (not present with that exact name as a string or list): ${absent.join(', ')}.`,
        );
      }
    }
    const reviews = item.reviews ?? [];
    if (item.declaredReviewCount !== undefined) {
      notices.push(
        `The review list contains unreadable entries. Only ${reviews.length} of ${item.declaredReviewCount} review entries are readable objects; non-object entries were skipped.`,
      );
    }
    let reviewPage: typeof reviews | undefined;
    if (input.max_reviews === 0) {
      if (input.review_offset > 0) {
        notices.push(
          `review_offset ${input.review_offset} is ignored when max_reviews is 0; set max_reviews above 0 to return reviews.`,
        );
      }
    } else if (reviews.length === 0) {
      reviewPage = [];
      notices.push('This item has no reviews.');
    } else if (input.review_offset >= reviews.length) {
      reviewPage = [];
      notices.push(
        `review_offset ${input.review_offset} is past the last of ${reviews.length} ${reviews.length === 1 ? 'review' : 'reviews'}; the last valid review_offset is ${reviews.length - 1}.`,
      );
    } else {
      reviewPage = reviews.slice(input.review_offset, input.review_offset + input.max_reviews);
      const nextReviewOffset = input.review_offset + reviewPage.length;
      if (nextReviewOffset < reviews.length) {
        notices.push(
          `Showing reviews ${input.review_offset + 1}–${nextReviewOffset} of ${reviews.length}. Pass review_offset: ${nextReviewOffset} for the next page.`,
        );
      }
    }
    if (nextOffset < matched.length) {
      ctx.enrich.truncated({
        shown: page.length,
        cap: maxFiles,
        guidance: notices.join(' '),
      });
    } else if (notices.length > 0) {
      ctx.enrich.notice(notices.join(' '));
    }

    ctx.log.info('Item retrieved', {
      identifier: item.metadata.identifier,
      fileCount: item.files.length,
      matched: matched.length,
      returned: page.length,
    });

    const otherMetadata =
      item.otherMetadata && Object.keys(item.otherMetadata).length > 0
        ? item.otherMetadata
        : undefined;

    // The service maps exactly the metadata and file fields the output declares, each omitted
    // when absent; only the download URL is renamed.
    return {
      ...item.metadata,
      ...(otherMetadata && { other_metadata: otherMetadata }),
      file_count: item.declaredFileCount ?? item.files.length,
      files: page.map(({ downloadUrl, ...file }) => ({ ...file, download_url: downloadUrl })),
      ...(reviews.length > 0 && { num_reviews: reviews.length }),
      ...(reviewPage !== undefined && { reviews: reviewPage }),
    };
  },

  format: (result) => {
    const lines: string[] = [];
    pushItemHeading(lines, result.title, result.identifier, 1);
    const labelled: [label: string, value: string | string[] | undefined][] = [
      ['Identifier', result.identifier],
      ['Media Type', result.mediatype],
      ['Creator', result.creator],
      ['Date', result.date],
      ['Public Date', result.publicdate],
      ['Added Date', result.addeddate],
      ['Item Last Updated', result.item_last_updated],
      ['Publisher', result.publisher],
      ['Contributor', result.contributor],
      ['Volume', result.volume],
      ['Language', result.language],
      ['Subjects', result.subject],
      ['Collection', result.collection],
      ['ISBN', result.isbn],
      ['OCLC ID', result.oclc_id],
      ['LCCN', result.lccn],
      ['ARK', result.identifier_ark],
      ['Open Library Edition', result.openlibrary_edition],
      ['Open Library Work', result.openlibrary_work],
      ['Runtime', result.runtime],
      ['Venue', result.venue],
      ['Coverage', result.coverage],
      ['Source', result.source],
      ['Lineage', result.lineage],
      ['Taper', result.taper],
      ['Transferer', result.transferer],
    ];
    for (const [label, value] of labelled) {
      if (value) pushLabelledField(lines, label, value);
    }
    if (result.image_count !== undefined) lines.push(`**Page Images:** ${result.image_count}`);
    if (result.licenseurl) pushLabelledField(lines, 'License', result.licenseurl, '', urlLink);
    if (result.rights) pushLabelledField(lines, 'Rights', result.rights);
    if (result.possible_copyright_status) {
      pushLabelledField(lines, 'Possible Copyright Status', result.possible_copyright_status);
    }
    if (result.access_restricted) lines.push('**Access Restricted:** true');
    /**
     * Description and notes, each its own block. A list of two or more values already ends with
     * the blank line a new block needs.
     */
    if (result.description) {
      if (lines.at(-1) !== '') lines.push('');
      pushLabelledField(lines, 'Description', result.description);
    }
    if (result.notes) {
      if (lines.at(-1) !== '') lines.push('');
      pushLabelledField(lines, 'Notes', result.notes);
    }
    if (result.other_fields.length > 0) {
      if (lines.at(-1) !== '') lines.push('');
      pushLabelledField(lines, 'Other Fields', result.other_fields);
    }
    if (result.other_metadata) {
      const entries = Object.entries(result.other_metadata);
      if (entries.length > 0) {
        if (lines.at(-1) !== '') lines.push('');
        for (const [key, value] of entries) {
          pushLabelledField(lines, escapeMarkdownInline(key), value);
        }
      }
    }
    if (lines.at(-1) !== '') lines.push('');
    const count =
      result.files.length === result.file_count
        ? `${result.file_count}`
        : `showing ${result.files.length} of ${result.file_count} in the manifest`;
    lines.push(`**Files (${count}):**`);
    // File details in render order.
    const details = [
      ['title', 'Title'],
      ['track', 'Track'],
      ['length', 'Length'],
      ['source', 'Source'],
      ['original', 'Original'],
    ] as const;
    for (const f of result.files) {
      const meta = [
        f.format,
        f.size ? `${f.size} bytes` : undefined,
        f.md5 ? `md5:${f.md5}` : undefined,
        f.private ? 'private' : undefined,
      ]
        .filter(Boolean)
        .join(', ');
      lines.push(
        `- **${escapeMarkdownInline(f.name)}**${meta ? ` (${escapeMarkdownInline(meta)})` : ''}: ${markdownLink(f.download_url, f.download_url)}`,
      );
      // One nested item per detail, so a title holding a comma or a line break keeps its bounds.
      for (const [key, label] of details) {
        const value = f[key];
        if (value) lines.push(`  - **${label}:** ${escapeMarkdownInline(value)}`);
      }
    }
    if (result.reviews !== undefined) {
      if (lines.at(-1) !== '') lines.push('');
      const total = result.num_reviews ?? result.reviews.length;
      const reviewCount =
        result.reviews.length === total
          ? `${total}`
          : `showing ${result.reviews.length} of ${total}`;
      lines.push(`**Reviews (${reviewCount}):**`);
      for (const review of result.reviews) {
        lines.push('');
        const parts: string[] = [];
        if (review.title !== undefined) {
          parts.push(`**Title:** ${escapeMarkdownInline(review.title)}`);
        }
        if (review.reviewer !== undefined) {
          parts.push(`**Reviewer:** ${escapeMarkdownInline(review.reviewer)}`);
        }
        if (review.stars !== undefined) parts.push(`**Stars:** ${review.stars}/5`);
        if (review.date !== undefined) {
          parts.push(`**Date:** ${escapeMarkdownInline(review.date)}`);
        }
        if (review.body !== undefined) {
          parts.push(`**Body:** ${escapeMarkdownInline(review.body)}`);
        }
        lines.push(...(parts.length > 0 ? parts : ['(empty review)']));
      }
    } else if (result.num_reviews !== undefined) {
      if (lines.at(-1) !== '') lines.push('');
      lines.push(`**Reviews:** ${result.num_reviews}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
