/**
 * VS Code extension entry point for ReactiveMD.
 */

import * as path from 'node:path';
import * as vscode from 'vscode';
import { ProjectManager } from './project/project-manager';
import { ReactiveMdLanguageService } from './service/language-service';
import { WorkerClient } from './service/worker-client';
import {
  publishAnalysisOutcome,
  publishWorkspaceConfigOutcomes,
  registerCommands,
  type CommandDependencies,
} from './vscode/commands';
import { registerReactiveMdCustomEditor } from './vscode/custom-editor';
import {
  buildWorkspaceProjectConfig,
  readReactiveMdConfig,
  resolveWorkspaceRoot,
  toWorkerRuntimeOptions,
} from './vscode/config';
import { PreviewManager } from './vscode/preview-manager';
import {
  clearDiagnostics,
  isReactiveMdDocument,
  registerLanguageProviders,
} from './vscode/providers';

interface ExtensionRuntimeState {
  readonly outputChannel: vscode.OutputChannel;
  readonly diagnostics: vscode.DiagnosticCollection;
  readonly workerClient: WorkerClient;
  readonly languageService: ReactiveMdLanguageService;
  readonly projectManager: ProjectManager;
  readonly previewManager: PreviewManager;
  readonly watchers: Map<string, vscode.FileSystemWatcher[]>;
  readonly reloadTimers: Map<string, ReturnType<typeof setTimeout>>;
}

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

  const cfg = readReactiveMdConfig(folder.uri);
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
  if (!isReactiveMdDocument(document)) return;
  const cfg = readReactiveMdConfig(document.uri);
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
    if (event && !event.affectsConfiguration('reactiveMd.projectExtensions', folder.uri)) continue;
    const cfg = readReactiveMdConfig(folder.uri);
    if (cfg.isTrusted && cfg.projectExtensions.enabled) {
      await reloadWorkspaceFolder(state, folder);
    } else {
      disposeWatchersForRoot(state, folder.uri.fsPath);
      await state.projectManager.loadWorkspace(buildWorkspaceProjectConfig(folder));
      const outcomes = await state.languageService.setWorkspaceConfig(folder.uri.fsPath, undefined);
      publishWorkspaceConfigOutcomes(state, outcomes);
      state.previewManager.refreshProjectRoot(folder.uri.fsPath);
    }
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const outputChannel = vscode.window.createOutputChannel('ReactiveMD');
  const diagnostics = vscode.languages.createDiagnosticCollection('reactive-md');
  const workerScript = path.join(context.extensionPath, 'dist', 'worker', 'analysis-worker.mjs');
  const workerClient = new WorkerClient({ workerScript });

  const initialConfig = readReactiveMdConfig();
  const languageService = new ReactiveMdLanguageService({
    transport: workerClient,
    defaultRuntimeOptions: toWorkerRuntimeOptions(initialConfig),
    defaultLocale: initialConfig.locale,
  });

  const cacheDir = path.join(context.globalStorageUri.fsPath, 'project-cache');
  const projectManager = new ProjectManager({ cacheDir });
  const previewManager = new PreviewManager({
    extensionPath: context.extensionPath,
    projectManager,
    outputChannel,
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
  registerCommands(commandDeps);
  registerReactiveMdCustomEditor(commandDeps);

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => {
      void analyzeDocument(state, doc, 'open');
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      void analyzeDocument(state, event.document, 'update');
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (!isReactiveMdDocument(doc)) return;
      const uriString = doc.uri.toString();
      clearDiagnostics(diagnostics, doc.uri);
      void languageService.closeDocument(uriString);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      void analyzeDocument(state, doc, 'update');
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      const doc = event.textEditor.document;
      if (!isReactiveMdDocument(doc)) return;
      const cfg = readReactiveMdConfig(doc.uri);
      if (!cfg.syncScroll) return;
      const selection = event.selections[0];
      if (!selection) return;
      const start = doc.offsetAt(selection.start);
      const end = doc.offsetAt(selection.end);
      previewManager.revealSourceRange(doc.uri.toString(), { start, end });
    }),
    vscode.window.onDidChangeActiveColorTheme(() => {
      previewManager.updateTheme();
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('reactiveMd')) return;

      const latest = readReactiveMdConfig();
      languageService.setDefaultRuntimeOptions(toWorkerRuntimeOptions(latest));

      if (event.affectsConfiguration('reactiveMd.preview.colorScheme')) {
        previewManager.updateTheme();
      }
      if (event.affectsConfiguration('reactiveMd.preview.locale')) {
        previewManager.refreshAll();
      }
      if (event.affectsConfiguration('reactiveMd.projectExtensions')) {
        void syncAllWorkspaceFolders(state, event);
      }
      if (
        event.affectsConfiguration('reactiveMd.compiler.backend') ||
        event.affectsConfiguration('reactiveMd.preview.locale')
      ) {
        for (const doc of vscode.workspace.textDocuments) {
          if (isReactiveMdDocument(doc)) {
            void analyzeDocument(state, doc, 'update');
          }
        }
      }
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      outputChannel.appendLine('[trust] Workspace trust granted; syncing ReactiveMD configuration.');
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
        const cfg = readReactiveMdConfig(added.uri);
        if (cfg.isTrusted && cfg.projectExtensions.enabled) {
          void reloadWorkspaceFolder(state, added);
        }
      }
    }),
  );

  // Load enabled trusted project extensions first so initial analyses use them.
  await syncAllWorkspaceFolders(state);

  // Analyze already-open reactive-md documents immediately on activation.
  await Promise.all(
    vscode.workspace.textDocuments
      .filter((doc) => isReactiveMdDocument(doc))
      .map((doc) => analyzeDocument(state, doc, 'open')),
  );
}

export async function deactivate(): Promise<void> {
  const state = activeRuntime;
  activeRuntime = undefined;
  if (!state) return;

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
