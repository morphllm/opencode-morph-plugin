# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **OpenCode V2 support** via a `./server` package export. V2 rejected the V1 entry with `Plugin must export a default definition with an id and an effect or setup function`. The new entry registers `morph_edit`, `warpgrep_codebase_search` and `warpgrep_github_search` through `ctx.tool.transform` and appends the routing hints through the `session` `context` hook. Its default export also carries `server` (the V1 plugin), because V1 hosts prefer a `./server` export over `main`. The `.` entry is unchanged. Compaction and TUI tool titles are V1-only for now.

### Changed

- **The `apiKey` plugin option now wins over `MORPH_API_KEY`.** A stale key exported in a shell profile reached background services (OpenCode V2's service, T3 Code) and every tool call returned 401 even with a valid key in config.

### Fixed

- **WarpGrep calls that send `query` instead of `search_term`** work: `query` and `search_string` are renamed before the tool runs. OpenCode V2 rejected them with `Invalid arguments for tool`; V1 silently searched for `undefined`.
- **Startup hang without `MORPH_API_KEY`** — plugin init awaited `client.config.get()` while OpenCode/Kilo were still resolving config, deadlocking startup ([#28](https://github.com/morphllm/opencode-morph-plugin/issues/28)). The config-file key is now read from plugin options, which the host passes at init: `"plugin": [["@morphllm/opencode-morph-plugin", { "apiKey": "sk-..." }]]`. The old top-level `"morph": { "apiKey" }` form never reached the plugin (OpenCode strips unknown keys) and makes Kilo reject the config file.

## [2.0.3] - 2026-03-16

### Fixed

- **npm package metadata** — repository, homepage, and bugs URLs now point to `morphllm/opencode-morph-plugin` (previously pointed to forked `JRedeker/opencode-morph-fast-apply`)
- **npm README** — updated to include Public Repo Context tool and current installation instructions

## [2.0.0] - 2026-03-09

### Added

- **Public Repo Context** (`warpgrep_github_search`) — grounded context search for public GitHub repos without cloning
- **Resolver-style failures** — wrong repo locators now return `Did you mean ...` suggestions

### Changed

- Major version bump for new tool additions and API surface changes

## [1.8.1] - 2026-03-07

### Changed

- **Stable instruction path guidance** — installation docs now prefer `~/.config/opencode/instructions/morph-tools.md` as the primary OpenCode instruction path, with the packaged `node_modules/...` path documented as a fallback for direct installs.
- **Canonical routing policy wording** — `instructions/morph-tools.md` now explicitly documents that `morph_edit` guidance belongs in always-on instructions, not a skill.
- **Documentation alignment** — tests now verify the preferred stable instruction path and the canonical always-on policy language so README/instruction guidance does not drift.

## [1.8.0] - 2026-03-06

### Added

- **Packaged always-on instruction** — `instructions/morph-tools.md` now ships with the plugin so OpenCode can load reliable `morph_edit` tool-selection guidance through the `instructions` array.
- **Packaging coverage** — package metadata now includes the `instructions/` directory and tests verify the shipped instruction path is documented.

### Changed

- **Installation docs** now recommend adding the packaged always-on instruction to global OpenCode config for more reliable `morph_edit` selection.

## [1.7.0] - 2026-03-05

### Changed

- **Self-contained tool description**: All agent guidance (decision table, marker rules, disambiguation, fallback) is now embedded directly in the `morph_edit` tool description. No external skill or instructions file needed.

### Removed

- **Skill pattern**: Deleted `skills/morph/SKILL.md` — the skill added a round-trip and split-brain problem where guidance lived in multiple places
- **Legacy instructions**: Deleted `MORPH_INSTRUCTIONS.md` — redundant with the tool description; the README serves as human-readable docs
- **`MORPH_SKILL_LOAD_HINT` export**: Agents no longer need to load a skill before using `morph_edit`
- **Skill hint test**: Removed the regression test for the now-deleted skill hint

## [1.6.0] - 2026-02-22

### Added

- **Input normalization**: `normalizeCodeEditInput()` strips markdown fences from LLM-wrapped `code_edit` to prevent Morph API confusion
- **Marker leakage guard**: Post-merge validation detects when Morph treats `// ... existing code ...` markers as literal text instead of expanding them — aborts file write and returns actionable error
- **Catastrophic truncation guard**: Dual-metric validation (>60% char loss AND >50% line loss) prevents silent data loss from failed merges
- **Structured error recovery**: Guard failures include specific metrics, explanations, and 3 actionable recovery options
- **TUI titles for guard failures**: `tool.execute.after` hook now shows branded titles like `Morph: blocked (marker leakage)` and `Morph: blocked (truncation)`
- **Test suite**: 32 tests covering normalization, marker leakage logic, and truncation detection edge cases

### Changed

- **`EXISTING_CODE_MARKER` constant**: Extracted to module-level export for consistency and testability
- **Guard logging**: Both post-merge guards emit diagnostic `warn`-level logs before returning errors
- **Hardcoded marker strings**: All references to `"// ... existing code ..."` now use the `EXISTING_CODE_MARKER` constant

## [1.5.0] - 2026-02-04

### Added

- **Custom TUI display**: Uses `tool.execute.after` hook to show branded titles like `Morph: src/file.ts +15/-3 (450ms)`
- **API timing**: Tracks and displays Morph API response time in output
- **Structured metadata**: Adds provider, version, and model info to tool metadata for future TUI enhancements

### Changed

- **Output format**: Now includes API timing in milliseconds for performance visibility

## [1.4.0] - 2026-02-04

### Added

- **Readonly agent protection**: Blocks `morph_edit` in `plan` and `explore` agents to prevent accidental file modifications in read-only modes
- **Environment override**: `MORPH_ALLOW_READONLY_AGENTS=true` to bypass readonly protection when needed
- **Usage guidelines in tool description**: Helps AI choose between `morph_edit` and native `edit` tool

### Changed

- **Structured logging**: Replaced `console.log`/`console.warn` with `client.app.log()` SDK method
- **Stderr fallback**: Falls back to `process.stderr.write()` if SDK logging fails
- **Improved documentation**: Reorganized MORPH_INSTRUCTIONS.md with clearer tool selection guidance

### Fixed

- **JSON output pollution**: Plugin no longer writes to stdout during initialization, fixing compatibility with `opencode export` and other tools that parse JSON output (e.g., tokenscope)

## [1.3.0] - 2025-01-15

### Added

- Pre-flight marker validation to prevent accidental file corruption
- Warning for files >10 lines edited without `// ... existing code ...` markers

### Fixed

- Console warning that leaked into user input area

## [1.2.0] - 2025-01-10

### Changed

- Aligned tool schema with Morph official spec
- Reduced instruction size by 72%

## [1.1.0] - 2025-01-05

### Added

- MIT license
- Improved README for GitHub publication

### Changed

- Updated installation docs to use plugin array config

## [1.0.0] - 2025-01-01

### Added

- Initial release
- Morph Fast Apply API integration
- `morph_edit` tool for efficient partial file edits
- Unified diff output with change statistics
