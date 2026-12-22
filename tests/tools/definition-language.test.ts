/**
 * @fileoverview tests/tools/definition-language.test.ts — caller guidance on the MCP surface.
 */
import { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import { iaItemResource } from '@/mcp-server/resources/definitions/ia-item.resource.js';
import * as tools from '@/mcp-server/tools/definitions/index.js';

const routing =
  /\b(?:IA_[A-Z_]+|HEAD|Memento-Datetime|Availability API)\b|_hocr_searchtext|_abbyy\.gz|web\/<digits>|runs one lookup|reruns once/;

describe('caller-facing descriptions', () => {
  it.each(Object.values(tools))(
    '$name leaves request routing and operator settings out',
    (tool) => {
      const descriptions = [
        tool.description,
        z.toJSONSchema(tool.input, { io: 'input' }),
        z.toJSONSchema(tool.output),
        tool.enrichment?.notice.description,
        tool.errors?.map((error) => error.when),
      ];
      expect(JSON.stringify(descriptions).match(routing)?.[0]).toBeUndefined();
    },
  );

  it('keeps case-matching guidance on the resource without the lookup sequence', () => {
    expect(iaItemResource.params?.shape.identifier.description).toContain('case-sensitive');
    expect(
      JSON.stringify([
        iaItemResource.description,
        iaItemResource.params?.shape.identifier.description,
        iaItemResource.errors?.map((error) => error.when),
      ]),
    ).not.toMatch(routing);
  });
});
