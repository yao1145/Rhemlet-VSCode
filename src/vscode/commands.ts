/**
 * Registers all Rhemlet VS Code commands declared in `package.json`.
 */

import * as path from 'node:path';
import * as vscode from 'vscode';
import { loadExportModule } from '../core/lazy-chunks';
import {
  isExactRevisionMatch,
  type DocumentIdentity,
  type PreviewRenderState,
} from '../core/protocol';
import { collectDocumentAssetRefs } from '../export/asset-collector';
import type {
  ExportProjectHost,
  HtmlExportMode,
  HtmlStateSource,
  PreviewStateSnapshot,
} from '../export/html-exporter';
import type { WorkspaceProjectState } from '../project/project-manager';
import type { ProjectManagerLike } from './lazy-project-manager';
import {
  DEFAULT_HOST_CONFIG_KEY,
  type DocumentAnalysisOutcome,
  type RhemletLanguageService,
} from '../service/language-service';
import {
  buildWorkspaceProjectConfig,
  readRhemletConfig,
  resolveWorkspaceRoot,
  toWorkerRuntimeOptions,
  type RhemletConfig,
} from './config';
import {
  computePreviewRenderState,
  type PreviewManager,
  type PreviewSnapshotInput,
} from './preview-manager';
import { isRhemletDocument, syncDiagnostics } from './providers';

export interface PublishAnalysisTarget {
  readonly diagnostics: vscode.DiagnosticCollection;
  readonly previewManager: PreviewManager;
}

export function publishAnalysisOutcome(
  deps: PublishAnalysisTarget,
  document: vscode.TextDocument,
  outcome: DocumentAnalysisOutcome,
): PreviewRenderState | undefined {
  if (!outcome.accepted) return undefined;

  const uriString = document.uri.toString();
  syncDiagnostics(deps.diagnostics, document, outcome.diagnostics);

  const hasErrors = outcome.diagnostics.some((d) => d.severity === 'error');
  const renderState = computePreviewRenderState({
    hasDocument: Boolean(outcome.document),
    hasErrors,
    hasPreviousValidPreview: deps.previewManager.hasValidPreview(uriString),
  });
  const backend =
    outcome.stats?.backend === 'wasm' || outcome.stats?.backend === 'js'
      ? outcome.stats.backend
      : undefined;

  deps.previewManager.updateSnapshot(uriString, {
    doc: outcome.doc,
    compiled: outcome.document ?? null,
    source: document.getText(),
    renderState,
    stale: renderState === 'stale-previous',
    diagnostics: outcome.diagnostics,
    backend,
    timingMs: outcome.timingMs,
  });

  return renderState;
}

export function publishWorkspaceConfigOutcomes(
  deps: PublishAnalysisTarget & { readonly outputChannel: vscode.OutputChannel },
  outcomes: readonly DocumentAnalysisOutcome[],
): void {
  const openByUri = new Map<string, vscode.TextDocument>();
  for (const doc of vscode.workspace.textDocuments) {
    if (isRhemletDocument(doc, deps.previewManager)) {
      openByUri.set(doc.uri.toString(), doc);
    }
  }
  for (const outcome of outcomes) {
    if (!outcome.accepted) {
      if (outcome.error) {
        deps.outputChannel.appendLine(
          `[analyze error] ${outcome.doc.uri}: [${outcome.error.code}] ${outcome.error.message}`,
        );
      }
      continue;
    }
    const matchingDoc = openByUri.get(outcome.doc.uri);
    if (!matchingDoc) continue;
    publishAnalysisOutcome(deps, matchingDoc, outcome);
  }
}

interface LockedExportSnapshot {
  readonly document: vscode.TextDocument;
  readonly uri: string;
  readonly source: string;
  readonly version: number;
  readonly doc: DocumentIdentity;
  readonly workspaceRoot?: string;
  readonly projectHost?: ExportProjectHost;
  readonly cfg: RhemletConfig;
  readonly title: string;
}

export interface CommandDependencies {
  readonly context: vscode.ExtensionContext;
  readonly languageService: RhemletLanguageService;
  readonly projectManager: ProjectManagerLike;
  readonly previewManager: PreviewManager;
  readonly diagnostics: vscode.DiagnosticCollection;
  readonly outputChannel: vscode.OutputChannel;
  readonly onProjectConfigChanged?: (root: string, state: WorkspaceProjectState) => void;
}

