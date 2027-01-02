/**
 * VS Code extension entry point for Rhemlet.
 */

import * as path from 'node:path';
import * as vscode from 'vscode';
import { RhemletLanguageService } from './service/language-service';
import { WorkerClient } from './service/worker-client';
import {
  publishAnalysisOutcome,
  publishWorkspaceConfigOutcomes,
  registerCommands,
  type CommandDependencies,
} from './vscode/commands';
import { registerRhemletCustomEditor } from './vscode/custom-editor';
import {
  affectsRhemletConfiguration,
  buildWorkspaceProjectConfig,
  readRhemletConfig,
  resolveWorkspaceRoot,
  toWorkerRuntimeOptions,
} from './vscode/config';
import { LazyProjectManager } from './vscode/lazy-project-manager';
import { PreviewManager } from './vscode/preview-manager';
import {
  clearDiagnostics,
  isRhemletDocument,
  RHEMLET_LANGUAGE_ID,
  registerLanguageProviders,
} from './vscode/providers';

interface ExtensionRuntimeState {
  readonly outputChannel: vscode.OutputChannel;
  readonly diagnostics: vscode.DiagnosticCollection;
  readonly workerClient: WorkerClient;
  readonly languageService: RhemletLanguageService;
  readonly projectManager: LazyProjectManager;
  readonly previewManager: PreviewManager;
  readonly watchers: Map<string, vscode.FileSystemWatcher[]>;
  readonly reloadTimers: Map<string, ReturnType<typeof setTimeout>>;
  selectionRevealTimer?: ReturnType<typeof setTimeout>;
}

const SELECTION_REVEAL_DEBOUNCE_MS = 80;

let activeRuntime: ExtensionRuntimeState | undefined;

function disposeWatchersForRoot(state: ExtensionRuntimeState, rootKey: string): void {
  const timer = state.reloadTimers.get(rootKey);
  if (timer !== undefined) {
    clearTimeout(timer);
    state.reloadTimers.delete(rootKey);
  }
  const existing = state.watchers.get(rootKey);
  if (existing) {
    for (const watcher of existing) {
      watcher.dispose();
    }
    state.watchers.delete(rootKey);
  }
}

function scheduleProjectReload(
  state: ExtensionRuntimeState,
  folder: vscode.WorkspaceFolder,
): void {
  const rootKey = folder.uri.fsPath;
  const previous = state.reloadTimers.get(rootKey);
  if (previous !== undefined) {
    clearTimeout(previous);
  }
  const timer = setTimeout(() => {
    state.reloadTimers.delete(rootKey);
    void reloadWorkspaceFolder(state, folder);
  }, 200);
  state.reloadTimers.set(rootKey, timer);
}

function setupWatchersForFolder(
  state: ExtensionRuntimeState,
  folder: vscode.WorkspaceFolder,
): void {
  const rootKey = folder.uri.fsPath;
  disposeWatchersForRoot(state, rootKey);

  const cfg = readRhemletConfig(folder.uri);
  if (!cfg.isTrusted || !cfg.projectExtensions.enabled) {
    return;
  }

  const patterns: string[] = [];
  if (cfg.projectExtensions.extensionsEntry) {
    patterns.push(cfg.projectExtensions.extensionsEntry);
  } else {
    patterns.push(`${cfg.projectExtensions.pluginDir}/**`);
    patterns.push(`${cfg.projectExtensions.themeDir}/**`);
  }

  const folderWatchers: vscode.FileSystemWatcher[] = [];
  for (const glob of patterns) {
    const pattern = new vscode.RelativePattern(folder, glob);
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const onChange = () => scheduleProjectReload(state, folder);
    watcher.onDidCreate(onChange);
    watcher.onDidChange(onChange);
    watcher.onDidDelete(onChange);
    folderWatchers.push(watcher);
  }
  state.watchers.set(rootKey, folderWatchers);
}

async function analyzeDocument(
  state: ExtensionRuntimeState,
  document: vscode.TextDocument,
  mode: 'open' | 'update',
): Promise<void> {
  if (!isRhemletDocument(document, state.previewManager)) return;
  const cfg = readRhemletConfig(document.uri);
  const workspaceRoot = resolveWorkspaceRoot(document.uri);
  const uriString = document.uri.toString();
  const runtimeOptions = toWorkerRuntimeOptions(cfg);

  const outcome =
    mode === 'open'
      ? await state.languageService.openDocument(
          uriString,
          document.getText(),
          document.version,
          workspaceRoot,
          runtimeOptions,
        )
      : await state.languageService.updateDocument(
          uriString,
          document.getText(),
          document.version,
          workspaceRoot,
          runtimeOptions,
        );

  if (!outcome.accepted) {
    if (outcome.error) {
      state.outputChannel.appendLine(
        `[analyze error] ${uriString}: [${outcome.error.code}] ${outcome.error.message}`,
      );
    }
    return;
  }

  publishAnalysisOutcome(state, document, outcome);
}

