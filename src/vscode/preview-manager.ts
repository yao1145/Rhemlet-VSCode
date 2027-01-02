/**
 * Manages Rhemlet preview Webview panels with strict CSP, nonce-gated
 * project host script loading, verified local raster asset URIs, validated
 * Host <-> Webview messaging, and state snapshot requests for export.
 */

import * as path from 'node:path';
import * as vscode from 'vscode';
import type { LocalDocument } from '@rhemlet/engine';
import type { UnifiedDiagnostic } from '../core/diagnostics';
import type { SourceRange } from '../core/position';
import {
  isExactRevisionMatch,
  isWebviewToHostMessage,
  sameDocumentSession,
  validateWebviewMessageForIdentity,
  type DocumentIdentity,
  type HostToWebviewMessage,
  type PreviewRenderState,
  type ResolvedCompilerBackend,
  type StateSnapshotMessage,
} from '../core/protocol';
import { buildWebviewCsp, createCspNonce, resolveSafeLinkTarget } from '../core/security';
import { resolveWebviewAssetPaths } from '../export/asset-collector';
import type { ProjectManagerLike } from './lazy-project-manager';
import { readRhemletConfig, resolveWorkspaceRoot } from './config';

interface PendingStateRequest {
  readonly requestId: string;
  readonly expectedDoc: DocumentIdentity;
  readonly resolve: (msg: StateSnapshotMessage | undefined) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface PreviewSnapshotInput {
  readonly doc: DocumentIdentity;
  readonly compiled: unknown;
  readonly source: string;
  readonly renderState?: PreviewRenderState;
  readonly stale?: boolean;
  readonly diagnostics?: readonly UnifiedDiagnostic[];
  readonly backend?: ResolvedCompilerBackend;
  readonly timingMs?: number;
}

interface PreviewRenderPayload extends PreviewSnapshotInput {
  readonly renderState: PreviewRenderState;
  readonly stale: boolean;
}

export function computePreviewRenderState(options: {
  readonly hasDocument: boolean;
  readonly hasErrors: boolean;
  readonly hasPreviousValidPreview: boolean;
}): PreviewRenderState {
  if (!options.hasDocument) {
    return 'stale-previous';
  }
  if (!options.hasErrors) {
    return 'normal';
  }
  if (options.hasPreviousValidPreview) {
    return 'stale-previous';
  }
  return 'recovered';
}

interface PreviewPanelEntry {
  readonly kind: 'panel' | 'customEditor';
  readonly uriString: string;
  readonly documentUri: vscode.Uri;
  readonly panel: vscode.WebviewPanel;
  readonly disposables: vscode.Disposable[];
  workspaceRoot?: string;
  ready: boolean;
  hasValidPreview: boolean;
  lastSnapshot?: PreviewRenderPayload;
  lastPostedSnapshot?: PreviewRenderPayload;
  activeDoc?: DocumentIdentity;
  projectScriptPath?: string;
  readonly pendingStateRequests: Map<string, PendingStateRequest>;
}

export interface PreviewManagerOptions {
  readonly onLastClosed?: (uri: vscode.Uri) => void;
  readonly extensionPath: string;
  readonly projectManager: Pick<ProjectManagerLike, 'getState'>;
  readonly outputChannel: vscode.OutputChannel;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isCompiledLocalDocument(value: unknown): value is LocalDocument {
  return (
    typeof value === 'object' &&
    value !== null &&
    'syntax' in value &&
    (value as { syntax?: unknown }).syntax === 'local' &&
    'nodes' in value &&
    Array.isArray((value as { nodes?: unknown }).nodes)
  );
}

function normalizePathForCompare(p: string): string {
  const normalized = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(normalized)
    ? `${normalized[0].toLowerCase()}${normalized.slice(1)}`
    : normalized;
}

export function buildPreviewWebviewHtml(params: {
  readonly cspSource: string;
  readonly nonce: string;
  readonly styleUri: string;
  readonly scriptUri: string;
  readonly projectScriptUri?: string;
  readonly title: string;
}): string {
  const csp = buildWebviewCsp({
    cspSource: params.cspSource,
    nonce: params.nonce,
  });
  const projectScriptTag = params.projectScriptUri
    ? `\n  <script nonce="${escapeHtmlAttr(params.nonce)}" src="${escapeHtmlAttr(params.projectScriptUri)}"></script>`
    : '';

  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="UTF-8">',
    `  <meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}">`,
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0">',
    `  <title>${escapeHtmlAttr(params.title)}</title>`,
    `  <link rel="stylesheet" href="${escapeHtmlAttr(params.styleUri)}">`,
    '</head>',
    '<body>',
    '  <div id="root"></div>',
    `  <script nonce="${escapeHtmlAttr(params.nonce)}" src="${escapeHtmlAttr(params.scriptUri)}"></script>${projectScriptTag}`,
    '</body>',
    '</html>',
  ].join('\n');
}

export class PreviewManager implements vscode.Disposable {
  private readonly extensionPath: string;
  private readonly projectManager: Pick<ProjectManagerLike, 'getState'>;
  private readonly outputChannel: vscode.OutputChannel;
  private readonly entriesByUri = new Map<string, Set<PreviewPanelEntry>>();
  private readonly standaloneByUri = new Map<string, PreviewPanelEntry>();
  private stateRequestSeq = 0;
  private readonly onLastClosed?: PreviewManagerOptions['onLastClosed'];