function getActiveRhemletDocument(previews: PreviewManager): vscode.TextDocument | undefined {
  const doc = vscode.window.activeTextEditor?.document;
  if (isRhemletDocument(doc, previews)) return doc;

  const activeInput = vscode.window.tabGroups?.activeTabGroup?.activeTab?.input;
  const uri = (activeInput as { uri?: vscode.Uri } | undefined)?.uri;
  if (uri && typeof uri.toString === 'function') {
    const uriString = uri.toString();
    const match = vscode.workspace.textDocuments.find(
      (candidate) =>
        isRhemletDocument(candidate, previews) && candidate.uri.toString() === uriString,
    );
    if (match) return match;
  }

  const activePreviewUri = previews.getActivePreviewUri();
  if (!activePreviewUri) return undefined;
  return vscode.workspace.textDocuments.find(
    (candidate) =>
      isRhemletDocument(candidate, previews) && candidate.uri.toString() === activePreviewUri,
  );
}

function getBaseFileName(document: vscode.TextDocument): string {
  if (document.uri.scheme === 'file') {
    const raw = path.basename(document.uri.fsPath);
    if (/\.(?:reactive\.md|rmd)$/i.test(raw)) return raw.replace(/\.(?:reactive\.md|rmd)$/i, '') || 'document';
    return raw.replace(/\.[^.]+$/, '') || 'document';
  }
  return 'untitled';
}

function formatProjectStateSummary(state: WorkspaceProjectState): string[] {
  const lines: string[] = [
    `Workspace: ${state.root}`,
    `  Status: ${state.status} (trusted=${state.isTrusted}, enabled=${state.enabled})`,
  ];
  if (state.active) {
    lines.push(`  Mode: ${state.active.mode}`);
    lines.push(`  Config Key: ${state.active.configKey}`);
    lines.push(`  Standalone Bundle: ${state.active.capabilities.standaloneAvailable ? 'available' : 'unavailable'}`);
    lines.push(`  Components (${state.active.capabilities.components.length}):`);
    for (const comp of state.active.capabilities.components) {
      const caps = Object.entries(comp.capabilities)
        .filter(([, v]) => Boolean(v))
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(', ');
      lines.push(`    - ${comp.id} (<${comp.name}> v${comp.version}): ${caps || 'none'}`);
    }
    lines.push(`  Themes (${state.active.capabilities.themes.length}):`);
    for (const theme of state.active.capabilities.themes) {
      lines.push(`    - ${theme.id} (${theme.name} v${theme.version})`);
    }
  }
  if (state.stalePreviousVersion) {
    lines.push('  Warning: reload failed; retaining last-known-good build.');
  }
  if (state.lastError) {
    lines.push(`  Error: ${state.lastError}`);
  }
  if (state.conflicts.length > 0) {
    lines.push(`  Conflicts (${state.conflicts.length}):`);
    for (const conflict of state.conflicts) {
      lines.push(`    - [${conflict.kind}] ${conflict.identifier}: ${conflict.message}`);
    }
  }
  return lines;
}

async function resolveTargetWorkspaceFolder(): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }
  const activeDoc = vscode.window.activeTextEditor?.document;
  if (activeDoc) {
    const activeFolder = vscode.workspace.getWorkspaceFolder(activeDoc.uri);
    if (activeFolder) return activeFolder;
  }
  if (folders.length === 1) {
    return folders[0];
  }
  const picked = await vscode.window.showQuickPick(
    folders.map((folder) => ({
      label: folder.name,
      description: folder.uri.fsPath,
      folder,
    })),
    { placeHolder: 'Select workspace folder for Rhemlet project extensions' },
  );
  return picked?.folder;
}

export async function ensureDocumentAnalyzed(
  deps: CommandDependencies,
  document: vscode.TextDocument,
): Promise<DocumentAnalysisOutcome> {
  const cfg = readRhemletConfig(document.uri);
  const workspaceRoot = resolveWorkspaceRoot(document.uri);
  const uriString = document.uri.toString();
  const existing = deps.languageService.getDocument(uriString);
  const outcome = existing
    ? await deps.languageService.updateDocument(
        uriString,
        document.getText(),
        document.version,
        workspaceRoot,
        toWorkerRuntimeOptions(cfg),
      )
    : await deps.languageService.openDocument(
        uriString,
        document.getText(),
        document.version,
        workspaceRoot,
        toWorkerRuntimeOptions(cfg),
      );
  if (!outcome.accepted) {
    if (outcome.error) {
      deps.outputChannel.appendLine(
        `[analyze error] ${uriString}: [${outcome.error.code}] ${outcome.error.message}`,
      );
    }
    return outcome;
  }
  publishAnalysisOutcome(deps, document, outcome);
  return outcome;
}