async function reloadWorkspaceFolder(
  state: ExtensionRuntimeState,
  folder: vscode.WorkspaceFolder,
): Promise<void> {
  const projectConfig = buildWorkspaceProjectConfig(folder);
  const projectState = await state.projectManager.loadWorkspace(projectConfig);
  const outcomes = await state.languageService.setWorkspaceConfig(
    folder.uri.fsPath,
    projectState.active?.host.config,
  );
  publishWorkspaceConfigOutcomes(state, outcomes);
  setupWatchersForFolder(state, folder);
  state.previewManager.refreshProjectRoot(folder.uri.fsPath);
}

async function syncAllWorkspaceFolders(state: ExtensionRuntimeState, event?: vscode.ConfigurationChangeEvent): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const folder of folders) {
    if (event && !affectsRhemletConfiguration(event, 'projectExtensions', folder.uri)) continue;
    const cfg = readRhemletConfig(folder.uri);
    if (cfg.isTrusted && cfg.projectExtensions.enabled) {
      await reloadWorkspaceFolder(state, folder);
    } else {
      disposeWatchersForRoot(state, folder.uri.fsPath);
      if (state.projectManager.getState(folder.uri.fsPath)) {
        await state.projectManager.loadWorkspace(buildWorkspaceProjectConfig(folder));
      }
      const outcomes = await state.languageService.setWorkspaceConfig(folder.uri.fsPath, undefined);
      publishWorkspaceConfigOutcomes(state, outcomes);
      state.previewManager.refreshProjectRoot(folder.uri.fsPath);
    }
  }
}