  constructor(options: PreviewManagerOptions) {
    this.extensionPath = options.extensionPath;
    this.onLastClosed = options.onLastClosed;
    this.projectManager = options.projectManager;
    this.outputChannel = options.outputChannel;
  }

  private entriesForKey(key: string): PreviewPanelEntry[] {
    const set = this.entriesByUri.get(key);
    return set ? [...set] : [];
  }

  private allEntries(): PreviewPanelEntry[] {
    const out: PreviewPanelEntry[] = [];
    for (const set of this.entriesByUri.values()) {
      out.push(...set);
    }
    return out;
  }

  private getPreferredEntry(key: string): PreviewPanelEntry | undefined {
    const entries = this.entriesForKey(key);
    return (
      entries.find((e) => e.ready && e.panel.active) ??
      entries.find((e) => e.ready && e.panel.visible) ??
      entries.find((e) => e.ready) ??
      entries[0]
    );
  }

  hasOpenPreview(uri: vscode.Uri | string): boolean {
    const key = typeof uri === 'string' ? uri : uri.toString();
    return (this.entriesByUri.get(key)?.size ?? 0) > 0;
  }

  getActiveDoc(uri: vscode.Uri | string): DocumentIdentity | undefined {
    const key = typeof uri === 'string' ? uri : uri.toString();
    return this.getPreferredEntry(key)?.activeDoc;
  }

  getActivePreviewUri(): string | undefined {
    for (const entry of this.allEntries()) {
      if (entry.panel.active) return entry.uriString;
    }
    return undefined;
  }

  hasValidPreview(uri: vscode.Uri | string): boolean {
    const key = typeof uri === 'string' ? uri : uri.toString();
    return this.entriesForKey(key).some((entry) => entry.hasValidPreview);
  }

  getRenderState(uri: vscode.Uri | string): PreviewRenderState | undefined {
    const key = typeof uri === 'string' ? uri : uri.toString();
    return this.getPreferredEntry(key)?.lastSnapshot?.renderState;
  }

  private applySnapshotToEntry(entry: PreviewPanelEntry, payload: PreviewSnapshotInput): void {
    if (entry.activeDoc && !sameDocumentSession(entry.activeDoc, payload.doc)) {
      entry.hasValidPreview = false;
    }
    const effectiveRenderState: PreviewRenderState =
      payload.renderState ?? (payload.stale ? 'stale-previous' : 'normal');
    entry.lastSnapshot = {
      ...payload,
      renderState: effectiveRenderState,
      stale: effectiveRenderState === 'stale-previous',
    };
    entry.activeDoc = payload.doc;
  }

  private resolveProjectScriptPath(documentUri: vscode.Uri, workspaceRoot?: string): string | undefined {
    const cfg = readRhemletConfig(documentUri);
    if (!cfg.isTrusted || !cfg.projectExtensions.enabled || !workspaceRoot) {
      return undefined;
    }
    const state = this.projectManager.getState(workspaceRoot);
    if (!state || state.status !== 'active' || !state.active?.webviewScriptPath) {
      return undefined;
    }
    return state.active.webviewScriptPath;
  }

