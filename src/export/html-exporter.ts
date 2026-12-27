/**
 * Self-contained Interactive and Static HTML exporter with strict final
 * compilation, verified inline raster assets, state-snapshot identity checks,
 * optional V-Project host bundle integration, and atomic temp-file writes.
 *
 * Node-only module.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { open, rename, mkdir, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import {
  applyLocalState,
  compileLocal,
  createLocalRuntime,
  createLocalStateFile,
  parseLocalMacroState,
  resolveLocalComponentStateExport,
  resolveLocalState,
  type Diagnostic,
  type LocalCompileOptions,
  type LocalDocument,
  type LocalMacroStateFile,
  type LocalStateFile,
  type LocalValue,
} from '@rhemlet/engine';
import {
  createLocalShareableHtml,
  defineLocalStandaloneBundle,
  type LocalStandaloneBundle,
} from '@rhemlet/engine/export';
import { readExportAsset } from '@rhemlet/engine/export-assets';
import { createReactHost, type LocalComponentStateDocument, type LocalReactHost } from '@rhemlet/engine/react';
import { renderLocalStaticDocument } from '@rhemlet/engine/react/server';
import type { LocalStandaloneBuild } from '@rhemlet/engine/build';
import { DEFAULT_COMPILE_OPTIONS } from '../core/compile-options';
import {
  collectInlineExportAssets,
  createExportAssetPolicy,
  type RejectedAsset,
} from './asset-collector';

export type HtmlExportMode = 'interactive' | 'static';
export type HtmlAssetMode = 'inline' | 'omit';
export type HtmlStateSource = 'initial' | 'preview';

export class ExportCompileError extends Error {
  readonly diagnostics: readonly Diagnostic[];

  constructor(message: string, diagnostics: readonly Diagnostic[]) {
    super(message);
    this.name = 'ExportCompileError';
    this.diagnostics = Object.freeze([...diagnostics]);
  }
}

export class ExportStateMismatchError extends Error {
  readonly expectedRevision: number;
  readonly actualRevision: number;
  readonly expectedCompileOptionsKey: string;
  readonly actualCompileOptionsKey: string;
  readonly expectedHostConfigKey: string;
  readonly actualHostConfigKey: string;

  constructor(
    message: string,
    identity: {
      expectedRevision: number;
      actualRevision: number;
      expectedCompileOptionsKey: string;
      actualCompileOptionsKey: string;
      expectedHostConfigKey: string;
      actualHostConfigKey: string;
    },
  ) {
    super(message);
    this.name = 'ExportStateMismatchError';
    this.expectedRevision = identity.expectedRevision;
    this.actualRevision = identity.actualRevision;
    this.expectedCompileOptionsKey = identity.expectedCompileOptionsKey;
    this.actualCompileOptionsKey = identity.actualCompileOptionsKey;
    this.expectedHostConfigKey = identity.expectedHostConfigKey;
    this.actualHostConfigKey = identity.actualHostConfigKey;
  }
}

export class ExportAssetError extends Error {
  readonly rejected: readonly RejectedAsset[];

  constructor(message: string, rejected: readonly RejectedAsset[]) {
    super(message);
    this.name = 'ExportAssetError';
    this.rejected = Object.freeze([...rejected]);
  }
}

export interface PreviewStateSnapshot {
  readonly documentId?: string;
  readonly stateFile: LocalStateFile;
  readonly macroState?: LocalMacroStateFile;
  readonly componentState?: LocalComponentStateDocument;
  readonly expectedRevision: number;
  readonly actualRevision: number;
  /** Compile session identity (`localCompileOptionsKey(...)`). */
  readonly expectedCompileOptionsKey: string;
  readonly actualCompileOptionsKey: string;
  /** Host component/theme config identity (`host.config.key`). */
  readonly expectedHostConfigKey: string;
  readonly actualHostConfigKey: string;
}

export type ExportHtmlStateSnapshot = PreviewStateSnapshot;

export interface ExportProjectHost {
  readonly host: LocalReactHost;
  readonly standaloneBundle?: LocalStandaloneBuild | LocalStandaloneBundle;
  readonly css?: string;
  readonly notices?: string;
}

export interface ExportHtmlOptions {
  readonly source: string;
  readonly mode: HtmlExportMode;
  readonly title: string;
  readonly baseDir?: string;
  readonly allowedRoots?: readonly string[];
  readonly assets?: HtmlAssetMode;
  readonly locale?: 'en' | 'zh';
  readonly colorScheme?: 'light' | 'dark' | 'auto';
  /** Directory containing `standalone.js`, `styles.css`, `print.css`, `THIRD_PARTY_NOTICES.md`. */
  readonly extensionAssetsDir?: string;
  readonly stateSource?: HtmlStateSource;
  readonly stateSnapshot?: PreviewStateSnapshot;
  readonly projectHost?: ExportProjectHost;
  readonly compileOptions?: Omit<LocalCompileOptions, 'strict' | 'sourcePhase' | 'config' | 'hostComponents'>;
  readonly externalValues?: Readonly<Record<string, LocalValue>>;
  readonly documentId?: string;
  readonly randomSeed?: number;
  /** When true, throw `ExportAssetError` if any local image asset is rejected. */
  readonly strictAssets?: boolean;
  /** Optional target path to write the generated HTML atomically. */
  readonly outputPath?: string;
}