async function captureLockedExportSnapshot(
  deps: CommandDependencies,
  document: vscode.TextDocument,
): Promise<{ ok: true; locked: LockedExportSnapshot } | { ok: false; error: string }> {
  const cfg = readRhemletConfig(document.uri);
  const workspaceRoot = resolveWorkspaceRoot(document.uri);
  const uriString = document.uri.toString();
  const existing = deps.languageService.getDocument(uriString);

  if (
    !existing ||
    existing.doc.revision !== document.version ||
    existing.source !== document.getText() ||
    existing.document === undefined
  ) {
    await ensureDocumentAnalyzed(deps, document);
  }

  const version = document.version;
  const source = document.getText();
  const snap = deps.languageService.getDocument(uriString);
  if (!snap || snap.doc.revision !== version) {
    return {
      ok: false,
      error: `Document analysis is not up to date (expected rev ${version}, got ${snap ? `rev ${snap.doc.revision}` : 'none'}). Wait for compilation to finish and try again.`,
    };
  }

  const projectHost =
    cfg.isTrusted && cfg.projectExtensions.enabled && workspaceRoot
      ? deps.projectManager.getProjectHost(workspaceRoot)
      : undefined;

  return {
    ok: true,
    locked: {
      document,
      uri: uriString,
      source,
      version,
      doc: snap.doc,
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(projectHost ? { projectHost } : {}),
      cfg,
      title: getBaseFileName(document),
    },
  };
}

async function resolveExportBaseDir(
  deps: CommandDependencies,
  locked: LockedExportSnapshot,
): Promise<{ baseDir?: string; allowedRoots?: readonly string[]; cancelled: boolean }> {
  const workspaceRoot = locked.workspaceRoot;
  if (locked.document.uri.scheme === 'file') {
    const baseDir = path.dirname(locked.document.uri.fsPath);
    return {
      baseDir,
      allowedRoots: workspaceRoot ? [workspaceRoot, baseDir] : [baseDir],
      cancelled: false,
    };
  }

  // Untitled document: check if local relative assets exist.
  const snap = deps.languageService.getDocument(locked.uri);
  const refs = snap?.document ? collectDocumentAssetRefs(snap.document) : [];
  if (refs.length === 0) {
    return {
      ...(workspaceRoot ? { baseDir: workspaceRoot, allowedRoots: [workspaceRoot] } : {}),
      cancelled: false,
    };
  }

  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Select Asset Base Folder',
    title: 'Select base directory for local assets in untitled Rhemlet document',
  });
  if (!picked || picked.length === 0) {
    return { cancelled: true };
  }
  const baseDir = picked[0].fsPath;
  return {
    baseDir,
    allowedRoots: workspaceRoot ? [workspaceRoot, baseDir] : [baseDir],
    cancelled: false,
  };
}

async function resolveExportState(
  deps: CommandDependencies,
  locked: LockedExportSnapshot,
): Promise<
  | {
      cancelled: false;
      stateSource: HtmlStateSource;
      stateSnapshot?: PreviewStateSnapshot;
    }
  | { cancelled: true }
  | { cancelled: false; error: string }
