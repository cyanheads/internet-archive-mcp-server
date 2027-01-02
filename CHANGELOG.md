# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.9.2](changelog/0.9.x/0.9.2.md) — 2027-01-01

ia_find_snapshots falls back to Availability during Wayback pauses and settles capped revisit lookups, while ia_search_full_text honors shared Retry-After cooldowns.

## [0.9.1](changelog/0.9.x/0.9.1.md) — 2027-01-01

Wayback requests share retry waits, and history can recover time groups hidden by unresolved revisits.

## [0.9.0](changelog/0.9.x/0.9.0.md) — 2026-12-29

Search TV captions and radio transcripts by phrase and air date. Wayback history recovers captures hidden by revisits, and archived PDFs can use bundled CJK character maps.

## [0.8.2](changelog/0.8.x/0.8.2.md) — 2026-12-23

Extract text from archived Wayback PDFs, resolve CDX revisits and wildcards, add relevance sort and metadata_fields to search, and read SubRip/WebVTT captions.

## [0.8.1](changelog/0.8.x/0.8.1.md) — 2026-12-22

Page Wayback history newest first and read OCR from a specific scan.

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-12-16

Add cross-item full-text search, replay-first Wayback date lookups, and case-insensitive identifier recovery.

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-12-14 · ⚠️ Breaking

Search book OCR for page citations and read Wayback captures beyond the first 4 MiB.

## [0.6.5](changelog/0.6.x/0.6.5.md) — 2026-12-09

ia_get_snapshot as_archived reads a capture as archived and reports an archived redirect's target, ia_get_item returns nine provenance fields, and wildcard URLs, sort keys, and several notices that misdirected callers are fixed. Adds opt-in usage reports.

## [0.6.4](changelog/0.6.x/0.6.4.md) — 2026-11-29

ia_find_snapshots filters history by media type, ia_get_snapshot starts a page at the first match of a phrase, and ia_search_items rows carry avg_rating and num_reviews. A wildcard url's resume_key continues the same filtered listing alone, and a sort direction in capitals no longer sorts the wrong way.

## [0.6.3](changelog/0.6.x/0.6.3.md) — 2026-11-26

ia_get_text reads an item's file list instead of its whole record, and dot-segment identifiers fail as item_not_found. Refused redirect chains fail under each tool's declared reason. Snapshot text and item descriptions join inline tags and leave out hidden content and templates.

## [0.6.2](changelog/0.6.x/0.6.2.md) — 2026-11-22

ia_get_snapshot returns an archived page's text in lines and, with include_links, its links; ia_get_text finds a phrase; ia_find_snapshots collapses by digest or URL; items return upload dates, runtime, and track details; list-valued item fields no longer fail ia_get_item.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-11-21

ia_get_snapshot follows a replay's redirects itself, up to 10 and on Wayback Machine hosts only, naming each archived redirect in a notice; redirects that reach no readable capture are no_snapshot_available with the redirect and its ending named.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-11-17 · ⚠️ Breaking

A Wayback capture URL passed as url is read as the page it archives; one deadline bounds each tool call; ia_find_snapshots closest mode reads an omitted timestamp as the latest capture; list-valued fields keep their value boundaries in content[].

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-11-12

ia_get_snapshot pages long captures and reads non-HTML text as stored; Wayback timestamps accept ISO 8601; archive.org item URLs work as identifiers; ia_get_item returns catalog fields; ia_get_text reads any text file of a multi-file item.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-10-28

Publish an Internet Archive research guide over MCP and preserve SDK runtime modules in desktop bundles.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-10-24

Text continuation and complete capture paging

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-10-12 · ⚠️ Breaking · 🛡️ Security

Upstream failures on every tool surface as declared errors; ia_get_text reads one page at a time with a capped max_chars; over-cap rows, max_files, and limit are served at the cap; search rows drop fav- lists and cap creators; the hosted endpoint is listed.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-10-07

Refresh the framework and container build; tool errors now include a request ID.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-09-24 · 🛡️ Security

Snapshot text extraction rewritten for linear time, correct decoding, and a 4 MiB read limit; snapshots report the capture Wayback served, closest lookups fall back to CDX, and blank inputs, unknown mediatype values, and upstream failures surface as declared errors

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-09-24

ia_get_item pages its file manifest (50 files by default) with max_files, file_offset, and a format filter, accepts multi-language items, and service-thrown errors now forward their declared recovery hints

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-09-19

MCP_SESSION_MODE defaults to stateless everywhere, ia_find_snapshots history-mode pagination surfaces its resume key instead of two fabricated snapshots, and mcp-ts-core ^0.12.3 to ^0.13.6 lands the skill-tree move, a sessionMode option, and error severity/thrownBy metadata

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-08-21

ia_get_text restricted downloads consistently throw the declared download_forbidden contract with recovery hint on the wire (#7, #12); mcp-ts-core ^0.10.6 → ^0.12.3 (SDK v2 dual-era serving, strict tool inputs, supply-chain guard, Bun 1.4 Docker, TypeScript 7); smoke/integration/fuzz suites + community health files

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-12

mcp-ts-core ^0.10.6 adoption — ia_find_snapshots truncation enrichment, explicit name/title identity, MCPB bundle agent-doc stripping, Docker healthcheck and version label

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-06

SSRF guard fix for http:// Wayback URLs, dark-item error for ia_get_item, exact-timestamp 404 → no_snapshot_available contract, resolved_status description clarification

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-05 · 🛡️ Security

Initial public release — 5 tools, 1 resource over the Wayback Machine CDX/Availability and IA Search/Metadata APIs, with Solr injection prevention, Wayback SSRF guard, and output cap
