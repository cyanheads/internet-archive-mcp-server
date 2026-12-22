/**
 * @fileoverview Resource definition for Internet Archive item metadata (ia://item/{identifier}).
 * @module mcp-server/resources/definitions/ia-item
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getArchiveMetadataService } from '@/services/archive-metadata/archive-metadata-service.js';
import { startCallDeadline } from '@/services/call-deadline.js';

export const iaItemResource = resource('ia://item/{identifier}', {
  name: 'Internet Archive Item Metadata',
  description:
    'Metadata snapshot for an Internet Archive item — title, creator, mediatype, description (converted from HTML to plain text), subjects, collections, date, publicdate and addeddate (when the item was made public and when it was added to the Archive), license, rights, possible_copyright_status, language, publisher, contributor (such as the library holding a scanned book), ISBN, OCLC and LCCN numbers, ARK identifier (identifier_ark), Open Library edition and work IDs, volume, the running time (runtime) of an audio or video item, the page-image count of a text item, coverage (a place or period), source and notes (free text, as stored), the venue, lineage, taper, and transferer of a recording, whether the item is access-restricted, the last item update (item_last_updated in UTC), other_fields (names of additional readable metadata keys not mapped directly), and file count, without the file manifest, which ia_get_item lists.',
  mimeType: 'application/json',
  params: z.object({
    identifier: z
      .string()
      .describe(
        'Use a case-sensitive identifier from ia_search_items, such as "prideprejudice00aust". A unique case variant returns the stored spelling when the exact item is missing. The recovery hint lists multiple matches. Dark items are excluded from correction.',
      ),
  }),

  errors: [
    {
      reason: 'item_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The identifier does not exist in the Internet Archive.',
      recovery: 'Verify the identifier with ia_search_items or the Internet Archive website.',
      thrownBy: 'service',
    },
    {
      reason: 'archive_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The Archive timed out, was unreachable, refused or rate-limited the request, or returned an error or unreadable metadata. The usual read deadline is 55 s.',
      recovery:
        'The Internet Archive is temporarily unavailable or overloaded; read the resource again in a few minutes.',
      thrownBy: 'service',
    },
  ],

  async handler(params, ctx) {
    const deadline = startCallDeadline(ctx.signal);
    const svc = getArchiveMetadataService();
    const item = await svc.getItem(params.identifier, ctx, deadline);
    // The same metadata fields as ia_get_item, each omitted when absent; the manifest stays out.
    return { ...item.metadata, file_count: item.declaredFileCount ?? item.files.length };
  },

  list: async () => ({
    resources: [
      {
        uri: 'ia://item/prideprejudice00aust',
        name: 'Example: Pride and Prejudice (prideprejudice00aust)',
        mimeType: 'application/json',
      },
    ],
  }),
});