> {
  const previewOpen = deps.previewManager.hasOpenPreview(locked.uri);

  if (!previewOpen) {
    if (locked.cfg.exportDefaultStateSource === 'preview') {
      void vscode.window.showInformationMessage(
        'Rhemlet preview is not open; exporting with document initial values.',
      );
    }
    return { cancelled: false, stateSource: 'initial' };
  }

  const items: Array<{ label: string; description: string; value: HtmlStateSource }> =
    locked.cfg.exportDefaultStateSource === 'preview'
      ? [
          {
            label: 'Current Preview Values',
            description: 'Default (from rhemlet.export.defaultStateSource)',
            value: 'preview',
          },
          {
            label: 'Document Initial Values',
            description: 'Use authored initial parameter defaults',
            value: 'initial',
          },
        ]
      : [
          {
            label: 'Document Initial Values',
            description: 'Default (from rhemlet.export.defaultStateSource)',
            value: 'initial',
          },
          {
            label: 'Current Preview Values',
            description: 'Capture live parameter & component state from preview',
            value: 'preview',
          },
        ];

  const choice = await vscode.window.showQuickPick(items, {
    placeHolder: 'Choose state values to embed in the exported document',
  });
  if (!choice) {
    return { cancelled: true };
  }
  if (choice.value === 'initial') {
    return { cancelled: false, stateSource: 'initial' };
  }

  const activePreviewDoc = deps.previewManager.getActiveDoc(locked.uri);
  const previewRenderState = deps.previewManager.getRenderState(locked.uri);
  if (!activePreviewDoc || !isExactRevisionMatch(locked.doc, activePreviewDoc)) {
    return {
      cancelled: false,
      error: `Preview is out of sync with the document (expected rev ${locked.version}, preview is ${activePreviewDoc ? `rev ${activePreviewDoc.revision}` : 'not ready'}). Wait for clean compilation and try again.`,
    };
  }
  if (previewRenderState === 'stale-previous' || previewRenderState === 'recovered') {
    return {
      cancelled: false,
      error: `Preview is currently in "${previewRenderState}" state due to compilation errors. Fix the errors and wait for a clean compilation before exporting preview values.`,
    };
  }

  const snap = await deps.previewManager.requestStateSnapshot(locked.uri, locked.doc);
  if (!snap) {
    return {
      cancelled: false,
      error: 'Failed to capture a matching state snapshot from the preview. Wait for compilation to finish and try again.',
    };
  }

  const expectedHostConfigKey =
    locked.doc.hostConfigKey ?? locked.projectHost?.host.config.key ?? DEFAULT_HOST_CONFIG_KEY;
  const actualHostConfigKey = snap.doc.hostConfigKey ?? DEFAULT_HOST_CONFIG_KEY;

  if (
    snap.doc.revision !== locked.version ||
    snap.doc.configKey !== locked.doc.configKey ||
    actualHostConfigKey !== expectedHostConfigKey
  ) {
    return {
      cancelled: false,
      error: `Preview state snapshot identity mismatch (expected rev ${locked.version} / compileOptions ${locked.doc.configKey} / host ${expectedHostConfigKey}, got rev ${snap.doc.revision} / compileOptions ${snap.doc.configKey} / host ${actualHostConfigKey}).`,
    };
  }

  return {
    cancelled: false,
    stateSource: 'preview',
    stateSnapshot: {
      ...(typeof snap.state.documentId === 'string' && /^fnv1a32:[0-9a-f]{8}$/.test(snap.state.documentId)
        ? { documentId: snap.state.documentId }
        : {}),
      stateFile: snap.state.stateFile as PreviewStateSnapshot['stateFile'],
      ...(snap.state.macroState !== undefined
        ? { macroState: snap.state.macroState as PreviewStateSnapshot['macroState'] }
        : {}),
      ...(snap.state.componentState !== undefined
        ? { componentState: snap.state.componentState as PreviewStateSnapshot['componentState'] }
        : {}),
      expectedRevision: locked.version,
      actualRevision: snap.doc.revision,
      expectedCompileOptionsKey: locked.doc.configKey,
      actualCompileOptionsKey: snap.doc.configKey,
      expectedHostConfigKey,
      actualHostConfigKey,
    },
  };
}

