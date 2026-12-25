/**
 * Registers ReactiveMD's live interactive preview as a native custom editor
 * (`reactiveMd.editor`) so it appears in the editor type selector and
 * "Reopen Editor With..." menus without changing default editor priority.
 */

import * as vscode from 'vscode';
import {
  ensureDocumentAnalyzed,
  getPreviewSnapshotInput,
  type CommandDependencies,
} from './commands';
import { REACTIVE_MD_CUSTOM_EDITOR_VIEW_TYPE } from './providers';

export const REACTIVE_MD_CUSTOM_EDITOR_CONTEXT_KEY = 'reactiveMd.customEditorActive';

function isReactiveMdCustomEditorTabActive(): boolean {
  const activeInput = vscode.window.tabGroups?.activeTabGroup?.activeTab?.input;
  const viewType = (activeInput as { viewType?: unknown } | undefined)?.viewType;
  return viewType === REACTIVE_MD_CUSTOM_EDITOR_VIEW_TYPE;
}

class ReactiveMdCustomEditorProvider implements vscode.CustomTextEditorProvider {
  constructor(private readonly deps: CommandDependencies) {}

  resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken,
  ): void | Thenable<void> {
    const uriString = document.uri.toString();
    const existing = this.deps.languageService.getDocument(uriString);

    this.deps.previewManager.attachCustomEditor(
      document,
      webviewPanel,
      getPreviewSnapshotInput(this.deps, document),
    );

    const isFresh =
      existing &&
      existing.doc.revision === document.version &&
      existing.source === document.getText() &&
      existing.document !== undefined;

    if (!isFresh) {
      void ensureDocumentAnalyzed(this.deps, document).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.outputChannel.appendLine(`[custom editor analyze error] ${uriString}: ${message}`);
      });
    }

    void vscode.commands.executeCommand(
      'setContext',
      REACTIVE_MD_CUSTOM_EDITOR_CONTEXT_KEY,
      true,
    );
  }
}

export function registerReactiveMdCustomEditor(deps: CommandDependencies): void {
  const provider = new ReactiveMdCustomEditorProvider(deps);

  deps.context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      REACTIVE_MD_CUSTOM_EDITOR_VIEW_TYPE,
      provider,
      {
        webviewOptions: {
          retainContextWhenHidden: true,
        },
      },
    ),
  );

  const updateActiveContext = () => {
    void vscode.commands.executeCommand(
      'setContext',
      REACTIVE_MD_CUSTOM_EDITOR_CONTEXT_KEY,
      isReactiveMdCustomEditorTabActive(),
    );
  };

  const tabGroups = vscode.window.tabGroups;
  if (tabGroups?.onDidChangeTabs) {
    deps.context.subscriptions.push(tabGroups.onDidChangeTabs(updateActiveContext));
  }
  if (tabGroups?.onDidChangeTabGroups) {
    deps.context.subscriptions.push(tabGroups.onDidChangeTabGroups(updateActiveContext));
  }
  if (vscode.window.onDidChangeActiveTextEditor) {
    deps.context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(updateActiveContext),
    );
  }
  updateActiveContext();
}