export interface ExportHtmlResult {
  readonly html: string;
  readonly document: LocalDocument;
  readonly mode: HtmlExportMode;
  readonly stateSource: HtmlStateSource;
  readonly state: LocalStateFile;
  readonly diagnostics: readonly Diagnostic[];
  readonly imageCount: number;
  readonly totalAssetBytes: number;
  readonly rejectedAssets: readonly RejectedAsset[];
  readonly outputPath?: string;
}

let cachedDefaultHost: LocalReactHost | undefined;

function getDefaultHost(): LocalReactHost {
  if (!cachedDefaultHost) {
    cachedDefaultHost = createReactHost();
  }
  return cachedDefaultHost;
}

function readBundledAsset(
  extensionAssetsDir: string | undefined,
  fileName: string,
  fallbackId: 'runtime' | 'base-css' | 'print-css' | 'notices',
): string {
  if (extensionAssetsDir) {
    const candidate = path.join(extensionAssetsDir, fileName);
    if (existsSync(candidate)) {
      return readFileSync(candidate, 'utf8');
    }
  }
  return readExportAsset(fallbackId);
}

function formatDiagnostics(diagnostics: readonly Diagnostic[]): string {
  return diagnostics
    .map((d) => `[${d.code}] ${d.line}:${d.column} ${d.message}`)
    .join('\n');
}

/**
 * Atomically write `content` to `targetPath` by writing to a sibling temp file,
 * calling `fsync`, closing, and renaming over the destination. Cleans up the
 * temporary file on any error.
 */
export async function writeFileAtomically(
  targetPath: string,
  content: string | Uint8Array,
): Promise<void> {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = `${targetPath}.rhm-tmp-${randomBytes(8).toString('hex')}`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tempPath, 'w');
    if (typeof content === 'string') {
      await handle.writeFile(content, 'utf8');
    } else {
      await handle.writeFile(content);
    }
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, targetPath);
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Best-effort close before unlink.
      }
    }
    try {
      await unlink(tempPath);
    } catch {
      // Temp file may not exist yet or was already removed.
    }
    throw error;
  }
}

/**
 * Compile `options.source` strictly, resolve inline assets and state, render
 * static markup, assemble a self-contained HTML file (interactive or static),
 * and optionally write it atomically to `options.outputPath`.
 */