async function migrateMarkdownAssociation(output: vscode.OutputChannel): Promise<void> {
  if (vscode.extensions.getExtension('reactivemd.reactive-md-vscode')) return;

  // Read only user settings so workspace-specific globs never leak into the profile.
  const files = vscode.workspace.getConfiguration('files');
  const associations = files.inspect<Record<string, string>>('associations')?.globalValue;
  if (associations?.['*.md'] !== 'reactive-md') return;

  try {
    await files.update('associations', {
      ...associations,
      '*.md': RHEMLET_LANGUAGE_ID,
    }, vscode.ConfigurationTarget.Global);
  } catch (error) {
    output.appendLine(`[settings] Could not migrate files.associations for *.md: ${error}`);
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const outputChannel = vscode.window.createOutputChannel('Rhemlet');
  await migrateMarkdownAssociation(outputChannel);
  const diagnostics = vscode.languages.createDiagnosticCollection('rhemlet');
  const workerScript = path.join(context.extensionPath, 'dist', 'worker', 'analysis-worker.mjs');
  const workerClient = new WorkerClient({ workerScript });

  const initialConfig = readRhemletConfig();
  const languageService = new RhemletLanguageService({
    transport: workerClient,
    defaultRuntimeOptions: toWorkerRuntimeOptions(initialConfig),
    defaultLocale: initialConfig.locale,
  });

  const cacheDir = path.join(context.globalStorageUri.fsPath, 'project-cache');
  const projectManager = new LazyProjectManager({ cacheDir });
  const previewManager = new PreviewManager({
    extensionPath: context.extensionPath,
    projectManager,
    outputChannel,
    onLastClosed(uri) {
      const doc = vscode.workspace.textDocuments.find((open) => open.uri.toString() === uri.toString());
      if (!isRhemletDocument(doc) && languageService.getDocument(uri.toString())) {
        clearDiagnostics(diagnostics, uri);
        void languageService.closeDocument(uri.toString());
      }
    },
  });

  const state: ExtensionRuntimeState = {
    outputChannel,
    diagnostics,
    workerClient,
    languageService,
    projectManager,
    previewManager,
    watchers: new Map(),
    reloadTimers: new Map(),
  };
  activeRuntime = state;

  context.subscriptions.push(outputChannel, diagnostics, previewManager);

  registerLanguageProviders(context, languageService);
  const commandDeps: CommandDependencies = {
    context,
    languageService,
    projectManager,
    previewManager,
    diagnostics,
    outputChannel,
    onProjectConfigChanged: (root) => {
      const folder = vscode.workspace.workspaceFolders?.find((item) => item.uri.fsPath === root);
      if (folder) setupWatchersForFolder(state, folder);
    },
  };
  await registerCommands(commandDeps);
  registerRhemletCustomEditor(commandDeps);

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => {
      void analyzeDocument(state, doc, 'open');
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (Array.isArray(event.contentChanges) && event.contentChanges.length === 0) return;
      void analyzeDocument(state, event.document, 'update');
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      const uriString = doc.uri.toString();
      if (!isRhemletDocument(doc, state.previewManager) && !languageService.getDocument(uriString)) return;
      clearDiagnostics(diagnostics, doc.uri);
      void languageService.closeDocument(uriString);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      void analyzeDocument(state, doc, 'update');
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      const doc = event.textEditor.document;
      if (!isRhemletDocument(doc, state.previewManager)) return;
      const cfg = readRhemletConfig(doc.uri);
      if (!cfg.syncScroll) return;
      const selection = event.selections[0];
      if (!selection) return;
      const start = doc.offsetAt(selection.start);
      const end = doc.offsetAt(selection.end);
      const uriString = doc.uri.toString();
      if (state.selectionRevealTimer !== undefined) {
        clearTimeout(state.selectionRevealTimer);
      }
      state.selectionRevealTimer = setTimeout(() => {
        state.selectionRevealTimer = undefined;
        previewManager.revealSourceRange(uriString, { start, end });
      }, SELECTION_REVEAL_DEBOUNCE_MS);
    }),
    vscode.window.onDidChangeActiveColorTheme(() => {
      previewManager.updateTheme();
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!affectsRhemletConfiguration(event)) return;

      const latest = readRhemletConfig();
      languageService.setDefaultRuntimeOptions(toWorkerRuntimeOptions(latest));

      if (affectsRhemletConfiguration(event, 'preview.colorScheme')) {
        previewManager.updateTheme();
      }
      if (affectsRhemletConfiguration(event, 'projectExtensions')) {
        void syncAllWorkspaceFolders(state, event);
      }
      if (
        affectsRhemletConfiguration(event, 'compiler.backend') ||
        affectsRhemletConfiguration(event, 'preview.locale')
      ) {
        for (const doc of vscode.workspace.textDocuments) {
          if (isRhemletDocument(doc, state.previewManager)) {
            void analyzeDocument(state, doc, 'update');
          }
        }
      }
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      outputChannel.appendLine('[trust] Workspace trust granted; syncing Rhemlet configuration.');
      void syncAllWorkspaceFolders(state);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders((event) => {
      for (const removed of event.removed) {
        disposeWatchersForRoot(state, removed.uri.fsPath);
        void projectManager.disable(removed.uri.fsPath);
        void languageService.setWorkspaceConfig(removed.uri.fsPath, undefined).then((outcomes) => {
          publishWorkspaceConfigOutcomes(state, outcomes);
          previewManager.refreshProjectRoot(removed.uri.fsPath);
        });
      }
      for (const added of event.added) {
        const cfg = readRhemletConfig(added.uri);
        if (cfg.isTrusted && cfg.projectExtensions.enabled) {
          void reloadWorkspaceFolder(state, added);
        }
      }
    }),
  );

  // Load enabled trusted project extensions first so initial analyses use them.
  await syncAllWorkspaceFolders(state);

  // Analyze already-open rhemlet documents immediately on activation.
  await Promise.all(
    vscode.workspace.textDocuments
      .filter((doc) => isRhemletDocument(doc, state.previewManager))
      .map((doc) => analyzeDocument(state, doc, 'open')),
  );
}

export async function deactivate(): Promise<void> {
  const state = activeRuntime;
  activeRuntime = undefined;
  if (!state) return;

  if (state.selectionRevealTimer !== undefined) {
    clearTimeout(state.selectionRevealTimer);
    state.selectionRevealTimer = undefined;
  }
  for (const rootKey of [...state.watchers.keys()]) {
    disposeWatchersForRoot(state, rootKey);
  }
  for (const timer of state.reloadTimers.values()) {
    clearTimeout(timer);
  }
  state.reloadTimers.clear();

  state.previewManager.dispose();
  await state.projectManager.dispose();
  await state.languageService.dispose();
}
