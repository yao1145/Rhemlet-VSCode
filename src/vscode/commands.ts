/**
 * Registers all ReactiveMD VS Code commands declared in `package.json`.
 */

import * as path from 'node:path';
import * as vscode from 'vscode';
import { collectDocumentAssetRefs } from '../export/asset-collector';
import {
  exportDocumentToHtml,
  type ExportHtmlStateSnapshot,
  type HtmlExportMode,
  type HtmlStateSource,
} from '../export/html-exporter';
import {
  exportDocumentToPdf,
  probePdfCapability,
} from '../export/pdf-exporter';
import type {
  ProjectManager,
  WorkspaceProjectState,
} from '../project/project-manager';
import type { ReactiveMdLanguageService } from '../service/language-service';
import {
  buildWorkspaceProjectConfig,
  readReactiveMdConfig,
  resolveWorkspaceRoot,
  toWorkerRuntimeOptions,
} from './config';
import type { PreviewManager } from './preview-manager';
import { isReactiveMdDocument, syncDiagnostics } from './providers';

export interface CommandDependencies {
  readonly context: vscode.ExtensionContext;
  readonly languageService: ReactiveMdLanguageService;
  readonly projectManager: ProjectManager;
  readonly previewManager: PreviewManager;
  readonly diagnostics: vscode.DiagnosticCollection;
  readonly outputChannel: vscode.OutputChannel;
  readonly onProjectConfigChanged?: (root: string, state: WorkspaceProjectState) => void;
}

function getActiveReactiveMdDocument(): vscode.TextDocument | undefined {
  const doc = vscode.window.activeTextEditor?.document;
  return isReactiveMdDocument(doc) ? doc : undefined;
}

function getBaseFileName(document: vscode.TextDocument): string {
  if (document.uri.scheme === 'file') {
    const raw = path.basename(document.uri.fsPath);
    if (raw.endsWith('.reactive.md')) return raw.slice(0, -'.reactive.md'.length);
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
    { placeHolder: 'Select workspace folder for ReactiveMD project extensions' },
  );
  return picked?.folder;
}

async function ensureDocumentAnalyzed(
  deps: CommandDependencies,
  document: vscode.TextDocument,
): Promise<void> {
  const cfg = readReactiveMdConfig(document.uri);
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
  if (outcome.accepted) {
    syncDiagnostics(deps.diagnostics, document, outcome.diagnostics);
    deps.previewManager.updateSnapshot(uriString, {
      doc: outcome.doc,
      compiled: outcome.document ?? null,
      source: document.getText(),
      stale: !outcome.document,
      diagnostics: outcome.diagnostics,
      backend: outcome.stats?.backend === 'wasm' || outcome.stats?.backend === 'js'
        ? outcome.stats.backend
        : undefined,
      timingMs: outcome.timingMs,
    });
  }
}

async function resolveExportBaseDir(
  deps: CommandDependencies,
  document: vscode.TextDocument,
): Promise<{ baseDir?: string; allowedRoots?: readonly string[]; cancelled: boolean }> {
  const workspaceRoot = resolveWorkspaceRoot(document.uri);
  if (document.uri.scheme === 'file') {
    const baseDir = path.dirname(document.uri.fsPath);
    return {
      baseDir,
      allowedRoots: workspaceRoot ? [workspaceRoot, baseDir] : [baseDir],
      cancelled: false,
    };
  }

  // Untitled document: check if local relative assets exist.
  const snap = deps.languageService.getDocument(document.uri.toString());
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
    title: 'Select base directory for local assets in untitled ReactiveMD document',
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
  document: vscode.TextDocument,
): Promise<
  | {
      cancelled: false;
      stateSource: HtmlStateSource;
      stateSnapshot?: ExportHtmlStateSnapshot;
    }
  | { cancelled: true }
  | { cancelled: false; error: string }
