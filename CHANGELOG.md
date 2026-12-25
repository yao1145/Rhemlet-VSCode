# Changelog

All notable changes to `reactive-md-vscode` are documented in this file.

## [0.1.0] - 2026-12-25

### Added

- `.reactive.md` language registration (`reactive-md`), language configuration, and Markdown-based TextMate grammar covering reactive tags, attributes, `{{ ... }}` interpolations, LaTeX math, HTML comments, and fenced code blocks while leaving `.md` unchanged.
- Dedicated analysis worker thread backed by `reactive-md` Wasm V3 with automatic JavaScript fallback, per-document incremental sessions, cancellation, and revision tracking.
- Shared core modules for UTF-16 offset/position mapping (`LF`, `CRLF`, `CR`, CJK, emoji surrogate pairs), typed worker and webview message validation, diagnostic merging/deduplication with macro `relatedRanges`, and security primitives (CSP nonces, Workspace Trust guards, magic-byte-verified safe raster asset resolution with size/count budgets).
- Side-by-side live preview webview rendered via `reactive-md/react` with state preservation across edits, theme/locale controls, and cursor/block navigation.
- CSV and JSON dataset import command (`reactiveMd.importDataset`) producing typed `<dataset>` and `<data-table>` snapshots.
- Offline Interactive HTML, Static HTML, and on-demand PDF export commands (`reactiveMd.exportInteractiveHtml`, `reactiveMd.exportStaticHtml`, `reactiveMd.exportPdf`).
- Opt-in trusted Workspace Project Extensions support (`reactiveMd.enableProjectExtensions`, `reactiveMd.disableProjectExtensions`, `reactiveMd.reloadProjectExtensions`) with Restricted Mode enforcement for all 5 restricted configuration keys.
- Sample and benchmark documents under `examples/` and Vitest suites under `tests/` covering core and grammar behavior, exports and project extensions, VS Code host integration, the webview controller, and the worker/language service.

### Changed

- Added the optional `Interactive Preview` custom editor (`reactiveMd.editor`, priority `option`) to VS Code's editor type selector and **Reopen Editor With...** without duplicating the ReactiveMD label; `*.reactive.md` files still open in the text editor by default (`241e01d`, `a978de7`).
- Updated the bundled engine to `reactive-md` `0.12.2`.

### Fixed

- Matched the preview webview background to the VS Code editor background and updated HTML export backgrounds to match (`9dcf245`).
- Preserved component state in Interactive HTML exports and isolated project extension reloads per workspace root with serialized cache updates and workspace dependency validation (`0ecaf3c`).
- Resolved P1/P2 review findings and added unpacked VSIX end-to-end verification (`scripts/verify-vsix-e2e.mjs` and `scripts/check-vsix.mjs`): revision-locked preview-state export across the save dialog using real language-service config keys, immediate diagnostic and preview refresh after enabling V-Project extensions from an unpacked VSIX, bundled `playwright-core` PDF driver resolution and local browser detection, and consistent preview state across unfinished edits and panel reopen (`fae700d`).
- Handled inline Base64 raster images in VS Code diagnostics, preview, and HTML export with dedicated budgets, rendering embedded images via blob URLs in the webview and omitting repeated large source payloads from worker responses (`e8a14c0`).
- Switched live VS Code diagnostics and preview to tolerant parsing so recoverable syntax issues report warnings and render the current source while non-recoverable blocking errors keep the previous preview marked stale (`0890e47`).
