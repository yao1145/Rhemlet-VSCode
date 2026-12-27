# Rhemlet for VS Code

**English** · [中文](README-ch.md)

Author, diagnose, preview, and export interactive `.rmd` documents directly in VS Code. The extension bundles the Rhemlet Wasm V3 compiler, JavaScript fallback, offline preview runtime, and standalone HTML exporter in a single VSIX with zero project dependencies.

## Installation

- **VS Code Marketplace (after publication)**: Install extension `rhemlet.rhemlet-vscode` (publisher `rhemlet`, display name **Rhemlet for VS Code**) from the Extensions view, or run:

  ```sh
  code --install-extension rhemlet.rhemlet-vscode
  ```

- **GitHub Release `.vsix`**: Download `rhemlet-vscode-0.1.1.vsix` (and `rhemlet-vscode-0.1.1.vsix.sha256` for checksum verification) from [GitHub Releases](https://github.com/yao1145/Rhemlet-VSCode/releases), then run:

  ```sh
  code --install-extension rhemlet-vscode-0.1.1.vsix
  ```

  You can also run **Extensions: Install from VSIX...** in VS Code's Command Palette and select the downloaded file.

## Moving from ReactiveMD

Existing `*.reactive.md` files open in Rhemlet without renaming. New files use `.rmd`. If you also use R Markdown, choose the intended language in VS Code or set a **workspace** association for the relevant directory. Rhemlet leaves documents in R Markdown mode alone unless you explicitly open a Rhemlet preview.

You can open any `.md` file in Rhemlet Preview. To edit Markdown in Rhemlet mode by default, add `"*.md": "rhemlet"` to `files.associations` in your user settings. When the old extension is disabled or uninstalled, Rhemlet automatically migrates the user association `"*.md": "reactive-md"` to `"rhemlet"` at startup.

The extension ID changed from `reactivemd.reactive-md-vscode` to `rhemlet.rhemlet-vscode`. Install the new extension separately; use the locally built VSIX if the new Marketplace listing is not live yet. Replace `reactiveMd.*` with `rhemlet.*` in keybindings and settings, `reactive-md` with `rhemlet` in language-specific overrides, and `reactiveMd.editor` with `rhemlet.editor` in editor associations. Old command IDs still work if the old extension is disabled. Existing compiler, preview, export, paper-format and preset preferences are read unless you explicitly set the new key. For a trusted project, review and set the new extension/plugin paths, opt-in flag and custom PDF executable before using them; these executable settings are not inherited.

## Quick Start

1. Open an empty folder in VS Code and create `demo.rmd`.
2. Paste this interactive snippet:

   ```markdown
   # Pricing Estimate

   <slider bind="units" label="Quantity" initial="10" min="1" max="50" step="1">
   <number bind="unitPrice" label="Unit price" initial="20">

   Total: **{{ units * unitPrice }}**
   ```

3. Click the **Open Preview to the Side** icon in the editor title bar (or run `Rhemlet: Open Preview to the Side`).
   - For `.md` and `.rmd` files, choose **Rhemlet Preview** from the `Text Editor` dropdown or **Reopen Editor With...** on the tab. Use `Set Default for '*.md'` to open Markdown files in this preview by default. Switch back to `Text Editor` to edit the source.
4. Move the slider and edit the text. Preview updates live while preserving compatible input values.
5. Introduce a typo such as `{{ unit }}`, inspect the diagnostic in the **Problems** panel, fix it to `{{ units }}`, and watch **Problems** clear.
6. Run `Rhemlet: Export Interactive HTML` to save a self-contained HTML file. Disconnect from the network and open the exported HTML in any browser to verify that controls and formulas run fully offline.

## Features

- **Source and preview**: Rhemlet mode wraps source lines to the editor width by default. Preview and export preserve single line breaks in prose and start new paragraphs at blank lines. TextMate highlighting covers reactive tags, attributes, `{{ ... }}` interpolations, LaTeX math, and fenced code blocks.
- **Incremental Wasm V3 analysis with JS fallback**: Each open document runs in its own incremental session inside a dedicated worker thread using the bundled Wasm V3 compiler, falling back to JavaScript when Wasm is unavailable or `rhemlet.compiler.backend` is set to `"js"`.
- **Real-time side-by-side preview and custom editor**: Renders compiled documents with `@rhemlet/engine/react` on the VS Code editor background, preserves compatible control state across source edits, synchronizes cursor and block navigation, and renders inline Base64 raster images. Live preview uses tolerant parsing so recoverable unfinished syntax renders immediately with warning banners; non-recoverable blocking errors keep the last valid view marked stale. In addition to the standalone preview tab, a `priority: "option"` custom editor (`rhemlet.editor`, display name `Rhemlet Preview`) can be selected from the editor type dropdown, with native `Ctrl+S` saving and preview/export commands supported while it is the active tab.
- **CSV / JSON dataset import**: `Rhemlet: Import CSV / JSON Dataset` converts local CSV or JSON files into typed `<dataset>` and `<data-table>` snapshots opened in a new untitled editor buffer.
- **Diagnostics and authoring tools**: Uses tolerant parsing while editing and reports recoverable syntax issues as warnings. Documents with host function contracts and HTML/PDF exports require strict validation. Diagnostics use UTF-16 half-open ranges (handling LF, CRLF, CR, CJK text, and emoji surrogate pairs), preserve macro `definition`/`use` related locations, and provide completions, hover, signature help, definitions, references, rename, quick fixes, formatting, and document symbols.
- **Offline export**: Generates self-contained Interactive HTML, Static HTML, and on-demand PDF using either document initial values or the current preview state when its revision matches the active buffer. Interactive HTML exports validate and restore preview component state (including custom editor and project extension components) and lock the source revision across the save dialog.
- **Opt-in Workspace Project Extensions**: Trusted workspaces can explicitly enable local plugins and themes from `plugin/` and `theme/` directories (or a custom entry module) with per-root configuration isolation, serialized reloads, and immediate diagnostic and preview refresh after reload.

## Commands

| Command ID | Title | Availability |
| --- | --- | --- |
| `rhemlet.openPreviewToSide` | Rhemlet: Open Preview to the Side | Active `rhemlet` editor or `Rhemlet Preview` custom editor tab (also in editor title bar) |
| `rhemlet.openPreview` | Rhemlet: Open Preview | Active `rhemlet` editor or `Rhemlet Preview` custom editor |
| `rhemlet.importDataset` | Rhemlet: Import CSV / JSON Dataset | Always |
| `rhemlet.exportInteractiveHtml` | Rhemlet: Export Interactive HTML | Active `rhemlet` editor or `Rhemlet Preview` custom editor |
| `rhemlet.exportStaticHtml` | Rhemlet: Export Static HTML | Active `rhemlet` editor or `Rhemlet Preview` custom editor |
| `rhemlet.exportPdf` | Rhemlet: Export PDF | Active `rhemlet` editor or `Rhemlet Preview` custom editor |
| `rhemlet.enableProjectExtensions` | Rhemlet: Enable Project Extensions | Trusted workspace |
| `rhemlet.disableProjectExtensions` | Rhemlet: Disable Project Extensions | Always |
| `rhemlet.reloadProjectExtensions` | Rhemlet: Reload Project Extensions | Trusted workspace |
| `rhemlet.showRuntimeInfo` | Rhemlet: Show Compiler & Session Info | Always |

## Settings

| Setting | Type / Values | Default | Scope | Description |
| --- | --- | --- | --- | --- |
| `rhemlet.compiler.backend` | `"auto"` \| `"wasm"` \| `"js"` | `"auto"` | User / Workspace | Compiler backend preference. `"auto"` uses Wasm V3 when available and falls back to JavaScript. |
| `rhemlet.preview.colorScheme` | `"auto"` \| `"light"` \| `"dark"` | `"auto"` | User / Workspace | Color scheme used in the preview webview. |
| `rhemlet.preview.locale` | `"auto"` \| `"en"` \| `"zh"` | `"auto"` | User / Workspace | UI locale for built-in controls and messages in preview and diagnostics. |
| `rhemlet.preview.syncScroll` | `boolean` | `true` | User / Workspace | Keep editor cursor/scroll position synchronized with preview blocks. |
| `rhemlet.export.defaultStateSource` | `"initial"` \| `"preview"` | `"initial"` | User / Workspace | State source used by default when exporting HTML or PDF. |
| `rhemlet.export.assets` | `"inline"` \| `"omit"` | `"inline"` | User / Workspace | How referenced local raster assets are handled during HTML export. |
| `rhemlet.pdf.format` | `"A4"` \| `"Letter"` | `"A4"` | User / Workspace | Paper format used for PDF export. |
| `rhemlet.pdf.executablePath` | `string` | `""` | Resource (restricted) | Optional path to a Chromium/Chrome executable for PDF export. Ignored in Restricted Mode. |
| `rhemlet.projectExtensions.enabled` | `boolean` | `false` | Resource (restricted) | Enable workspace-local plugins and themes. Requires a trusted workspace. |
| `rhemlet.projectExtensions.pluginDir` | `string` | `"plugin"` | Resource (restricted) | Relative directory containing project-local plugins. Ignored in Restricted Mode. |
| `rhemlet.projectExtensions.themeDir` | `string` | `"theme"` | Resource (restricted) | Relative directory containing project-local themes. Ignored in Restricted Mode. |
| `rhemlet.projectExtensions.extensionsEntry` | `string` | `""` | Resource (restricted) | Optional relative path to a project extensions entry module. Ignored in Restricted Mode. |
| `rhemlet.projectExtensions.defaultPreset` | `"default"` \| `"minimal"` \| `"none"` | `"default"` | Resource | Built-in Rhemlet preset used when compiling project documents. |

## Security & Workspace Trust

Preview webviews enforce a strict Content Security Policy (`default-src 'none'`, `connect-src 'none'`, nonce-gated scripts) and validate every incoming message against the active document URI, open instance ID, configuration key, and revision.

Local image resolution accepts only relative PNG, JPEG, GIF, and WebP files verified by magic bytes inside the allowed workspace roots. Parent traversal (`..`), backslashes, absolute paths, drive letters, remote URLs (resolved as local files), control characters, SVGs (including SVG payloads disguised with a raster extension), and symlinks escaping the allowed roots are rejected as local file references. Individual local files are capped at 8 MiB, total embedded local assets at 24 MiB, and local asset count at 64. Inline `data:image/...;base64` raster images are handled separately through dedicated inline-image budgets in the engine and webview blob URLs.

Five settings are declared in `restrictedConfigurations` and ignored in Restricted Mode: `rhemlet.projectExtensions.enabled`, `rhemlet.projectExtensions.pluginDir`, `rhemlet.projectExtensions.themeDir`, `rhemlet.projectExtensions.extensionsEntry`, and `rhemlet.pdf.executablePath`.

| Capability | Restricted Mode | Trusted Workspace |
| --- | --- | --- |
| Editing, syntax highlighting, diagnostics, completions | Available | Available |
| Side-by-side preview and custom editor with built-in components | Available | Available |
| CSV / JSON dataset import | Available | Available |
| Interactive HTML and Static HTML export | Available | Available |
| PDF export with auto-detected or Playwright Chromium | Available | Available |
| Workspace project extensions (`plugin/`, `theme/`, entry module) | Disabled | Available (opt-in) |
| Custom PDF browser binary (`rhemlet.pdf.executablePath`) | Disabled | Available |

## PDF Export Setup

The extension ships `playwright-core` and renders static document views through `@rhemlet/engine/pdf`:

1. **Automatic browser detection**: Checks Playwright's installed Chromium first, then standard OS paths for Google Chrome, Microsoft Edge, and Chromium. Detection and rendering work in both Restricted Mode and trusted workspaces using the extension-bundled `playwright-core`.
2. **Playwright Chromium**: If no local Chromium-family browser is installed, run `npx playwright@1.64.1 install chromium` (matching the bundled `playwright-core` version).
3. **Custom executable (Trusted Mode)**: Set `rhemlet.pdf.executablePath` to point to a specific Chrome or Chromium binary.
4. **Browser print fallback**: Run `Rhemlet: Export Static HTML`, open the exported file in any browser, and print to PDF (`Ctrl+P` / `Cmd+P`).

## Project Extensions

Project extensions build a preview and an offline bundle, including for theme-only projects. Install the following dependencies in the trusted workspace before enabling the extension directories or a custom entry module (`rhemlet.projectExtensions.extensionsEntry`).

```sh
npm install -D vite@^8 @rhemlet/engine@0.12.2 react@^19 react-dom@^19
```

For a pre-release build, use the matching local engine tarball in place of `@rhemlet/engine@0.12.2`. Update plugin source imports from `reactive-md/…` to `@rhemlet/engine/…` and rebuild the project extensions.

## Building from Source

Requires Node.js `>=22.12.0` (CI uses Node 24) and npm.

```sh
npm ci
npm run check
npm run package:vsix
```

- `npm run check` verifies the pinned vendor tarball (`check:vendor`), runs TypeScript type checks (`typecheck`), builds `dist/` (`build` produces `extension.cjs`, the analysis worker and Wasm binary, webview assets, and offline export assets), and runs the Vitest suites (`test`).
- `npm run package:vsix` runs `check:vendor`, `build`, and `vsce package` to produce `rhemlet-vscode-<version>.vsix`.

Optional release checks used in GitHub Actions CI:

```sh
npx vsce package --githubBranch main
node scripts/check-vsix.mjs rhemlet-vscode-0.1.1.vsix
npx --yes playwright@1.64.1 install chromium
node scripts/verify-vsix-e2e.mjs rhemlet-vscode-0.1.1.vsix
```

Release tags for this extension use `v-rhemlet-<version>` (for example, `v-rhemlet-0.1.1`). Select that tag when dispatching the publish workflow. The original `v0.1.0` tag points to the ReactiveMD extension and its old workflow; leave it in place. The new tags still match the production environment’s `v*` rule.

`verify-vsix-e2e.mjs` runs headless Chromium and a pure Node harness that loads the unpacked `dist/extension.cjs` (no VS Code GUI or display server needed). It reads engine examples directly from the installed `@rhemlet/engine` package (falling back to a sibling `Rhemlet` or legacy `ReactiveMD` checkout if absent), tests directory theme discovery using all three SCI-FI stylesheets shipped with that same engine, and writes `../artifacts/vsix-e2e-report.json`. To test a real Market checkout, set `RHEMLET_TEST_THEME_DIR` to the absolute path of its `theme/sci-fi` directory.

## Known Limitations

- Designed for VS Code desktop (`^1.96.0`, Node `>=22.12.0`). Local files and untitled buffers with the `rhemlet` language ID are supported.
- PDF export requires a local Chrome, Edge, or Chromium binary (or `npx playwright@1.64.1 install chromium`); Interactive and Static HTML exports have no external browser dependency.
- Document-level imports convert CSV and JSON files into embedded snapshots; subsequent changes to the source data file require re-importing.
- Project extensions require workspace trust, explicit opt-in and the project dependencies listed above.

## Feedback

Report bugs, grammar issues, or feature requests at [github.com/yao1145/Rhemlet-VSCode/issues](https://github.com/yao1145/Rhemlet-VSCode/issues) or [github.com/yao1145/Rhemlet/issues](https://github.com/yao1145/Rhemlet/issues).
