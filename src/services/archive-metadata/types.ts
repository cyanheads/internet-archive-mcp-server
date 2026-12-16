/**
 * @fileoverview Domain types for the Archive Metadata service.
 * @module services/archive-metadata/types
 */

/**
 * A single file in an Archive item's manifest. Each optional string is the manifest's value when
 * that is a non-empty string, and is omitted otherwise.
 */
export interface ArchiveFile {
  /** Direct download URL. */
  downloadUrl: string;
  /** File format (e.g., "DjVuTXT", "Text", "JPEG", "MP3"). */
  format?: string;
  /** Duration of an audio or video file as catalogued: `MM:SS` or seconds (`"381.1"`). */
  length?: string;
  /** MD5 checksum. */
  md5?: string;
  /** Filename relative to the item. */
  name: string;
  /** Immediate parent filename, even when that parent is itself a derivative. */
  original?: string;
  /** Present when the manifest marks the file `private: "true"`: the Archive refuses its download. */
  private?: true;
  /** File size in bytes (as string from the API). */
  size?: string;
  /** Role in the manifest, independent of the item's recording source. */
  source?: string;
  /** Track or chapter title of an audio or video file. */
  title?: string;
  /** Track number as catalogued: `"1"`, `"01"`, `"1/37"`; `"0"` on checksum and file-list files. */
  track?: string;
}

/**
 * Full metadata for an Archive item, keyed by the `ia_get_item` and `ia://item` output
 * names. A `string | string[]` field is relayed as the API sent it: fields the
 * Archive documents as single-valued, such as `title`, `date`, and `rights`, arrive as lists on
 * a few records.
 */
export interface ArchiveItemMetadata {
  /** Present when `access-restricted-item` is `"true"`, the only value the Archive sets. */
  access_restricted?: true;
  /** When the item was added: `YYYY-MM-DD HH:MM:SS` in UTC, on some records a bare date. */
  addeddate?: string | string[];
  collection?: string | string[];
  /** Who supplied the item, such as the library holding a scanned book. */
  contributor?: string | string[];
  /** Place or period the item covers, as free text. */
  coverage?: string | string[];
  creator?: string | string[];
  date?: string | string[];
  /** Plain-text lines converted from the stored HTML (`descriptionToText`). */
  description?: string | string[];
  identifier: string;
  /** Archival Resource Key(s), from the `identifier-ark` key. */
  identifier_ark?: string | string[];
  /** `imagecount` of a `texts` item: scanned page images, covers and calibration cards included. */
  image_count?: number;
  isbn?: string | string[];
  /** Record update in UTC, converted from top-level Unix seconds. */
  item_last_updated?: string;
  language?: string | string[];
  lccn?: string | string[];
  licenseurl?: string | string[];
  /** Transfer chain of a recording, e.g. `MC>CDR>EAC>WAV>FLAC`. */
  lineage?: string | string[];
  mediatype?: string | string[];
  /** Free text relayed as stored, line breaks included; never converted like `description`. */
  notes?: string | string[];
  /** OCLC number(s), from the `oclc-id` key. */
  oclc_id?: string | string[];
  openlibrary_edition?: string | string[];
  openlibrary_work?: string | string[];
  /** Own unmapped `metadata` keys holding a non-empty string or string list, sorted by UTF-16 code unit. */
  other_fields: string[];
  /** Possible copyright status statement(s), from the `possible-copyright-status` key. */
  possible_copyright_status?: string | string[];
  /** When the item was made public: `YYYY-MM-DD HH:MM:SS` in UTC. */
  publicdate?: string | string[];
  publisher?: string | string[];
  rights?: string | string[];
  /** Running time of an audio or video item as catalogued: `HH:MM:SS`, `MM:SS`, or free text. */
  runtime?: string | string[];
  /**
   * Where the item came from, such as a recording chain or an origin URL: free text relayed as
   * stored, never converted like `description`.
   */
  source?: string | string[];
  subject?: string | string[];
  /** Who recorded a performance. */
  taper?: string | string[];
  title?: string | string[];
  /** Who transferred a recording to digital files. */
  transferer?: string | string[];
  /** Venue of a recorded performance. */
  venue?: string | string[];
  volume?: string | string[];
}

/**
 * A single user review on an Archive item. Each optional string is kept only when non-empty;
 * `stars` is present only when upstream sent `"1"`–`"5"` (`"0"` is unrated).
 */
export interface ArchiveReview {
  /** Full review text relayed as stored, any HTML and line breaks included. */
  body?: string;
  /** Review date as stored in `reviewdate` (`createdate` omitted). */
  date?: string;
  /** Reviewer name. */
  reviewer?: string;
  /** Integer star rating from 1 to 5. */
  stars?: number;
  /** Review title. */
  title?: string;
}

/** Full item with metadata, file manifest, and readable reviews. */
export interface ArchiveItem {
  /** Present only when the Archive reports more files than the list could identify. */
  declaredFileCount?: number;
  /** Present only when `reviews` contains non-object entries that were skipped. */
  declaredReviewCount?: number;
  files: ArchiveFile[];
  metadata: ArchiveItemMetadata;
  /** Requested unmapped `metadata` fields (null-prototype object), omitted when none matched. */
  otherMetadata?: Record<string, string | string[]>;
  /** Readable user reviews in upstream order; omitted when none exist. */
  reviews?: ArchiveReview[];
}

/** One page of text read from a text item. Offsets and lengths count UTF-16 code units. */
export interface TextContent {
  /** Character offset used for this slice: with `find`, the match's on a hit and the search start on a miss. */
  charOffset: number;
  /** Why efficient continuation is unavailable; offset pagination remains usable. */
  continuationNotice?: string;
  /** True when the file holds text past the end of this slice. */
  hasMore: boolean;
  /** Resolved Internet Archive item identifier (stored spelling when case-corrected). */
  identifier: string;
  /** With `find`, where its first match begins; the slice starts there. Absent on a miss and without `find`. */
  matchOffset?: number;
  /** Maximum characters returned in this slice. */
  maxChars: number;
  /** Opaque tenant-scoped token for the next page, when available. */
  nextContinuation?: string;
  /** Name of the source file fetched. */
  sourceFile: string;
  /** Size of the source file in bytes, from the manifest; absent when the manifest has none. */
  sourceFileBytes?: number;
  /** Extracted text slice. */
  text: string;
  /**
   * The file's length, the first offset whose slice is empty: present only on a slice read without
   * `find` that reached the end of the file (`hasMore` false). Absent, the length is unknown.
   */
  totalChars?: number;
}
