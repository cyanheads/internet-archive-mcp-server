/**
 * @fileoverview Upstream text remains literal and URLs remain usable in tool Markdown.
 * @module tests/tools/markdown-format
 */
import { describe, expect, it } from 'vitest';
import { iaFindSnapshots } from '@/mcp-server/tools/definitions/ia-find-snapshots.tool.js';
import { iaGetItem } from '@/mcp-server/tools/definitions/ia-get-item.tool.js';
import { iaGetSnapshot } from '@/mcp-server/tools/definitions/ia-get-snapshot.tool.js';
import { iaGetText } from '@/mcp-server/tools/definitions/ia-get-text.tool.js';
import { iaSearchBroadcasts } from '@/mcp-server/tools/definitions/ia-search-broadcasts.tool.js';
import { iaSearchFullText } from '@/mcp-server/tools/definitions/ia-search-full-text.tool.js';
import { iaSearchItems } from '@/mcp-server/tools/definitions/ia-search-items.tool.js';
import { firstTextBlock } from '../helpers/first-text-block.js';

describe('upstream Markdown syntax', () => {
  it('preserves timed broadcast links and renders transcript text literally', () => {
    const clip_url = 'https://archive.org/details/KDMT?start=2863.059&q=test';
    const hit = {
      identifier: 'KDMT',
      clip_url,
      start_seconds: 2863.059,
      title: '*show*',
      channel: ['A', 'B'],
      date: '2018',
      snippets: ['*test*\n# news', '[link](x)'],
    };
    const { text } = firstTextBlock(
      iaSearchBroadcasts.format!({
        page: 1,
        limit: 10,
        total_found: 11,
        next_page: 2,
        hits: [hit],
      }),
    );
    expect(text).toContain('## \\*show\\*');
    expect(text).toContain('**Channel:**\n\n- A\n- B');
    expect(text).toContain('**Date:** 2018');
    expect(text).toContain('**Start:** 2863.059 seconds');
    expect(text).toContain(`](<${clip_url}>)`);
    expect(text).toContain('- \\*test\\*\\\n\\# news\n- \\[link\\](x)');
    expect(hit.snippets[0]).toBe('*test*\n# news');
  });

  it('escapes document and snapshot text without altering the structured value', () => {
    const text = '*literal* [label](url)';
    const document = { text, source_file: 'a.txt', char_offset: 0, max_chars: 50, has_more: false };
    const snapshot = {
      text,
      replay_url: 'https://example.com/a_(b)',
      resolved_timestamp: '20200101000000',
      resolved_status: '200',
      char_offset: 0,
      max_chars: 50,
      has_more: false,
      total_chars: text.length,
    };
    expect(iaGetText.format!(document)).toEqual([
      { type: 'text', text: expect.stringContaining('\\*literal\\* \\[label\\](url)') },
    ]);
    expect(iaGetSnapshot.format!(snapshot)).toEqual([
      {
        type: 'text',
        text: expect.stringContaining('[https://example.com/a\\_(b)](<https://example.com/a_(b)>)'),
      },
    ]);
    expect(document.text).toBe('*literal* [label](url)');
    expect(snapshot.text).toBe('*literal* [label](url)');
  });

  it('renders snapshot links as links whose text and URL read back as given, an empty label included', () => {
    const links = [
      { text: 'a] b', url: 'https://example.com/a' },
      { text: 'f(x) (2)', url: 'https://example.com/b' },
      { text: 'C:\\path\\', url: 'https://example.com/c' },
      { text: 'run `ls`', url: 'https://example.com/d' },
      { text: '', url: 'https://example.com/logo' },
      { text: '*star* <b> [x](y)', url: 'https://example.com/?q=<1>&a=(2) b&amp;' },
    ];
    const snapshot = {
      text: 'page',
      replay_url: 'https://example.com/',
      resolved_timestamp: '20200101000000',
      resolved_status: '200',
      char_offset: 0,
      max_chars: 50,
      has_more: false,
      total_chars: 4,
      links,
      total_links: 9,
    };
    // Each item, parsed as CommonMark, reads back its label as link text and its URL as the href.
    expect(iaGetSnapshot.format!(snapshot)).toEqual([
      {
        type: 'text',
        text: '**Replay URL:** [https://example.com/](<https://example.com/>)\n**Resolved Timestamp:** 20200101000000 | **Status:** 200\n**Offset:** 0 | **Max Chars:** 50 | **Total Chars:** 4 — end of text\n\n---\n\npage\n\n**Links on this page:** 6 of 9\n\n- [a\\] b](<https://example.com/a>)\n- [f(x) (2)](<https://example.com/b>)\n- [C:\\path\\\\](<https://example.com/c>)\n- [run \\`ls\\`](<https://example.com/d>)\n- [](<https://example.com/logo>)\n- [\\*star\\* \\<b> \\[x\\](y)](<https://example.com/?q=\\<1\\>&a=(2) b\\&amp;>)',
      },
    ]);
    expect(links[2]?.text).toBe('C:\\path\\');
  });

  it('escapes metadata and search titles and keeps multiline titles outside headings', () => {
    const metadata = {
      identifier: 'a',
      title: '*title*\n# data',
      rights: '<b>data</b>',
      other_fields: [],
      file_count: 0,
      files: [],
    };
    const search = {
      items: [{ identifier: 'a', title: '*title*' }],
      total_found: 1,
      page: 1,
      rows: 50,
    };
    expect(iaGetItem.format!(metadata)).toEqual([
      { type: 'text', text: expect.stringMatching(/^\\\*title\\\*/) },
    ]);
    expect(iaGetItem.format!(metadata)).toEqual([
      { type: 'text', text: expect.stringContaining('\\<b>data\\</b>') },
    ]);
    expect(iaSearchItems.format!(search)).toEqual([
      { type: 'text', text: expect.stringContaining('## \\*title\\*') },
    ]);
  });

  it('escapes list titles, catalog fields, and descriptions in item Markdown, one item per list value', () => {
    const item = {
      identifier: 'a',
      title: ['*one*', '[two](x)'],
      publisher: '<i>Press</i>',
      volume: '*2*',
      description: ['# heading', '- item'],
      other_fields: [],
      file_count: 0,
      files: [],
    };
    const block = firstTextBlock(iaGetItem.format!(item));
    expect(block.text).toBe(
      '# a\n**Title:**\n\n- \\*one\\*\n- \\[two\\](x)\n\n**Identifier:** a\n**Publisher:** \\<i>Press\\</i>\n**Volume:** \\*2\\*\n\n**Description:**\n\n- \\# heading\n- \\- item\n\n**Files (0):**',
    );
    expect(item.title).toEqual(['*one*', '[two](x)']);
  });

  it('escapes each rights value and links each license URL in item Markdown, one item per list value', () => {
    const item = {
      identifier: 'a',
      licenseurl: ['https://example.org/*a*', 'CC0 <1.0>'],
      rights: ['<b>one</b>', '[two](x)'],
      other_fields: [],
      file_count: 0,
      files: [],
    };
    const block = firstTextBlock(iaGetItem.format!(item));
    expect(block.text).toBe(
      '# a\n**Identifier:** a\n**License:**\n\n- [https://example.org/\\*a\\*](<https://example.org/*a*>)\n- CC0 <1.0>\n\n**Rights:**\n\n- \\<b>one\\</b>\n- \\[two\\](x)\n\n**Files (0):**',
    );
    expect(item.licenseurl).toEqual(['https://example.org/*a*', 'CC0 <1.0>']);
  });

  it('escapes each file’s title, track, and length in its own nested item, line breaks as hard breaks', () => {
    const file = {
      name: 'a_b.mp3',
      title: '*Live* [set](x) <i>1</i>\n> quote\n1. not a list',
      track: '`1`',
      length: '| 06:21 |',
      download_url: 'https://archive.org/download/a/a_b.mp3',
    };
    const block = firstTextBlock(
      iaGetItem.format!({ identifier: 'a', other_fields: [], file_count: 1, files: [file] }),
    );
    expect(block.text).toContain(
      '\n- **a_b.mp3**: [https://archive.org/download/a/a_b.mp3](<https://archive.org/download/a/a_b.mp3>)\n  - **Title:** \\*Live\\* \\[set\\](x) \\<i>1\\</i>\\\n\\> quote\\\n1\\. not a list\n  - **Track:** \\`1\\`\n  - **Length:** \\| 06:21 \\|',
    );
    expect(file.title).toBe('*Live* [set](x) <i>1</i>\n> quote\n1. not a list');
  });

  it('escapes other_metadata keys and values and preserves list boundaries without altering structured values', () => {
    const other_metadata = Object.create(null) as Record<string, string | string[]>;
    other_metadata['*key*'] = '<i>val</i>\n- item';
    other_metadata['a\n# b'] = ['*one*', '[two](x)'];
    const item = {
      identifier: 'a',
      other_fields: ['*key*', 'a\n# b'],
      other_metadata,
      file_count: 0,
      files: [],
    };
    const block = firstTextBlock(iaGetItem.format!(item));
    expect(block.text).toBe(
      '# a\n**Identifier:** a\n\n**Other Fields:**\n\n- \\*key\\*\n- a\\\n\\# b\n\n**\\*key\\*:** \\<i>val\\</i>\\\n\\- item\n**a\\\n\\# b:**\n\n- \\*one\\*\n- \\[two\\](x)\n\n**Files (0):**',
    );
    expect(other_metadata['*key*']).toBe('<i>val</i>\n- item');
  });

  it('escapes ia_search_items other_metadata keys and values without altering structured values', () => {
    const other_metadata = Object.create(null) as Record<
      string,
      string | number | boolean | Array<string | number | boolean>
    >;
    other_metadata['*key*'] = '<i>val</i>\n- item';
    other_metadata['a\n# b'] = ['*one*', '[two](x)'];
    other_metadata.year = 1977;
    other_metadata.item_size = 1543384427;
    other_metadata.ok = true;
    other_metadata.stars = [5, 4];
    const search = {
      items: [{ identifier: 'a', other_metadata }],
      total_found: 1,
      page: 1,
      rows: 50,
    };
    const block = firstTextBlock(iaSearchItems.format!(search));
    expect(block.text).toBe(
      '**1 total results** — Page 1 (1 shown, 50 per page)\n\n## a\n**Identifier:** a\n**\\*key\\*:** \\<i>val\\</i>\\\n\\- item\n**a\\\n\\# b:**\n\n- \\*one\\*\n- \\[two\\](x)\n\n**year:** 1977\n**item_size:** 1543384427\n**ok:** true\n**stars:**\n\n- 5\n- 4\n',
    );
    expect(other_metadata['*key*']).toBe('<i>val</i>\n- item');
    expect(other_metadata.year).toBe(1977);
  });

  it('escapes review fields outside ATX headings without altering structured values, and renders empty reviews', () => {
    const reviews = [
      {
        title: '*Best* #1\nsecond',
        reviewer: '_user_ [link](x)',
        stars: 4,
        date: '2004-04-09 <raw>',
        body: 'Line 1\n<a href="https://example.org">x</a>\n> quote\n- item',
      },
      {},
    ];
    const block = firstTextBlock(
      iaGetItem.format!({
        identifier: 'a',
        other_fields: [],
        file_count: 0,
        files: [],
        num_reviews: 5,
        reviews,
      }),
    );
    expect(block.text).toBe(
      '# a\n**Identifier:** a\n\n**Files (0):**\n\n**Reviews (showing 2 of 5):**\n\n**Title:** \\*Best\\* #1\\\nsecond\n**Reviewer:** \\_user\\_ \\[link\\](x)\n**Stars:** 4/5\n**Date:** 2004-04-09 \\<raw>\n**Body:** Line 1\\\n\\<a href="https://example.org">x\\</a>\\\n\\> quote\\\n\\- item\n\n(empty review)',
    );
    expect(block.text.split('\n').some((line) => /^#+\s/.test(line) && line !== '# a')).toBe(false);
    expect(reviews[0]?.body).toBe('Line 1\n<a href="https://example.org">x</a>\n> quote\n- item');
  });

  it('renders capture URLs as links and escapes opaque resume keys', () => {
    const result = {
      snapshots: [{ timestamp: '20200101', replay_url: 'https://example.com/a_(b)' }],
      resume_key: '*opaque*',
    };
    expect(iaFindSnapshots.format!(result)).toEqual([
      { type: 'text', text: expect.stringContaining('](<https://example.com/a_(b)>)') },
    ]);
    expect(iaFindSnapshots.format!(result)).toEqual([
      { type: 'text', text: expect.stringContaining('**Resume Key:** \\*opaque\\*') },
    ]);
    expect(result.resume_key).toBe('*opaque*');
  });

  it('escapes full-text hit fields and snippets outside headings and tables without altering structured values', () => {
    const result = {
      total_matches: 12,
      next_offset: 2,
      hits: [
        {
          identifier: 'a_id',
          title: '*Title*\n# not a heading',
          creator: ['_Alice_', '[Bob](x)'],
          date: '1920 <raw>',
          file: 'dir/*vol* [1]_djvu.txt',
          snippets: ['*star* _u_ | col | <tag>\n> quote\n# h1\n1. item', 'back\\slash'],
        },
        {
          identifier: 'b',
          title: ['*One*', '<i>Two</i>'],
          snippets: [],
        },
      ],
    };
    const block = firstTextBlock(iaSearchFullText.format!(result));
    expect(block.text).toBe(
      '**Total Matches:** 12 (2 shown)\n**Next Offset:** 2\n\n\\*Title\\*\\\n\\# not a heading\n**Identifier:** a_id\n**Creator:**\n\n- \\_Alice\\_\n- \\[Bob\\](x)\n\n**Date:** 1920 \\<raw>\n**File:** dir/\\*vol\\* \\[1\\]\\_djvu.txt\n\n**Snippets:**\n\n- \\*star\\* \\_u\\_ \\| col \\| \\<tag>\\\n\\> quote\\\n\\# h1\\\n1\\. item\n- back\\slash\n\n## b\n**Title:**\n\n- \\*One\\*\n- \\<i>Two\\</i>\n\n**Identifier:** b\n',
    );
    expect(block.text.split('\n').some((line) => /^#+\s/.test(line) && line !== '## b')).toBe(
      false,
    );
    expect(result.hits[0]?.snippets[0]).toBe('*star* _u_ | col | <tag>\n> quote\n# h1\n1. item');
    expect(result.hits[0]?.title).toBe('*Title*\n# not a heading');
  });
});