async function runHtmlExport(deps: CommandDependencies, mode: HtmlExportMode): Promise<void> {
  const document = getActiveRhemletDocument(deps.previewManager);
  if (!document) {
    void vscode.window.showErrorMessage('Open a Rhemlet (.rmd) document to export.');
    return;
  }

  const lockedResult = await captureLockedExportSnapshot(deps, document);
  if (!lockedResult.ok) {
    void vscode.window.showErrorMessage(`Rhemlet export failed: ${lockedResult.error}`);
    return;
  }
  const locked = lockedResult.locked;

  const baseInfo = await resolveExportBaseDir(deps, locked);
  if (baseInfo.cancelled) return;

  const stateChoice = await resolveExportState(deps, locked);
  if (stateChoice.cancelled) return;
  if ('error' in stateChoice) {
    void vscode.window.showErrorMessage(`Rhemlet export failed: ${stateChoice.error}`);
    return;
  }

  const defaultDir =
    baseInfo.baseDir ??
    (locked.document.uri.scheme === 'file' ? path.dirname(locked.document.uri.fsPath) : undefined);
  const defaultUri = defaultDir
    ? vscode.Uri.file(path.join(defaultDir, `${locked.title}.html`))
    : undefined;

  const saveUri = await vscode.window.showSaveDialog({
    ...(defaultUri ? { defaultUri } : {}),
    filters: { HTML: ['html', 'htm'] },
    saveLabel: mode === 'interactive' ? 'Export Interactive HTML' : 'Export Static HTML',
  });
  if (!saveUri) return;

  if (document.version !== locked.version) {
    const notice = `Document changed during export (rev ${locked.version} → rev ${document.version}); exported locked revision v${locked.version} consistently.`;
    deps.outputChannel.appendLine(`[export] ${notice}`);
    void vscode.window.showWarningMessage(notice);
  }

  try {
    const { exportDocumentToHtml } = await loadExportModule();
    const result = await exportDocumentToHtml({
      source: locked.source,
      mode,
      title: locked.title,
      ...(baseInfo.baseDir ? { baseDir: baseInfo.baseDir } : {}),
      ...(baseInfo.allowedRoots ? { allowedRoots: baseInfo.allowedRoots } : {}),
      assets: locked.cfg.exportAssets,
      locale: locked.cfg.locale,
      colorScheme: locked.cfg.colorScheme,
      extensionAssetsDir: path.join(deps.context.extensionPath, 'dist', 'assets'),
      stateSource: stateChoice.stateSource,
      ...(stateChoice.stateSnapshot ? { stateSnapshot: stateChoice.stateSnapshot } : {}),
      ...(locked.projectHost ? { projectHost: locked.projectHost } : {}),
      outputPath: saveUri.fsPath,
    });

    if (result.rejectedAssets.length > 0) {
      deps.outputChannel.appendLine(
        `[export] ${result.rejectedAssets.length} local asset(s) were skipped during HTML export:`,
      );
      for (const asset of result.rejectedAssets) {
        deps.outputChannel.appendLine(`  - ${asset.url} (${asset.reason}): ${asset.message}`);
      }
      void vscode.window.showWarningMessage(
        `Exported HTML, but ${result.rejectedAssets.length} local asset(s) were skipped. See Rhemlet output channel for details.`,
      );
    }

    const action = await vscode.window.showInformationMessage(
      `Exported ${mode} HTML to ${path.basename(saveUri.fsPath)}.`,
      'Reveal File',
    );
    if (action === 'Reveal File') {
      await vscode.commands.executeCommand('revealFileInOS', saveUri);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.outputChannel.appendLine(`[export error] ${message}`);
    void vscode.window.showErrorMessage(`Rhemlet ${mode} HTML export failed: ${message}`);
  }
}

export function getPreviewSnapshotInput(
  deps: Pick<CommandDependencies, 'languageService' | 'previewManager'>,
  document: vscode.TextDocument,
): PreviewSnapshotInput | undefined {
  const uriString = document.uri.toString();
  const snap = deps.languageService.getDocument(uriString);
  if (!snap) return undefined;

  const hasErrors = snap.diagnostics.some((d) => d.severity === 'error');
  const renderState = computePreviewRenderState({
    hasDocument: Boolean(snap.document),
    hasErrors,
    hasPreviousValidPreview: deps.previewManager.hasValidPreview(uriString),
  });
  return {
    doc: snap.doc,
    compiled: snap.document ?? null,
    source: snap.source,
    renderState,
    stale: renderState === 'stale-previous',
    diagnostics: snap.diagnostics,
    backend:
      snap.stats?.backend === 'wasm' || snap.stats?.backend === 'js'
        ? snap.stats.backend
        : undefined,
    timingMs: snap.stats?.lastCompileMs,
  };
}

async function runOpenPreview(
  deps: CommandDependencies,
  viewColumn: vscode.ViewColumn,
): Promise<void> {
  const document = getActiveRhemletDocument(deps.previewManager);
  if (!document) {
    void vscode.window.showErrorMessage('Open a Rhemlet (.rmd) document to preview.');
    return;
  }

  await ensureDocumentAnalyzed(deps, document);
  deps.previewManager.openOrReveal(document, viewColumn, getPreviewSnapshotInput(deps, document));
}

async function runImportDataset(deps: CommandDependencies): Promise<void> {
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    filters: { 'Datasets (CSV / JSON)': ['csv', 'json'] },
    openLabel: 'Import Dataset',
  });
  if (!picked || picked.length === 0) return;

  const fileUri = picked[0];
  let content: string;
  try {
    const bytes = await vscode.workspace.fs.readFile(fileUri);
    content = Buffer.from(bytes).toString('utf8');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`Failed to read dataset file: ${msg}`);
    return;
  }

  const ext = path.extname(fileUri.fsPath).toLowerCase();
  const format: 'csv' | 'json' = ext === '.json' ? 'json' : 'csv';
  const baseName = path.basename(fileUri.fsPath, ext);

  const result = await deps.languageService.importDataset(content, format, { name: baseName });
  if (!result.ok) {
    deps.outputChannel.appendLine(
      `[importDataset error] [${result.error.code}] ${result.error.message}`,
    );
    void vscode.window.showErrorMessage(`Dataset import failed: ${result.error.message}`);
    return;
  }

  const doc = await vscode.workspace.openTextDocument({
    language: 'rhemlet',
    content: result.payload.source,
  });
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.Active);
}

