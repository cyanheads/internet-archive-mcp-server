# internet-archive-mcp-server - Directory Structure

Generated on: 2027-01-02 00:18:44

```text
internet-archive-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── copy-pdf-cmaps.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── internet-archive-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   ├── input-handling.ts
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       └── index.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── ia-item.resource.ts
│   │   │       └── index.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── ia-find-snapshots.tool.ts
│   │       │   ├── ia-get-item.tool.ts
│   │       │   ├── ia-get-snapshot.tool.ts
│   │       │   ├── ia-get-text.tool.ts
│   │       │   ├── ia-search-broadcasts.tool.ts
│   │       │   ├── ia-search-full-text.tool.ts
│   │       │   ├── ia-search-inside.tool.ts
│   │       │   ├── ia-search-items.tool.ts
│   │       │   └── index.ts
│   │       ├── labelled-field.ts
│   │       ├── page-size.ts
│   │       └── search-filters.ts
│   ├── services/
│   │   ├── archive-metadata/
│   │   │   ├── archive-metadata-service.ts
│   │   │   ├── book-reader.ts
│   │   │   ├── item-reference.ts
│   │   │   ├── manifest.ts
│   │   │   ├── read-text-page.ts
│   │   │   ├── scan-page.ts
│   │   │   └── types.ts
│   │   ├── archive-search/
│   │   │   ├── archive-search-service.ts
│   │   │   ├── broadcasts.ts
│   │   │   ├── full-text.ts
│   │   │   ├── ignored-search-term.ts
│   │   │   ├── language-spellings.ts
│   │   │   ├── search-query.ts
│   │   │   ├── types.ts
│   │   │   └── without-favorites.ts
│   │   ├── wayback/
│   │   │   ├── cdx-page.ts
│   │   │   ├── cdx-path-filter.ts
│   │   │   ├── cdx-revisits.ts
│   │   │   ├── html-charset.ts
│   │   │   ├── pdf-snapshot.ts
│   │   │   ├── read-replay.ts
│   │   │   ├── replay-page.ts
│   │   │   ├── types.ts
│   │   │   ├── wayback-capture-url.ts
│   │   │   ├── wayback-pacing.ts
│   │   │   ├── wayback-service.ts
│   │   │   └── wayback-timestamp.ts
│   │   ├── call-deadline.ts
│   │   ├── html-entities.ts
│   │   ├── html-text.ts
│   │   ├── normalize-quotes.ts
│   │   ├── phrase-matcher.ts
│   │   ├── scan-storage.ts
│   │   ├── string-or-list.ts
│   │   └── upstream-errors.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   └── cdx-revisit-captures.ts
│   ├── fuzz/
│   │   └── ia-get-item.fuzz.test.ts
│   ├── helpers/
│   │   ├── cpu-time.ts
│   │   ├── fetch-responders.ts
│   │   ├── first-text-block.ts
│   │   ├── immediate-wayback.ts
│   │   ├── run-tool-contract.ts
│   │   └── test-pdf.ts
│   ├── integration/
│   │   ├── archive-metadata-failures.int.test.ts
│   │   ├── call-deadline-config.int.test.ts
│   │   ├── ia-get-item-contract.int.test.ts
│   │   ├── ia-get-text-leaf.int.test.ts
│   │   ├── ia-search-broadcasts-contract.int.test.ts
│   │   ├── ia-search-full-text-contract.int.test.ts
│   │   ├── ia-search-inside-contract.int.test.ts
│   │   ├── ia-search-items-contract.int.test.ts
│   │   ├── wayback-contract.int.test.ts
│   │   ├── wayback-history.int.test.ts
│   │   └── wayback-pacing.int.test.ts
│   ├── prompts/
│   ├── resources/
│   │   └── ia-item.resource.test.ts
│   ├── scripts/
│   │   └── bundle-agent-docs.test.ts
│   ├── services/
│   │   ├── archive-metadata-service.test.ts
│   │   ├── call-deadline.test.ts
│   │   ├── cdx-path-filter.test.ts
│   │   ├── cdx-revisits.test.ts
│   │   ├── full-text-cooldown.test.ts
│   │   ├── html-text.test.ts
│   │   ├── item-reference.test.ts
│   │   ├── language-spellings.test.ts
│   │   ├── normalize-quotes.test.ts
│   │   ├── pdf-snapshot.test.ts
│   │   ├── phrase-matcher.test.ts
│   │   ├── upstream-errors.test.ts
│   │   ├── wayback-capture-url.test.ts
│   │   ├── wayback-content.test.ts
│   │   ├── wayback-redirects.test.ts
│   │   ├── wayback-service.test.ts
│   │   └── wayback-timestamp.test.ts
│   ├── smoke/
│   │   └── definitions.smoke.test.ts
│   └── tools/
│       ├── definition-language.test.ts
│       ├── ia-find-snapshots.tool.test.ts
│       ├── ia-get-item.tool.test.ts
│       ├── ia-get-snapshot.tool.test.ts
│       ├── ia-get-text.tool.test.ts
│       ├── ia-search-full-text.tool.test.ts
│       ├── ia-search-inside.tool.test.ts
│       ├── ia-search-items.tool.test.ts
│       ├── labelled-field.test.ts
│       └── markdown-format.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
