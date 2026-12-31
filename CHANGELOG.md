# Changelog

All notable changes to `rhemlet-vscode` are documented in this file.

## [0.2.0] - 2026-12-31

### Changed

- Updated the bundled engine to `@rhemlet/engine` `0.13.0`, bringing `v1` syntax support while retaining compatibility with `local-draft-4` documents.

### Tests

- Updated the VS Code host integration test (`tests/vscode-host-integration.test.ts`) and unpacked VSIX end-to-end verification (`scripts/verify-vsix-e2e.mjs`) to use `v1` syntax headers and state metadata alongside legacy inputs.

## [0.1.1] - 2026-12-27

### Added

- Offered **Rhemlet Preview** (`rhemlet.editor`, renamed from `Interactive Preview`) for `*.md` files alongside `*.rmd` in the editor type selector and **Reopen Editor With...**, with `*.md` still opening in the text editor by default.
- Enabled word wrap by default in `rhemlet` source editors.
- Added startup migration of the user-level `files.associations` entry `"*.md": "reactive-md"` to `"rhemlet"` when the legacy ReactiveMD extension is absent, preserving other associations and explicit `markdown` choices.

### Changed

- Preserved single line breaks in prose during preview, worker analysis, and Interactive/Static HTML export (`markdownBreaks: true`), while blank lines start new paragraphs.

### Fixed

- Resolved preview-to-source clicks and source-to-preview reveals to the exact authored line within multi-line prose paragraphs using explicit line breaks, and scrolled long deferred-render prose instantly to keep the target line in view.

## [0.1.0] - 2026-12-25

### Added

- `.rmd` language registration (`rhemlet`), language configuration, and Markdown-based TextMate grammar covering reactive tags, attributes, `{{ ... }}` interpolations, LaTeX math, HTML comments, and fenced code blocks while leaving `.md` unchanged by default.
- Dedicated analysis worker thread backed by `@rhemlet/engine` Wasm V3 with automatic JavaScript fallback, per-document incremental sessions, cancellation, and revision tracking.
- Shared core modules for UTF-16 offset/position mapping (`LF`, `CRLF`, `CR`, CJK, emoji surrogate pairs), typed worker and webview message validation, diagnostic merging/deduplication with macro `relatedRanges`, and security primitives (CSP nonces, Workspace Trust guards, magic-byte-verified safe raster asset resolution with size/count budgets).
- Side-by-side live preview webview rendered via `@rhemlet/engine/react` with state preservation across edits, theme/locale controls, and cursor/block navigation.
- CSV and JSON dataset import command (`rhemlet.importDataset`) producing typed `<dataset>` and `<data-table>` snapshots.
- Offline Interactive HTML, Static HTML, and on-demand PDF export commands (`rhemlet.exportInteractiveHtml`, `rhemlet.exportStaticHtml`, `rhemlet.exportPdf`).
- Opt-in trusted Workspace Project Extensions support (`rhemlet.enableProjectExtensions`, `rhemlet.disableProjectExtensions`, `rhemlet.reloadProjectExtensions`) with Restricted Mode enforcement for all 5 restricted configuration keys.
- Sample and benchmark documents under `examples/` and Vitest suites under `tests/` covering core and grammar behavior, exports and project extensions, VS Code host integration, the webview controller, and the worker/language service.

### Changed

- Added the optional `Interactive Preview` custom editor (`rhemlet.editor`, priority `option`) to VS Code's editor type selector and **Reopen Editor With...** without duplicating the Rhemlet label; `*.rmd` files still open in the text editor by default (`241e01d`, `a978de7`).
- Updated the bundled engine to `@rhemlet/engine` `0.12.2`.

### Fixed

- Matched the preview webview background to the VS Code editor background and updated HTML export backgrounds to match (`9dcf245`).
- Preserved component state in Interactive HTML exports and isolated project extension reloads per workspace root with serialized cache updates and workspace dependency validation (`0ecaf3c`).
- Resolved P1/P2 review findings and added unpacked VSIX end-to-end verification (`scripts/verify-vsix-e2e.mjs` and `scripts/check-vsix.mjs`): revision-locked preview-state export across the save dialog using real language-service config keys, immediate diagnostic and preview refresh after enabling V-Project extensions from an unpacked VSIX, bundled `playwright-core` PDF driver resolution and local browser detection, and consistent preview state across unfinished edits and panel reopen (`fae700d`).
- Handled inline Base64 raster images in VS Code diagnostics, preview, and HTML export with dedicated budgets, rendering embedded images via blob URLs in the webview and omitting repeated large source payloads from worker responses (`e8a14c0`).
- Switched live VS Code diagnostics and preview to tolerant parsing so recoverable syntax issues report warnings and render the current source while non-recoverable blocking errors keep the previous preview marked stale (`0890e47`).