async function runExportPdf(deps: CommandDependencies): Promise<void> {
  const document = getActiveRhemletDocument(deps.previewManager);
  if (!document) {
    void vscode.window.showErrorMessage('Open a Rhemlet (.rmd) document to export PDF.');
    return;
  }

  const lockedResult = await captureLockedExportSnapshot(deps, document);
  if (!lockedResult.ok) {
    void vscode.window.showErrorMessage(`Rhemlet PDF export failed: ${lockedResult.error}`);
    return;
  }
  const locked = lockedResult.locked;

  const isTrusted = vscode.workspace.isTrusted === true;
  const executablePath = isTrusted ? locked.cfg.pdfExecutablePath : undefined;

  if (locked.cfg.pdfExecutableBlockedByTrust) {
    deps.outputChannel.appendLine(
      '[pdf] Custom rhemlet.pdf.executablePath ignored because this workspace is in Restricted Mode.',
    );
  }

  const { probePdfCapability, exportDocumentToPdf } = await loadExportModule();
  const capability = await probePdfCapability({
    isTrusted,
    executablePath,
    ...(locked.workspaceRoot ? { workspaceRoot: locked.workspaceRoot } : {}),
  });

  if (!capability.available) {
    const installPlaywright = capability.guidance?.installPlaywright ?? 'npm install playwright';
    const installChromium = capability.guidance?.installChromium ?? 'npx playwright install chromium';
    const detail = [
      capability.reason ?? 'Playwright / Chromium is unavailable for PDF export.',
      `Install with: "${installPlaywright}" and "${installChromium}".`,
    ].join(' ');
    deps.outputChannel.appendLine(`[pdf unavailable] ${detail}`);

    const action = await vscode.window.showErrorMessage(
      `PDF export unavailable. ${detail}`,
      'Export Static HTML (Print in Browser)',
    );
    if (action === 'Export Static HTML (Print in Browser)') {
      await runHtmlExport(deps, 'static');
    }
    return;
  }

  const baseInfo = await resolveExportBaseDir(deps, locked);
  if (baseInfo.cancelled) return;

  const stateChoice = await resolveExportState(deps, locked);
  if (stateChoice.cancelled) return;
  if ('error' in stateChoice) {
    void vscode.window.showErrorMessage(`Rhemlet PDF export failed: ${stateChoice.error}`);
    return;
  }

  const defaultDir =
    baseInfo.baseDir ??
    (locked.document.uri.scheme === 'file' ? path.dirname(locked.document.uri.fsPath) : undefined);
  const defaultUri = defaultDir
    ? vscode.Uri.file(path.join(defaultDir, `${locked.title}.pdf`))
    : undefined;

  const saveUri = await vscode.window.showSaveDialog({
    ...(defaultUri ? { defaultUri } : {}),
    filters: { PDF: ['pdf'] },
    saveLabel: 'Export PDF',
  });
  if (!saveUri) return;

  if (document.version !== locked.version) {
    const notice = `Document changed during PDF export (rev ${locked.version} → rev ${document.version}); exported locked revision v${locked.version} consistently.`;
    deps.outputChannel.appendLine(`[pdf] ${notice}`);
    void vscode.window.showWarningMessage(notice);
  }

  try {
    const result = await exportDocumentToPdf({
      source: locked.source,
      title: locked.title,
      isTrusted,
      ...(executablePath ? { executablePath } : {}),
      ...(locked.workspaceRoot ? { workspaceRoot: locked.workspaceRoot } : {}),
      format: locked.cfg.pdfFormat,
      ...(baseInfo.baseDir ? { baseDir: baseInfo.baseDir } : {}),
      ...(baseInfo.allowedRoots ? { allowedRoots: baseInfo.allowedRoots } : {}),
      assets: locked.cfg.exportAssets,
      locale: locked.cfg.locale,
      colorScheme: locked.cfg.colorScheme,
      extensionAssetsDir: path.join(deps.context.extensionPath, 'dist', 'assets'),
      stateSource: stateChoice.stateSource,
      ...(stateChoice.stateSnapshot ? { stateSnapshot: stateChoice.stateSnapshot } : {}),
      ...(locked.projectHost ? { projectHost: locked.projectHost } : {}),
      outputPath: saveUri.fsPath,
    });

    const imageWarnings = result.diagnostics.filter((d) => d.code === 'local.pdf.image-decode');
    if (imageWarnings.length > 0) {
      for (const warn of imageWarnings) {
        deps.outputChannel.appendLine(`[pdf warning] [${warn.code}] ${warn.message}`);
      }
      void vscode.window.showWarningMessage(
        `PDF exported with ${imageWarnings.length} image decode warning(s). See Rhemlet output channel for details.`,
      );
    }

    const action = await vscode.window.showInformationMessage(
      `Exported PDF to ${path.basename(saveUri.fsPath)}.`,
      'Reveal File',
    );
    if (action === 'Reveal File') {
      await vscode.commands.executeCommand('revealFileInOS', saveUri);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.outputChannel.appendLine(`[pdf error] ${message}`);
    void vscode.window.showErrorMessage(`Rhemlet PDF export failed: ${message}`);
  }
}

async function applyProjectStateToServices(
  deps: CommandDependencies,
  root: string,
  state: WorkspaceProjectState,
): Promise<void> {
  for (const line of formatProjectStateSummary(state)) {
    deps.outputChannel.appendLine(line);
  }
  const outcomes = await deps.languageService.setWorkspaceConfig(
    root,
    state.active?.host.config,
  );
  publishWorkspaceConfigOutcomes(deps, outcomes);
  deps.previewManager.refreshProjectRoot(root);
  deps.onProjectConfigChanged?.(root, state);
}

async function runEnableProjectExtensions(deps: CommandDependencies): Promise<void> {
  if (vscode.workspace.isTrusted !== true) {
    void vscode.window.showErrorMessage(
      'Project extensions are disabled in Restricted Mode. Trust this workspace to enable Rhemlet project extensions.',
    );
    return;
  }

  const folder = await resolveTargetWorkspaceFolder();
  if (!folder) {
    void vscode.window.showErrorMessage('Open a trusted workspace folder to enable project extensions.');
    return;
  }

  const wsConfig = vscode.workspace.getConfiguration('rhemlet', folder.uri);
  await wsConfig.update('projectExtensions.enabled', true, vscode.ConfigurationTarget.WorkspaceFolder);

  const projectConfig = buildWorkspaceProjectConfig(folder);
  const state = await deps.projectManager.loadWorkspace({
    ...projectConfig,
    isTrusted: true,
    enabled: true,
  });
  await applyProjectStateToServices(deps, folder.uri.fsPath, state);

  if (state.hasError) {
    void vscode.window.showWarningMessage(
      `Rhemlet project extensions enabled with errors: ${state.lastError ?? 'see output channel'}`,
    );
  } else {
    void vscode.window.showInformationMessage(
      `Enabled Rhemlet project extensions for ${folder.name}.`,
    );
  }
}

async function runDisableProjectExtensions(deps: CommandDependencies): Promise<void> {
  const folder = await resolveTargetWorkspaceFolder();
  if (!folder) {
    void vscode.window.showErrorMessage('No workspace folder selected.');
    return;
  }

  const wsConfig = vscode.workspace.getConfiguration('rhemlet', folder.uri);
  await wsConfig.update('projectExtensions.enabled', false, vscode.ConfigurationTarget.WorkspaceFolder);

  const state = await deps.projectManager.disable(folder.uri.fsPath);
  await applyProjectStateToServices(deps, folder.uri.fsPath, state);

  void vscode.window.showInformationMessage(
    `Disabled Rhemlet project extensions for ${folder.name}.`,
  );
}

async function runReloadProjectExtensions(deps: CommandDependencies): Promise<void> {
  if (vscode.workspace.isTrusted !== true) {
    void vscode.window.showErrorMessage(
      'Project extensions are disabled in Restricted Mode. Trust this workspace before reloading project extensions.',
    );
    return;
  }

  const folder = await resolveTargetWorkspaceFolder();
  if (!folder) {
    void vscode.window.showErrorMessage('Open a trusted workspace folder to reload project extensions.');
    return;
  }

  const state = await deps.projectManager.loadWorkspace(buildWorkspaceProjectConfig(folder));
  await applyProjectStateToServices(deps, folder.uri.fsPath, state);

  if (state.hasError) {
    void vscode.window.showErrorMessage(
      `Failed to reload Rhemlet project extensions: ${state.lastError ?? 'see output channel'}`,
    );
  } else {
    void vscode.window.showInformationMessage(
      `Reloaded Rhemlet project extensions for ${folder.name}.`,
    );
  }
}

async function runShowRuntimeInfo(deps: CommandDependencies): Promise<void> {
  const activeDoc = getActiveRhemletDocument(deps.previewManager);
  const stats = await deps.languageService.getStats(activeDoc?.uri.toString());
  const cfg = readRhemletConfig(activeDoc?.uri);

  const lines: string[] = [
    '=== Rhemlet Runtime Info ===',
    `Workspace Trusted: ${cfg.isTrusted}`,
    `Configured Backend: ${cfg.compilerBackend}`,
    `Resolved Backend: ${stats.backend}`,
    `Route: ${stats.route ?? '(none)'}`,
    `Fallback Reason: ${stats.fallbackReason ?? '(none)'}`,
    `Active Worker Sessions: ${stats.activeSessions}`,
    `Compile Count: ${stats.compileCount ?? 0}`,
    `Last Compile Timing: ${stats.lastCompileMs !== undefined ? `${stats.lastCompileMs.toFixed(2)} ms` : '(none)'}`,
  ];

  if (activeDoc) {
    lines.push(`Active Document: ${activeDoc.uri.toString()} (rev ${activeDoc.version})`);
  }

  const projectStates = deps.projectManager.listStates();
  if (projectStates.length === 0) {
    lines.push('Project Extensions: none loaded');
  } else {
    lines.push('Project Extensions:');
    for (const state of projectStates) {
      lines.push(...formatProjectStateSummary(state));
    }
  }

  deps.outputChannel.clear();
  for (const line of lines) {
    deps.outputChannel.appendLine(line);
  }
  deps.outputChannel.show(true);
}

export async function registerCommands(deps: CommandDependencies): Promise<void> {
  const handlers: Record<string, () => unknown> = {
    openPreviewToSide: () => runOpenPreview(deps, vscode.ViewColumn.Beside),
    openPreview: () => runOpenPreview(deps, vscode.ViewColumn.Active),
    importDataset: () => runImportDataset(deps),
    exportInteractiveHtml: () => runHtmlExport(deps, 'interactive'),
    exportStaticHtml: () => runHtmlExport(deps, 'static'),
    exportPdf: () => runExportPdf(deps),
    enableProjectExtensions: () => runEnableProjectExtensions(deps),
    disableProjectExtensions: () => runDisableProjectExtensions(deps),
    reloadProjectExtensions: () => runReloadProjectExtensions(deps),
    showRuntimeInfo: () => runShowRuntimeInfo(deps),
  };
  // The new extension has a separate Marketplace identity. Leave the old
  // command namespace to its original extension if it is enabled alongside us.
  const reserved = vscode.extensions.getExtension('reactivemd.reactive-md-vscode')
    ? undefined
    : new Set(await vscode.commands.getCommands(true));
  for (const [name, handler] of Object.entries(handlers)) {
    deps.context.subscriptions.push(vscode.commands.registerCommand(`rhemlet.${name}`, handler));
    const oldCommand = `reactiveMd.${name}`;
    if (reserved && !reserved.has(oldCommand)) {
      deps.context.subscriptions.push(vscode.commands.registerCommand(oldCommand, handler));
    }
  }
}