  private computeLocalResourceRoots(
    documentUri: vscode.Uri,
    workspaceRoot?: string,
    projectScriptPath?: string,
  ): vscode.Uri[] {
    const roots: vscode.Uri[] = [];
    const seen = new Set<string>();
    const addRoot = (rootUri: vscode.Uri) => {
      const key = rootUri.toString();
      if (seen.has(key)) return;
      seen.add(key);
      roots.push(rootUri);
    };

    addRoot(vscode.Uri.file(path.join(this.extensionPath, 'dist', 'webview')));

    if (documentUri.scheme === 'file') {
      addRoot(vscode.Uri.file(path.dirname(documentUri.fsPath)));
    }
    if (workspaceRoot) {
      addRoot(vscode.Uri.file(workspaceRoot));
    }
    if (projectScriptPath) {
      addRoot(vscode.Uri.file(path.dirname(projectScriptPath)));
    }

    return roots;
  }

  private renderPanelHtml(entry: PreviewPanelEntry): void {
    const projectScriptPath = this.resolveProjectScriptPath(entry.documentUri, entry.workspaceRoot);
    entry.projectScriptPath = projectScriptPath;

    const webview = entry.panel.webview;
    const roots = this.computeLocalResourceRoots(
      entry.documentUri,
      entry.workspaceRoot,
      projectScriptPath,
    );
    webview.options = {
      enableScripts: true,
      localResourceRoots: roots,
    };

    const distWebviewDir = path.join(this.extensionPath, 'dist', 'webview');
    const styleUri = webview.asWebviewUri(vscode.Uri.file(path.join(distWebviewDir, 'preview.css'))).toString();
    const scriptUri = webview.asWebviewUri(vscode.Uri.file(path.join(distWebviewDir, 'preview.js'))).toString();
    const projectScriptUri = projectScriptPath
      ? webview.asWebviewUri(vscode.Uri.file(projectScriptPath)).toString()
      : undefined;

    const nonce = createCspNonce();
    const fileName = entry.documentUri.scheme === 'file'
      ? path.basename(entry.documentUri.fsPath)
      : 'Rhemlet Preview';

    entry.ready = false;
    entry.hasValidPreview = false;
    entry.lastPostedSnapshot = undefined;
    // Note: preview.js MUST load before projectScriptUri so globalThis.__RHM_WEBVIEW_MODULES__
    // is already installed when the project host bundle runs.
    webview.html = buildPreviewWebviewHtml({
      cspSource: webview.cspSource,
      nonce,
      styleUri,
      scriptUri,
      projectScriptUri,
      title: `Preview: ${fileName}`,
    });
  }

  private buildAssetUriMap(
    entry: PreviewPanelEntry,
    compiled: unknown,
  ): Readonly<Record<string, string>> {
    if (!isCompiledLocalDocument(compiled)) return {};
    const baseDir =
      entry.documentUri.scheme === 'file'
        ? path.dirname(entry.documentUri.fsPath)
        : entry.workspaceRoot;
    if (!baseDir) return {};

    const allowedRoots = entry.workspaceRoot
      ? [entry.workspaceRoot, baseDir]
      : [baseDir];
    const resolution = resolveWebviewAssetPaths(compiled, baseDir, allowedRoots);
    const assetUris: Record<string, string> = {};
    for (const [ref, realPath] of Object.entries(resolution.resolved)) {
      assetUris[ref] = entry.panel.webview.asWebviewUri(vscode.Uri.file(realPath)).toString();
    }
    return assetUris;
  }

  private computeMaxParentDepth(entry: PreviewPanelEntry): number {
    if (entry.documentUri.scheme !== 'file' || !entry.workspaceRoot) return 0;
    const baseDir = path.dirname(entry.documentUri.fsPath);
    const rel = path.relative(path.resolve(entry.workspaceRoot), path.resolve(baseDir));
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return 0;
    return rel.split(/[\\/]+/).filter(Boolean).length;
  }

  private postSnapshot(entry: PreviewPanelEntry, payload: PreviewRenderPayload): void {
    const cfg = readRhemletConfig(entry.documentUri);
    const effectiveRenderState: PreviewRenderState = payload.renderState;
    const isStale = effectiveRenderState === 'stale-previous';
    const assetUris = isStale ? {} : this.buildAssetUriMap(entry, payload.compiled);
    const maxParentDepth = this.computeMaxParentDepth(entry);
    const reuseSource = payload.source.length > 100_000 && isCompiledLocalDocument(payload.compiled)
      && payload.compiled.source === payload.source;

    const message: HostToWebviewMessage & { readonly assetUris?: Readonly<Record<string, string>> } = {
      type: 'renderSnapshot',
      doc: payload.doc,
      compiled: reuseSource ? { ...(payload.compiled as LocalDocument), source: '' } : payload.compiled,
      ...(reuseSource ? { compiledSourceOmitted: true } : {}),
      source: payload.source,
      colorScheme: cfg.colorScheme,
      locale: cfg.locale,
      stale: isStale,
      renderState: effectiveRenderState,
      ...(payload.diagnostics ? { diagnostics: payload.diagnostics } : {}),
      ...(payload.backend ? { backend: payload.backend } : {}),
      ...(payload.timingMs === undefined ? {} : { timingMs: payload.timingMs }),
      maxParentDepth,
      assetUris,
    };

    if (effectiveRenderState === 'normal' && isCompiledLocalDocument(payload.compiled)) {
      entry.hasValidPreview = true;
    }

    entry.lastPostedSnapshot = payload;
    void entry.panel.webview.postMessage(message);
  }

