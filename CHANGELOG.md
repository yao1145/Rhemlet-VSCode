# Changelog

All notable changes to `reactive-md-vscode` are documented in this file.

## [0.1.0] - 2026-12-23

### Added

- `.reactive.md` language registration (`reactive-md`), language configuration, and Markdown-based TextMate grammar covering reactive tags, attributes, `{{ ... }}` interpolations, LaTeX math, HTML comments, and fenced code blocks while leaving `.md` unchanged.
- Dedicated analysis worker thread backed by `reactive-md` Wasm V3 with automatic JavaScript fallback, per-document incremental sessions, cancellation, and revision tracking.
- Shared core modules for UTF-16 offset/position mapping (`LF`, `CRLF`, `CR`, CJK, emoji surrogate pairs), typed worker and webview message validation, diagnostic merging/deduplication with macro `relatedRanges`, and security primitives (CSP nonces, Workspace Trust guards, magic-byte-verified safe raster asset resolution with size/count budgets).
- Side-by-side live preview webview rendered via `reactive-md/react` with state preservation across edits, theme/locale controls, and cursor/block navigation.
- CSV and JSON dataset import command (`reactiveMd.importDataset`) producing typed `<dataset>` and `<data-table>` snapshots.
- Offline Interactive HTML, Static HTML, and on-demand PDF export commands (`reactiveMd.exportInteractiveHtml`, `reactiveMd.exportStaticHtml`, `reactiveMd.exportPdf`).
- Opt-in trusted Workspace Project Extensions support (`reactiveMd.enableProjectExtensions`, `reactiveMd.disableProjectExtensions`, `reactiveMd.reloadProjectExtensions`) with Restricted Mode enforcement for all 5 restricted configuration keys.
- Sample and benchmark documents under `examples/` and unit/grammar tests under `tests/core-and-grammar.test.ts`.