> {
  const uriString = document.uri.toString();
  const cfg = readReactiveMdConfig(document.uri);
  const previewOpen = deps.previewManager.hasOpenPreview(uriString);

  if (!previewOpen) {
    if (cfg.exportDefaultStateSource === 'preview') {
      void vscode.window.showInformationMessage(
        'ReactiveMD preview is not open; exporting with document initial values.',
      );
    }
    return { cancelled: false, stateSource: 'initial' };
  }

  const items: Array<{ label: string; description: string; value: HtmlStateSource }> =
    cfg.exportDefaultStateSource === 'preview'
      ? [
          {
            label: 'Current Preview Values',
            description: 'Default (from reactiveMd.export.defaultStateSource)',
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
            description: 'Default (from reactiveMd.export.defaultStateSource)',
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

  const expectedDoc =
    deps.previewManager.getActiveDoc(uriString) ??
    deps.languageService.getDocument(uriString)?.doc;
  if (!expectedDoc) {
    return {
      cancelled: false,
      error: 'Unable to determine active document identity for preview state snapshot.',
    };
  }

  const snap = await deps.previewManager.requestStateSnapshot(uriString, expectedDoc);
  if (!snap) {
    return {
      cancelled: false,
      error: 'Failed to capture a matching state snapshot from the preview. Wait for compilation to finish and try again.',
    };
  }

  const workspaceRoot = resolveWorkspaceRoot(document.uri);
  const projectHost = workspaceRoot ? deps.projectManager.getProjectHost(workspaceRoot) : undefined;
  const activeConfigKey = projectHost?.host.config.key ?? expectedDoc.configKey;

  return {
    cancelled: false,
    stateSource: 'preview',
    stateSnapshot: {
      stateFile: snap.state.stateFile,
      ...(snap.state.macroState !== undefined ? { macroState: snap.state.macroState } : {}),
      ...(snap.state.componentState !== undefined ? { componentState: snap.state.componentState } : {}),
      expectedRevision: expectedDoc.revision,
      actualRevision: snap.doc.revision,
      expectedConfigKey: activeConfigKey,
      actualConfigKey: snap.doc.configKey,
    },
  };
}

async function runHtmlExport(deps: CommandDependencies, mode: HtmlExportMode): Promise<void> {
  const document = getActiveReactiveMdDocument();
  if (!document) {
    void vscode.window.showErrorMessage('Open a ReactiveMD (.reactive.md) document to export.');
    return;
  }

  const cfg = readReactiveMdConfig(document.uri);
  const baseInfo = await resolveExportBaseDir(deps, document);
  if (baseInfo.cancelled) return;

  const stateChoice = await resolveExportState(deps, document);
  if (stateChoice.cancelled) return;
  if ('error' in stateChoice) {
    void vscode.window.showErrorMessage(`ReactiveMD export failed: ${stateChoice.error}`);
    return;
  }

  const defaultBase = getBaseFileName(document);
  const defaultDir =
    baseInfo.baseDir ??
    (document.uri.scheme === 'file' ? path.dirname(document.uri.fsPath) : undefined);
  const defaultUri = defaultDir
    ? vscode.Uri.file(path.join(defaultDir, `${defaultBase}.html`))
    : undefined;

  const saveUri = await vscode.window.showSaveDialog({
    ...(defaultUri ? { defaultUri } : {}),
    filters: { HTML: ['html', 'htm'] },
    saveLabel: mode === 'interactive' ? 'Export Interactive HTML' : 'Export Static HTML',
  });
  if (!saveUri) return;

  const workspaceRoot = resolveWorkspaceRoot(document.uri);
  const projectHost =
    cfg.isTrusted && cfg.projectExtensions.enabled && workspaceRoot
      ? deps.projectManager.getProjectHost(workspaceRoot)
      : undefined;

  try {
    const result = await exportDocumentToHtml({
      source: document.getText(),
      mode,
      title: defaultBase,
      ...(baseInfo.baseDir ? { baseDir: baseInfo.baseDir } : {}),
      ...(baseInfo.allowedRoots ? { allowedRoots: baseInfo.allowedRoots } : {}),
      assets: cfg.exportAssets,
      locale: cfg.locale,
      colorScheme: cfg.colorScheme,
      extensionAssetsDir: path.join(deps.context.extensionPath, 'dist', 'assets'),
      stateSource: stateChoice.stateSource,
      ...(stateChoice.stateSnapshot ? { stateSnapshot: stateChoice.stateSnapshot } : {}),
      ...(projectHost ? { projectHost } : {}),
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
        `Exported HTML, but ${result.rejectedAssets.length} local asset(s) were skipped. See ReactiveMD output channel for details.`,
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
    void vscode.window.showErrorMessage(`ReactiveMD ${mode} HTML export failed: ${message}`);
  }
}

async function runOpenPreview(
  deps: CommandDependencies,
  viewColumn: vscode.ViewColumn,
): Promise<void> {
  const document = getActiveReactiveMdDocument();
  if (!document) {
    void vscode.window.showErrorMessage('Open a ReactiveMD (.reactive.md) document to preview.');
    return;
  }

  await ensureDocumentAnalyzed(deps, document);
  const snap = deps.languageService.getDocument(document.uri.toString());
  deps.previewManager.openOrReveal(
    document,
    viewColumn,
    snap
      ? {
          doc: snap.doc,
          compiled: snap.document ?? null,
          source: snap.source,
          stale: !snap.document,
          diagnostics: snap.diagnostics,
          backend:
            snap.stats?.backend === 'wasm' || snap.stats?.backend === 'js'
              ? snap.stats.backend
              : undefined,
          timingMs: snap.stats?.lastCompileMs,
        }
      : undefined,
  );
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
    language: 'reactive-md',
    content: result.payload.source,
  });
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.Active);
}

async function runExportPdf(deps: CommandDependencies): Promise<void> {
  const document = getActiveReactiveMdDocument();
  if (!document) {
    void vscode.window.showErrorMessage('Open a ReactiveMD (.reactive.md) document to export PDF.');
    return;
  }

  const cfg = readReactiveMdConfig(document.uri);
  const isTrusted = vscode.workspace.isTrusted === true;
  const executablePath = isTrusted ? cfg.pdfExecutablePath : undefined;

  if (cfg.pdfExecutableBlockedByTrust) {
    deps.outputChannel.appendLine(
      '[pdf] Custom reactiveMd.pdf.executablePath ignored because this workspace is in Restricted Mode.',
    );
  }

  const capability = await probePdfCapability({
    isTrusted,
    executablePath,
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

  const baseInfo = await resolveExportBaseDir(deps, document);
  if (baseInfo.cancelled) return;

  const stateChoice = await resolveExportState(deps, document);
  if (stateChoice.cancelled) return;
  if ('error' in stateChoice) {
    void vscode.window.showErrorMessage(`ReactiveMD PDF export failed: ${stateChoice.error}`);
    return;
  }

  const defaultBase = getBaseFileName(document);
  const defaultDir =
    baseInfo.baseDir ??
    (document.uri.scheme === 'file' ? path.dirname(document.uri.fsPath) : undefined);
  const defaultUri = defaultDir
    ? vscode.Uri.file(path.join(defaultDir, `${defaultBase}.pdf`))
    : undefined;

  const saveUri = await vscode.window.showSaveDialog({
    ...(defaultUri ? { defaultUri } : {}),
    filters: { PDF: ['pdf'] },
    saveLabel: 'Export PDF',
  });
  if (!saveUri) return;

  const workspaceRoot = resolveWorkspaceRoot(document.uri);
  const projectHost =
    isTrusted && cfg.projectExtensions.enabled && workspaceRoot
      ? deps.projectManager.getProjectHost(workspaceRoot)
      : undefined;

  try {
    const result = await exportDocumentToPdf({
      source: document.getText(),
      title: defaultBase,
      isTrusted,
      ...(executablePath ? { executablePath } : {}),
      format: cfg.pdfFormat,
      ...(baseInfo.baseDir ? { baseDir: baseInfo.baseDir } : {}),
      ...(baseInfo.allowedRoots ? { allowedRoots: baseInfo.allowedRoots } : {}),
      assets: cfg.exportAssets,
      locale: cfg.locale,
      colorScheme: cfg.colorScheme,
      extensionAssetsDir: path.join(deps.context.extensionPath, 'dist', 'assets'),
      stateSource: stateChoice.stateSource,
      ...(stateChoice.stateSnapshot ? { stateSnapshot: stateChoice.stateSnapshot } : {}),
      ...(projectHost ? { projectHost } : {}),
      outputPath: saveUri.fsPath,
    });

    const imageWarnings = result.diagnostics.filter((d) => d.code === 'local.pdf.image-decode');
    if (imageWarnings.length > 0) {
      for (const warn of imageWarnings) {
        deps.outputChannel.appendLine(`[pdf warning] [${warn.code}] ${warn.message}`);
      }
      void vscode.window.showWarningMessage(
        `PDF exported with ${imageWarnings.length} image decode warning(s). See ReactiveMD output channel for details.`,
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
    void vscode.window.showErrorMessage(`ReactiveMD PDF export failed: ${message}`);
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
  await deps.languageService.setWorkspaceConfig(
    root,
    state.active?.host.config,
  );
  deps.previewManager.refreshProjectRoot(root);
  deps.onProjectConfigChanged?.(root, state);
}

async function runEnableProjectExtensions(deps: CommandDependencies): Promise<void> {
  if (vscode.workspace.isTrusted !== true) {
    void vscode.window.showErrorMessage(
      'Project extensions are disabled in Restricted Mode. Trust this workspace to enable ReactiveMD project extensions.',
    );
    return;
  }

  const folder = await resolveTargetWorkspaceFolder();
  if (!folder) {
    void vscode.window.showErrorMessage('Open a trusted workspace folder to enable project extensions.');
    return;
  }

  const wsConfig = vscode.workspace.getConfiguration('reactiveMd', folder.uri);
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
      `ReactiveMD project extensions enabled with errors: ${state.lastError ?? 'see output channel'}`,
    );
  } else {
    void vscode.window.showInformationMessage(
      `Enabled ReactiveMD project extensions for ${folder.name}.`,
    );
  }
}

async function runDisableProjectExtensions(deps: CommandDependencies): Promise<void> {
  const folder = await resolveTargetWorkspaceFolder();
  if (!folder) {
    void vscode.window.showErrorMessage('No workspace folder selected.');
    return;
  }

  const wsConfig = vscode.workspace.getConfiguration('reactiveMd', folder.uri);
  await wsConfig.update('projectExtensions.enabled', false, vscode.ConfigurationTarget.WorkspaceFolder);

  const state = await deps.projectManager.disable(folder.uri.fsPath);
  await applyProjectStateToServices(deps, folder.uri.fsPath, state);

  void vscode.window.showInformationMessage(
    `Disabled ReactiveMD project extensions for ${folder.name}.`,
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
      `Failed to reload ReactiveMD project extensions: ${state.lastError ?? 'see output channel'}`,
    );
  } else {
    void vscode.window.showInformationMessage(
      `Reloaded ReactiveMD project extensions for ${folder.name}.`,
    );
  }
}

async function runShowRuntimeInfo(deps: CommandDependencies): Promise<void> {
  const activeDoc = getActiveReactiveMdDocument();
  const stats = await deps.languageService.getStats(activeDoc?.uri.toString());
  const cfg = readReactiveMdConfig(activeDoc?.uri);

  const lines: string[] = [
    '=== ReactiveMD Runtime Info ===',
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

export function registerCommands(deps: CommandDependencies): void {
  deps.context.subscriptions.push(
    vscode.commands.registerCommand('reactiveMd.openPreviewToSide', () =>
      runOpenPreview(deps, vscode.ViewColumn.Beside),
    ),
    vscode.commands.registerCommand('reactiveMd.openPreview', () =>
      runOpenPreview(deps, vscode.ViewColumn.Active),
    ),
    vscode.commands.registerCommand('reactiveMd.importDataset', () =>
      runImportDataset(deps),
    ),
    vscode.commands.registerCommand('reactiveMd.exportInteractiveHtml', () =>
      runHtmlExport(deps, 'interactive'),
    ),
    vscode.commands.registerCommand('reactiveMd.exportStaticHtml', () =>
      runHtmlExport(deps, 'static'),
    ),
    vscode.commands.registerCommand('reactiveMd.exportPdf', () =>
      runExportPdf(deps),
    ),
    vscode.commands.registerCommand('reactiveMd.enableProjectExtensions', () =>
      runEnableProjectExtensions(deps),
    ),
    vscode.commands.registerCommand('reactiveMd.disableProjectExtensions', () =>
      runDisableProjectExtensions(deps),
    ),
    vscode.commands.registerCommand('reactiveMd.reloadProjectExtensions', () =>
      runReloadProjectExtensions(deps),
    ),
    vscode.commands.registerCommand('reactiveMd.showRuntimeInfo', () =>
      runShowRuntimeInfo(deps),
    ),
  );
}
