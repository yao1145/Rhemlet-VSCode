# ReactiveMD for VS Code

**English** · [中文](README-ch.md)

Author, diagnose, preview, and export interactive `.reactive.md` documents directly in VS Code. The extension bundles the ReactiveMD Wasm V3 compiler, JavaScript fallback, offline preview runtime, and standalone HTML exporter in a single VSIX with zero project dependencies.

## Installation

- **VS Code Marketplace**: Install extension `reactivemd.reactive-md-vscode` (publisher `reactivemd`, display name **ReactiveMD**) from the Extensions view, or run:

  ```sh
  code --install-extension reactivemd.reactive-md-vscode
  ```

- **GitHub Release `.vsix`**: Download `reactive-md-vscode-0.1.0.vsix` (and `reactive-md-vscode-0.1.0.vsix.sha256` for checksum verification) from [GitHub Releases](https://github.com/yao1145/ReactiveMD-VSCode/releases), then run:

  ```sh
  code --install-extension reactive-md-vscode-0.1.0.vsix
  ```

  You can also run **Extensions: Install from VSIX...** in VS Code's Command Palette and select the downloaded file.

## Quick Start

1. Open an empty folder in VS Code and create `demo.reactive.md`.
2. Paste this interactive snippet:

   ```markdown
   # Pricing Estimate

   <slider bind="units" label="Quantity" initial="10" min="1" max="50" step="1">
   <number bind="unitPrice" label="Unit price" initial="20">

   Total: **{{ units * unitPrice }}**
   ```

3. Click the **Open Preview to the Side** icon in the editor title bar (or run `ReactiveMD: Open Preview to the Side`).
   - Alternatively, use the editor type dropdown in the top-right corner of the editor (labeled `Text Editor` by default) and choose **`Interactive Preview`** (shown as `Interactive Preview - ReactiveMD`, or `Interactive Preview - ReactiveMD (Open to the Side)` to open it beside). Right-clicking the tab and choosing **Reopen Editor With... → Interactive Preview** works the same way. Switch back to `Text Editor` from the same dropdown to edit the source.
4. Move the slider and edit the text. Preview updates live while preserving compatible input values.
5. Introduce a typo such as `{{ unit }}`, inspect the diagnostic in the **Problems** panel, fix it to `{{ units }}`, and watch **Problems** clear.
6. Run `ReactiveMD: Export Interactive HTML` to save a self-contained HTML file. Disconnect from the network and open the exported HTML in any browser to verify that controls and formulas run fully offline.

## Features

- **Dedicated `.reactive.md` language support**: TextMate grammar covers reactive tags, attributes, `{{ ... }}` interpolations, LaTeX math (`$...$`, `$$...$$`), and fenced code blocks. Standard `.md` files retain VS Code's built-in Markdown association, and `*.reactive.md` opens in the text editor by default.
- **Incremental Wasm V3 analysis with JS fallback**: Each open document runs in its own incremental session inside a dedicated worker thread using the bundled Wasm V3 compiler, falling back to JavaScript when Wasm is unavailable or `reactiveMd.compiler.backend` is set to `"js"`.
- **Real-time side-by-side preview and custom editor**: Renders compiled documents with `reactive-md/react` on the VS Code editor background, preserves compatible control state across source edits, synchronizes cursor and block navigation, and renders inline Base64 raster images. Live preview uses tolerant parsing so recoverable unfinished syntax renders immediately with warning banners; non-recoverable blocking errors keep the last valid view marked stale. In addition to the standalone preview tab, a `priority: "option"` custom editor (`reactiveMd.editor`, display name `Interactive Preview`) can be selected from the editor type dropdown, with native `Ctrl+S` saving and preview/export commands supported while it is the active tab.
- **CSV / JSON dataset import**: `ReactiveMD: Import CSV / JSON Dataset` converts local CSV or JSON files into typed `<dataset>` and `<data-table>` snapshots opened in a new untitled editor buffer.
- **Diagnostics and authoring tools**: Uses tolerant parsing while editing and reports recoverable syntax issues as warnings. Documents with host function contracts and HTML/PDF exports require strict validation. Diagnostics use UTF-16 half-open ranges (handling LF, CRLF, CR, CJK text, and emoji surrogate pairs), preserve macro `definition`/`use` related locations, and provide completions, hover, signature help, definitions, references, rename, quick fixes, formatting, and document symbols.
- **Offline export**: Generates self-contained Interactive HTML, Static HTML, and on-demand PDF using either document initial values or the current preview state when its revision matches the active buffer. Interactive HTML exports validate and restore preview component state (including custom editor and project extension components) and lock the source revision across the save dialog.
- **Opt-in Workspace Project Extensions**: Trusted workspaces can explicitly enable local plugins and themes from `plugin/` and `theme/` directories (or a custom entry module) with per-root configuration isolation, serialized reloads, and immediate diagnostic and preview refresh after reload.

## Commands

| Command ID | Title | Availability |
| --- | --- | --- |
| `reactiveMd.openPreviewToSide` | ReactiveMD: Open Preview to the Side | Active `reactive-md` editor or `Interactive Preview` custom editor tab (also in editor title bar) |
| `reactiveMd.openPreview` | ReactiveMD: Open Preview | Active `reactive-md` editor or `Interactive Preview` custom editor |
| `reactiveMd.importDataset` | ReactiveMD: Import CSV / JSON Dataset | Always |
| `reactiveMd.exportInteractiveHtml` | ReactiveMD: Export Interactive HTML | Active `reactive-md` editor or `Interactive Preview` custom editor |
| `reactiveMd.exportStaticHtml` | ReactiveMD: Export Static HTML | Active `reactive-md` editor or `Interactive Preview` custom editor |
| `reactiveMd.exportPdf` | ReactiveMD: Export PDF | Active `reactive-md` editor or `Interactive Preview` custom editor |
| `reactiveMd.enableProjectExtensions` | ReactiveMD: Enable Project Extensions | Trusted workspace |
| `reactiveMd.disableProjectExtensions` | ReactiveMD: Disable Project Extensions | Always |
| `reactiveMd.reloadProjectExtensions` | ReactiveMD: Reload Project Extensions | Trusted workspace |
| `reactiveMd.showRuntimeInfo` | ReactiveMD: Show Compiler & Session Info | Always |

## Settings

| Setting | Type / Values | Default | Scope | Description |
| --- | --- | --- | --- | --- |
| `reactiveMd.compiler.backend` | `"auto"` \| `"wasm"` \| `"js"` | `"auto"` | User / Workspace | Compiler backend preference. `"auto"` uses Wasm V3 when available and falls back to JavaScript. |
| `reactiveMd.preview.colorScheme` | `"auto"` \| `"light"` \| `"dark"` | `"auto"` | User / Workspace | Color scheme used in the preview webview. |
| `reactiveMd.preview.locale` | `"auto"` \| `"en"` \| `"zh"` | `"auto"` | User / Workspace | UI locale for built-in controls and messages in preview and diagnostics. |
| `reactiveMd.preview.syncScroll` | `boolean` | `true` | User / Workspace | Keep editor cursor/scroll position synchronized with preview blocks. |
| `reactiveMd.export.defaultStateSource` | `"initial"` \| `"preview"` | `"initial"` | User / Workspace | State source used by default when exporting HTML or PDF. |
| `reactiveMd.export.assets` | `"inline"` \| `"omit"` | `"inline"` | User / Workspace | How referenced local raster assets are handled during HTML export. |
| `reactiveMd.pdf.format` | `"A4"` \| `"Letter"` | `"A4"` | User / Workspace | Paper format used for PDF export. |
| `reactiveMd.pdf.executablePath` | `string` | `""` | Resource (restricted) | Optional path to a Chromium/Chrome executable for PDF export. Ignored in Restricted Mode. |
| `reactiveMd.projectExtensions.enabled` | `boolean` | `false` | Resource (restricted) | Enable workspace-local plugins and themes. Requires a trusted workspace. |
| `reactiveMd.projectExtensions.pluginDir` | `string` | `"plugin"` | Resource (restricted) | Relative directory containing project-local plugins. Ignored in Restricted Mode. |
| `reactiveMd.projectExtensions.themeDir` | `string` | `"theme"` | Resource (restricted) | Relative directory containing project-local themes. Ignored in Restricted Mode. |
| `reactiveMd.projectExtensions.extensionsEntry` | `string` | `""` | Resource (restricted) | Optional relative path to a project extensions entry module. Ignored in Restricted Mode. |
| `reactiveMd.projectExtensions.defaultPreset` | `"default"` \| `"minimal"` \| `"none"` | `"default"` | Resource | Built-in ReactiveMD preset used when compiling project documents. |

## Security & Workspace Trust

Preview webviews enforce a strict Content Security Policy (`default-src 'none'`, `connect-src 'none'`, nonce-gated scripts) and validate every incoming message against the active document URI, open instance ID, configuration key, and revision.

Local image resolution accepts only relative PNG, JPEG, GIF, and WebP files verified by magic bytes inside the allowed workspace roots. Parent traversal (`..`), backslashes, absolute paths, drive letters, remote URLs (resolved as local files), control characters, SVGs (including SVG payloads disguised with a raster extension), and symlinks escaping the allowed roots are rejected as local file references. Individual local files are capped at 8 MiB, total embedded local assets at 24 MiB, and local asset count at 64. Inline `data:image/...;base64` raster images are handled separately through dedicated inline-image budgets in the engine and webview blob URLs.

Five settings are declared in `restrictedConfigurations` and ignored in Restricted Mode: `reactiveMd.projectExtensions.enabled`, `reactiveMd.projectExtensions.pluginDir`, `reactiveMd.projectExtensions.themeDir`, `reactiveMd.projectExtensions.extensionsEntry`, and `reactiveMd.pdf.executablePath`.

| Capability | Restricted Mode | Trusted Workspace |
| --- | --- | --- |
| Editing, syntax highlighting, diagnostics, completions | Available | Available |
| Side-by-side preview and custom editor with built-in components | Available | Available |
| CSV / JSON dataset import | Available | Available |
| Interactive HTML and Static HTML export | Available | Available |
| PDF export with auto-detected or Playwright Chromium | Available | Available |
| Workspace project extensions (`plugin/`, `theme/`, entry module) | Disabled | Available (opt-in) |
| Custom PDF browser binary (`reactiveMd.pdf.executablePath`) | Disabled | Available |

## PDF Export Setup

The extension ships `playwright-core` and renders static document views through `reactive-md/pdf`:

1. **Automatic browser detection**: Checks Playwright's installed Chromium first, then standard OS paths for Google Chrome, Microsoft Edge, and Chromium. Detection and rendering work in both Restricted Mode and trusted workspaces using the extension-bundled `playwright-core`.
2. **Playwright Chromium**: If no local Chromium-family browser is installed, run `npx playwright@1.64.1 install chromium` (matching the bundled `playwright-core` version).
3. **Custom executable (Trusted Mode)**: Set `reactiveMd.pdf.executablePath` to point to a specific Chrome or Chromium binary.
4. **Browser print fallback**: Run `ReactiveMD: Export Static HTML`, open the exported file in any browser, and print to PDF (`Ctrl+P` / `Cmd+P`).

## Project Extensions

Project extensions build a preview and an offline bundle, including for theme-only projects. Install the following dependencies in the trusted workspace before enabling the extension directories or a custom entry module (`reactiveMd.projectExtensions.extensionsEntry`).

```sh
npm install -D vite@^8 reactive-md@0.12.2 react@^19 react-dom@^19
```

## Building from Source

Requires Node.js `>=22.12.0` (CI uses Node 24) and npm.

```sh
npm ci
npm run check
npm run package:vsix
```

- `npm run check` verifies the pinned vendor tarball (`check:vendor`), runs TypeScript type checks (`typecheck`), builds `dist/` (`build` produces `extension.cjs`, the analysis worker and Wasm binary, webview assets, and offline export assets), and runs the Vitest suites (`test`).
- `npm run package:vsix` runs `check:vendor`, `build`, and `vsce package` to produce `reactive-md-vscode-<version>.vsix`.

Optional release checks used in GitHub Actions CI:

```sh
npx vsce package --githubBranch main
node scripts/check-vsix.mjs reactive-md-vscode-0.1.0.vsix
npx --yes playwright@1.64.1 install chromium
node scripts/verify-vsix-e2e.mjs reactive-md-vscode-0.1.0.vsix
```

`verify-vsix-e2e.mjs` runs headless Chromium and a pure Node harness that loads the unpacked `dist/extension.cjs` (no VS Code GUI or display server needed). It expects `ReactiveMD` (containing `examples/p4-discount-selector`) and `RMD-Market` (containing `theme/sci-fi`) checked out as sibling directories next to this repository, and writes `../artifacts/vsix-e2e-report.json`.

## Known Limitations

- Designed for VS Code desktop (`^1.96.0`, Node `>=22.12.0`). Local files and untitled buffers with the `ReactiveMD` language ID are supported.
- PDF export requires a local Chrome, Edge, or Chromium binary (or `npx playwright@1.64.1 install chromium`); Interactive and Static HTML exports have no external browser dependency.
- Document-level imports convert CSV and JSON files into embedded snapshots; subsequent changes to the source data file require re-importing.
- Project extensions require workspace trust, explicit opt-in and the project dependencies listed above.

## Feedback

Report bugs, grammar issues, or feature requests at [github.com/yao1145/ReactiveMD-VSCode/issues](https://github.com/yao1145/ReactiveMD-VSCode/issues) or [github.com/yao1145/ReactiveMD/issues](https://github.com/yao1145/ReactiveMD/issues).