export async function exportDocumentToHtml(options: ExportHtmlOptions): Promise<ExportHtmlResult> {
  const activeHost = options.projectHost?.host ?? getDefaultHost();
  const assetMode: HtmlAssetMode = options.assets ?? 'inline';
  const locale = options.locale ?? 'en';
  const colorScheme = options.colorScheme ?? 'auto';
  const requestedStateSource: HtmlStateSource = options.stateSource ?? (options.stateSnapshot ? 'preview' : 'initial');

  const documentId = options.documentId ??
    (requestedStateSource === 'preview' ? options.stateSnapshot?.documentId : undefined);
  const finalCompileOptions: LocalCompileOptions = {
    ...DEFAULT_COMPILE_OPTIONS,
    ...options.compileOptions,
    config: activeHost.config,
    strict: true,
    sourcePhase: 'final',
  };

  // 1. Strict final compilation.
  const compiled = compileLocal(options.source, finalCompileOptions);
  const compileErrors = compiled.diagnostics.filter((d) => d.severity === 'error');
  if (!compiled.ok || compileErrors.length > 0) {
    throw new ExportCompileError(
      `Strict compilation failed with ${compileErrors.length} error(s):\n${formatDiagnostics(compileErrors)}`,
      compiled.diagnostics,
    );
  }

  const document = compiled.document;
  const collectedDiagnostics: Diagnostic[] = [...compiled.diagnostics];

  // 2. Collect and verify inline raster assets.
  let images: Readonly<Record<string, string>> = {};
  // Source-backed images are already embedded and need no filesystem lookup.
  let imageCount = 0;
  const pendingNodes = [...document.nodes];
  while (pendingNodes.length) {
    const node = pendingNodes.pop()!;
    if (node.inlineImageRange) imageCount++;
    if (node.children) pendingNodes.push(...node.children);
  }
  let totalAssetBytes = 0;
  let rejectedAssets: readonly RejectedAsset[] = [];

  if (assetMode === 'inline' && options.baseDir) {
    const allowedRoots =
      options.allowedRoots && options.allowedRoots.length > 0
        ? options.allowedRoots
        : [options.baseDir];
    const assetResult = collectInlineExportAssets(document, options.baseDir, allowedRoots);
    images = assetResult.images;
    imageCount += assetResult.imageCount;
    totalAssetBytes = assetResult.totalBytes;
    rejectedAssets = assetResult.rejected;
    if (options.strictAssets && rejectedAssets.length > 0) {
      throw new ExportAssetError(
        `Export blocked because ${rejectedAssets.length} local asset(s) were rejected.`,
        rejectedAssets,
      );
    }
  }

  // 3. Resolve state (initial defaults or identity-verified preview snapshot).
  let stateFile: LocalStateFile;
  let macroState: LocalMacroStateFile | undefined;
  let componentState:
    | Extract<ReturnType<typeof resolveLocalComponentStateExport>, { ok: true }>['componentState']
    | undefined;

  const legacyConfigKeys = activeHost.config.legacyKeys.map((entry) => entry.key);

  if (requestedStateSource === 'preview') {
    const snapshot = options.stateSnapshot;
    if (!snapshot) {
      throw new Error('Export stateSource is "preview" but no stateSnapshot was provided.');
    }
    const identity = {
      expectedRevision: snapshot.expectedRevision,
      actualRevision: snapshot.actualRevision,
      expectedCompileOptionsKey: snapshot.expectedCompileOptionsKey,
      actualCompileOptionsKey: snapshot.actualCompileOptionsKey,
      expectedHostConfigKey: snapshot.expectedHostConfigKey,
      actualHostConfigKey: snapshot.actualHostConfigKey,
    };

    if (snapshot.expectedRevision !== snapshot.actualRevision) {
      throw new ExportStateMismatchError(
        `Preview state snapshot revision mismatch (expected rev ${snapshot.expectedRevision}, got rev ${snapshot.actualRevision}).`,
        identity,
      );
    }
    if (snapshot.expectedCompileOptionsKey !== snapshot.actualCompileOptionsKey) {
      throw new ExportStateMismatchError(
        `Preview state snapshot compile options key mismatch (expected ${snapshot.expectedCompileOptionsKey}, got ${snapshot.actualCompileOptionsKey}).`,
        identity,
      );
    }
    if (snapshot.expectedHostConfigKey !== snapshot.actualHostConfigKey) {
      throw new ExportStateMismatchError(
        `Preview state snapshot host config key mismatch (expected ${snapshot.expectedHostConfigKey}, got ${snapshot.actualHostConfigKey}).`,
        identity,
      );
    }
    if (snapshot.actualHostConfigKey !== activeHost.config.key) {
      throw new ExportStateMismatchError(
        `Preview state snapshot host config key (${snapshot.actualHostConfigKey}) does not match active export host config (${activeHost.config.key}).`,
        {
          ...identity,
          expectedHostConfigKey: activeHost.config.key,
        },
      );
    }

    if (snapshot.macroState !== undefined) {
      const parsedMacro = parseLocalMacroState(snapshot.macroState);
      if (!parsedMacro.ok) {
        throw new Error(`Invalid preview macro state:\n${formatDiagnostics(parsedMacro.diagnostics)}`);
      }
      macroState = parsedMacro.file;
    }

    const resolvedState = resolveLocalState(document, snapshot.stateFile, {
      externalValues: options.externalValues,
      ...(macroState ? { macroState } : {}),
    });
    if (!resolvedState.ok) {
      throw new Error(`Preview state snapshot failed validation:\n${formatDiagnostics(resolvedState.diagnostics)}`);
    }
    stateFile = resolvedState.file;

    if (snapshot.componentState !== undefined) {
      const resolvedComponentState = resolveLocalComponentStateExport(document, snapshot.componentState, {
        documentId,
        configKey: activeHost.config.key,
        legacyConfigKeys,
      });
      collectedDiagnostics.push(...resolvedComponentState.diagnostics);
      if (!resolvedComponentState.ok || resolvedComponentState.diagnostics.some(
        (diagnostic) => diagnostic.code === 'local.runtime.state.config-mismatch' ||
          diagnostic.code === 'local.runtime.state.document-mismatch',
      )) {
        throw new Error(
          `Preview component state failed validation:\n${formatDiagnostics(resolvedComponentState.diagnostics)}`,
        );
      }
      componentState = resolvedComponentState.componentState;
    }
  } else {
    const initialRuntime = createLocalRuntime(document, {
      externalValues: options.externalValues,
      documentId,
      randomSeed: options.randomSeed,
      configKey: activeHost.config.key,
      legacyConfigKeys,
    });
    try {
      stateFile = createLocalStateFile(document, initialRuntime.getParameters());
    } finally {
      initialRuntime.dispose();
    }
  }

  // 4. Create runtime with resolved state and render static HTML markup.
  const runtime = createLocalRuntime(document, {
    externalValues: options.externalValues,
    documentId,
    randomSeed: options.randomSeed,
    configKey: activeHost.config.key,
    legacyConfigKeys,
    ...(componentState ? { componentState } : {}),
  });

  let staticMarkup: string;
  try {
    if (requestedStateSource === 'preview') {
      const applyDiags = applyLocalState(runtime, stateFile, macroState ? { macroState } : undefined);
      const applyErrors = applyDiags.filter((d) => d.severity === 'error');
      if (applyErrors.length > 0) {
        throw new Error(`Failed to apply preview state:\n${formatDiagnostics(applyErrors)}`);
      }
      collectedDiagnostics.push(...applyDiags);
    }

    const { urlPolicy, imageResolver } = createExportAssetPolicy(images);
    const rendered = renderLocalStaticDocument({
      document,
      runtime,
      reactConfig: activeHost.reactConfig,
      urlPolicy,
      imageResolver,
      locale,
      colorScheme,
      externalValues: options.externalValues,
      resources: activeHost.resources,
    });
    collectedDiagnostics.push(...rendered.diagnostics);
    if (!rendered.ok) {
      throw new Error(`Static document rendering failed:\n${formatDiagnostics(rendered.diagnostics)}`);
    }
    staticMarkup = rendered.markup;
  } finally {
    runtime.dispose();
  }

  // 5. Load offline CSS, notices, and standalone bundle (default or project host).
  const baseCss = readBundledAsset(options.extensionAssetsDir, 'styles.css', 'base-css');
  const printCss = readBundledAsset(options.extensionAssetsDir, 'print.css', 'print-css');
  const baseNotices = readBundledAsset(options.extensionAssetsDir, 'THIRD_PARTY_NOTICES.md', 'notices');

  const cssParts = [baseCss, printCss];
  if (options.projectHost?.css) {
    cssParts.push(options.projectHost.css);
  } else if (options.projectHost?.host.css) {
    cssParts.push(options.projectHost.host.css);
  }
  const bundleCss =
    options.projectHost?.standaloneBundle && 'css' in options.projectHost.standaloneBundle
      ? options.projectHost.standaloneBundle.css
      : undefined;
  if (bundleCss) {
    cssParts.push(bundleCss);
  }

  const noticeParts = [baseNotices];
  const projectNotices =
    options.projectHost?.notices ??
    (options.projectHost?.standaloneBundle && 'notices' in options.projectHost.standaloneBundle
      ? options.projectHost.standaloneBundle.notices
      : undefined);
  if (projectNotices) {
    noticeParts.push(projectNotices);
  }

  let bundle: LocalStandaloneBundle | undefined;
  if (options.mode === 'interactive') {
    if (options.projectHost) {
      if (!options.projectHost.standaloneBundle) {
        throw new Error(
          'Interactive offline export requires a standalone bundle from the active project host. Verify that all project components declare interactive, static, and offline capabilities.',
        );
      }
      bundle = options.projectHost.standaloneBundle;
    } else {
      const standaloneScript = readBundledAsset(options.extensionAssetsDir, 'standalone.js', 'runtime');
      bundle = defineLocalStandaloneBundle(standaloneScript, activeHost.config);
    }
  }

  // 6. Assemble deterministic single-file HTML envelope.
  const html = createLocalShareableHtml({
    title: options.title,
    source: options.source,
    document,
    config: activeHost.config,
    state: stateFile,
    ...(macroState ? { macroState } : {}),
    ...(componentState ? { componentState } : {}),
    staticMarkup,
    css: cssParts.join('\n'),
    mode: options.mode,
    bundle,
    locale,
    colorScheme,
    assets: assetMode,
    imageCount,
    images,
    externalValues: options.externalValues,
    documentId,
    randomSeed: options.randomSeed,
    notices: noticeParts.filter((part) => part.trim().length > 0).join('\n\n'),
    compileOptions: finalCompileOptions,
    resources: activeHost.resources,
    compiled: {
      ok: true,
      document,
      diagnostics: collectedDiagnostics,
    },
  });

  if (options.outputPath) {
    await writeFileAtomically(options.outputPath, html);
  }

  return {
    html,
    document,
    mode: options.mode,
    stateSource: requestedStateSource,
    state: stateFile,
    diagnostics: Object.freeze(collectedDiagnostics),
    imageCount,
    totalAssetBytes,
    rejectedAssets,
    ...(options.outputPath ? { outputPath: options.outputPath } : {}),
  };
}