  private registerEntry(entry: PreviewPanelEntry, initialSnapshot?: PreviewSnapshotInput): void {
    if (initialSnapshot) {
      this.applySnapshotToEntry(entry, initialSnapshot);
    }

    let set = this.entriesByUri.get(entry.uriString);
    if (!set) {
      set = new Set();
      this.entriesByUri.set(entry.uriString, set);
    }
    set.add(entry);
    if (entry.kind === 'panel') {
      this.standaloneByUri.set(entry.uriString, entry);
    }

    entry.disposables.push(
      entry.panel.webview.onDidReceiveMessage((raw: unknown) => {
        this.handleWebviewMessage(entry, raw);
      }),
      entry.panel.onDidChangeViewState((event) => {
        if (
          event.webviewPanel.visible &&
          entry.ready &&
          entry.lastSnapshot &&
          entry.lastPostedSnapshot !== entry.lastSnapshot
        ) {
          this.postSnapshot(entry, entry.lastSnapshot);
        }
      }),
      entry.panel.onDidDispose(() => {
        this.disposeEntry(entry, false);
      }),
    );

    this.renderPanelHtml(entry);
  }

  openOrReveal(
    document: vscode.TextDocument,
    viewColumn: vscode.ViewColumn,
    initialSnapshot?: PreviewSnapshotInput,
  ): vscode.WebviewPanel {
    const uriString = document.uri.toString();
    const existing = this.standaloneByUri.get(uriString);
    if (existing) {
      if (initialSnapshot) {
        this.applySnapshotToEntry(existing, initialSnapshot);
      }
      existing.panel.reveal(viewColumn, true);
      if (existing.ready && existing.lastSnapshot) {
        this.postSnapshot(existing, existing.lastSnapshot);
      }
      return existing.panel;
    }

    const workspaceRoot = resolveWorkspaceRoot(document.uri);
    const projectScriptPath = this.resolveProjectScriptPath(document.uri, workspaceRoot);
    const fileName = document.uri.scheme === 'file'
      ? path.basename(document.uri.fsPath)
      : 'Untitled Rhemlet';

    const panel = vscode.window.createWebviewPanel(
      'rhemlet.preview',
      `Preview: ${fileName}`,
      { viewColumn, preserveFocus: viewColumn === vscode.ViewColumn.Beside },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: this.computeLocalResourceRoots(
          document.uri,
          workspaceRoot,
          projectScriptPath,
        ),
      },
    );

    const entry: PreviewPanelEntry = {
      kind: 'panel',
      uriString,
      documentUri: document.uri,
      panel,
      disposables: [],
      workspaceRoot,
      ready: false,
      hasValidPreview: false,
      projectScriptPath,
      pendingStateRequests: new Map(),
    };

    this.registerEntry(entry, initialSnapshot);
    return panel;
  }

  attachCustomEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,
    initialSnapshot?: PreviewSnapshotInput,
  ): void {
    const uriString = document.uri.toString();
    const existing = this.entriesForKey(uriString).find((entry) => entry.panel === webviewPanel);
    if (existing) {
      if (initialSnapshot) {
        this.applySnapshotToEntry(existing, initialSnapshot);
      }
      if (existing.ready && existing.lastSnapshot) {
        this.postSnapshot(existing, existing.lastSnapshot);
      }
      return;
    }

    const workspaceRoot = resolveWorkspaceRoot(document.uri);
    const entry: PreviewPanelEntry = {
      kind: 'customEditor',
      uriString,
      documentUri: document.uri,
      panel: webviewPanel,
      disposables: [],
      workspaceRoot,
      ready: false,
      hasValidPreview: false,
      projectScriptPath: this.resolveProjectScriptPath(document.uri, workspaceRoot),
      pendingStateRequests: new Map(),
    };
    this.registerEntry(entry, initialSnapshot);
  }

  private handleWebviewMessage(entry: PreviewPanelEntry, raw: unknown): void {
    if (!entry.activeDoc) {
      // Before any snapshot has been assigned, accept only well-formed `ready`.
      if (isWebviewToHostMessage(raw) && raw.type === 'ready') {
        entry.ready = true;
        if (entry.lastSnapshot) {
          this.postSnapshot(entry, entry.lastSnapshot);
        }
      }
      return;
    }

    const validation = validateWebviewMessageForIdentity(raw, entry.activeDoc);
    if (!validation.ok) {
      return;
    }

    const message = validation.message;
    switch (message.type) {
      case 'ready': {
        entry.ready = true;
        if (entry.lastSnapshot) {
          this.postSnapshot(entry, entry.lastSnapshot);
        }
        break;
      }
      case 'sourceNavigate': {
        void this.revealInEditor(entry, message.range);
        break;
      }
      case 'openRelativeLink': {
        void this.openRelativeLink(entry, message.href);
        break;
      }
      case 'stateSnapshot': {
        const pending = entry.pendingStateRequests.get(message.requestId);
        if (!pending) return;
        if (!isExactRevisionMatch(pending.expectedDoc, message.doc)) {
          return;
        }
        clearTimeout(pending.timer);
        entry.pendingStateRequests.delete(message.requestId);
        pending.resolve(message);
        break;
      }
      case 'error': {
        this.outputChannel.appendLine(
          `[preview error] ${entry.uriString}: [${message.error.code}] ${message.error.message}`,
        );
        break;
      }
    }
  }

  private async openRelativeLink(entry: PreviewPanelEntry, href: string): Promise<void> {
    const baseDir =
      entry.documentUri.scheme === 'file'
        ? path.dirname(entry.documentUri.fsPath)
        : entry.workspaceRoot;
    if (!baseDir) {
      this.outputChannel.appendLine(
        `[open relative link rejected] ${entry.uriString}: no base directory for "${href}".`,
      );
      return;
    }

    const allowedRoots = entry.workspaceRoot ? [entry.workspaceRoot, baseDir] : [baseDir];
    const resolved = resolveSafeLinkTarget(href, { baseDir, allowedRoots });
    if (!resolved.ok) {
      this.outputChannel.appendLine(
        `[open relative link rejected] ${entry.uriString}: (${resolved.reason}) ${resolved.message}`,
      );
      if (resolved.reason === 'not-found') {
        void vscode.window.showWarningMessage(resolved.message);
      }
      return;
    }

    const targetUri = vscode.Uri.file(resolved.realPath);
    const lineMatch = resolved.fragment ? /^L(\d+)(?:-L?(\d+))?$/i.exec(resolved.fragment) : null;
    try {
      if (lineMatch) {
        const startLine = Math.max(0, Number.parseInt(lineMatch[1], 10) - 1);
        const endLine = lineMatch[2]
          ? Math.max(startLine, Number.parseInt(lineMatch[2], 10) - 1)
          : startLine;
        const selection = new vscode.Range(
          new vscode.Position(startLine, 0),
          new vscode.Position(endLine, 0),
        );
        await vscode.commands.executeCommand('vscode.open', targetUri, { selection });
      } else {
        await vscode.commands.executeCommand('vscode.open', targetUri);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.outputChannel.appendLine(
        `[open relative link error] ${entry.uriString} -> ${resolved.realPath}: ${message}`,
      );
    }
  }

  private async revealInEditor(entry: PreviewPanelEntry, range: SourceRange): Promise<void> {
    let editor = vscode.window.visibleTextEditors.find(
      (ed) => ed.document.uri.toString() === entry.uriString,
    );
    if (!editor && entry.kind === 'customEditor') {
      try {
        const doc =
          vscode.workspace.textDocuments.find(
            (candidate) => candidate.uri.toString() === entry.uriString,
          ) ?? (await vscode.workspace.openTextDocument(entry.documentUri));
        editor = await vscode.window.showTextDocument(doc, {
          viewColumn: vscode.ViewColumn.Beside,
          preserveFocus: false,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.outputChannel.appendLine(
          `[source navigate error] ${entry.uriString}: ${message}`,
        );
        return;
      }
    }
    if (!editor) return;

    const textLen = editor.document.getText().length;
    const startOffset = Math.max(0, Math.min(Math.trunc(range.start), textLen));
    const endOffset = Math.max(startOffset, Math.min(Math.trunc(range.end), textLen));
    const startPos = editor.document.positionAt(startOffset);
    const endPos = editor.document.positionAt(endOffset);
    const selection = new vscode.Selection(startPos, endPos);
    editor.selection = selection;
    editor.revealRange(new vscode.Range(startPos, endPos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  updateSnapshot(uri: vscode.Uri | string, payload: PreviewSnapshotInput): void {
    const key = typeof uri === 'string' ? uri : uri.toString();
    for (const entry of this.entriesForKey(key)) {
      this.applySnapshotToEntry(entry, payload);
      if (entry.ready && entry.lastSnapshot) {
        this.postSnapshot(entry, entry.lastSnapshot);
      }
    }
  }

  revealSourceRange(uri: vscode.Uri | string, range: SourceRange): void {
    const key = typeof uri === 'string' ? uri : uri.toString();
    for (const entry of this.entriesForKey(key)) {
      if (!entry.ready || !entry.activeDoc) continue;
      const message: HostToWebviewMessage = {
        type: 'revealSourceRange',
        doc: entry.activeDoc,
        range,
      };
      void entry.panel.webview.postMessage(message);
    }
  }

  requestStateSnapshot(
    uri: vscode.Uri | string,
    expectedDoc: DocumentIdentity,
    timeoutMs = 3000,
  ): Promise<StateSnapshotMessage | undefined> {
    const key = typeof uri === 'string' ? uri : uri.toString();
    const entry = this.getPreferredEntry(key);
    if (!entry || !entry.ready) {
      return Promise.resolve(undefined);
    }

    this.stateRequestSeq += 1;
    const requestId = `rhm-state-${this.stateRequestSeq}`;

    return new Promise<StateSnapshotMessage | undefined>((resolve) => {
      const timer = setTimeout(() => {
        if (entry.pendingStateRequests.delete(requestId)) {
          resolve(undefined);
        }
      }, timeoutMs);

      entry.pendingStateRequests.set(requestId, {
        requestId,
        expectedDoc,
        resolve,
        timer,
      });

      const message: HostToWebviewMessage = {
        type: 'requestStateSnapshot',
        requestId,
        doc: expectedDoc,
      };
      void entry.panel.webview.postMessage(message);
    });
  }

  updateTheme(): void {
    for (const entry of this.allEntries()) {
      const cfg = readRhemletConfig(entry.documentUri);
      const message: HostToWebviewMessage = {
        type: 'themeChanged',
        colorScheme: cfg.colorScheme,
      };
      void entry.panel.webview.postMessage(message);
    }
  }

  refreshAll(): void {
    for (const entry of this.allEntries()) {
      this.renderPanelHtml(entry);
    }
  }

  refreshProjectRoot(root: string): void {
    const targetNorm = normalizePathForCompare(root);
    for (const entry of this.allEntries()) {
      if (!entry.workspaceRoot) continue;
      if (normalizePathForCompare(entry.workspaceRoot) !== targetNorm) continue;
      // A new config is delivered by renderSnapshot. Only a different script needs a new page.
      if (entry.projectScriptPath !== this.resolveProjectScriptPath(entry.documentUri, entry.workspaceRoot)) {
        this.renderPanelHtml(entry);
      }
    }
  }

  closePreview(uri: vscode.Uri | string): void {
    const key = typeof uri === 'string' ? uri : uri.toString();
    for (const entry of this.entriesForKey(key)) {
      this.disposeEntry(entry, true);
    }
  }

  private disposeEntry(entry: PreviewPanelEntry, disposePanel: boolean): void {
    const set = this.entriesByUri.get(entry.uriString);
    if (set) {
      set.delete(entry);
      if (set.size === 0) {
        this.entriesByUri.delete(entry.uriString);
        this.onLastClosed?.(entry.documentUri);
      }
    }
    if (this.standaloneByUri.get(entry.uriString) === entry) {
      this.standaloneByUri.delete(entry.uriString);
    }
    for (const pending of entry.pendingStateRequests.values()) {
      clearTimeout(pending.timer);
      pending.resolve(undefined);
    }
    entry.pendingStateRequests.clear();

    for (const disposable of entry.disposables) {
      disposable.dispose();
    }
    entry.disposables.length = 0;

    if (disposePanel) {
      entry.panel.dispose();
    }
  }

  dispose(): void {
    for (const entry of this.allEntries()) {
      this.disposeEntry(entry, true);
    }
  }
}
