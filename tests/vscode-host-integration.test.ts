import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildLineIndex, offsetAt, positionAt } from '../src/core/position';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..');

/* ------------------------------------------------------------------ */
/* Hoisted minimal in-memory `vscode` mock                             */
/* ------------------------------------------------------------------ */

const mock = vi.hoisted(() => {
  type Listener<T> = (e: T) => unknown;

  class MockEventEmitter<T> {
    private readonly listeners = new Set<Listener<T>>();
    readonly event = (listener: Listener<T>) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
    fire(data: T): void {
      for (const listener of [...this.listeners]) {
        listener(data);
      }
    }
    dispose(): void {
      this.listeners.clear();
    }
  }

  class MockUri {
    readonly scheme: string;
    readonly fsPath: string;
    private readonly serialized: string;

    constructor(scheme: string, fsPath: string, serialized: string) {
      this.scheme = scheme;
      this.fsPath = fsPath;
      this.serialized = serialized;
    }

    toString(): string {
      return this.serialized;
    }

    static file(fsPath: string): MockUri {
      const normalized = fsPath.replace(/\\/g, '/');
      const url = normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
      return new MockUri('file', fsPath, url);
    }

    static parse(value: string): MockUri {
      const idx = value.indexOf(':');
      const scheme = idx >= 0 ? value.slice(0, idx) : 'untitled';
      return new MockUri(scheme, value, value);
    }
  }

  class MockPosition {
    constructor(readonly line: number, readonly character: number) {}
    isEqual(other: MockPosition): boolean {
      return this.line === other.line && this.character === other.character;
    }
    isBeforeOrEqual(other: MockPosition): boolean {
      return this.line < other.line || (this.line === other.line && this.character <= other.character);
    }
    isAfterOrEqual(other: MockPosition): boolean {
      return this.line > other.line || (this.line === other.line && this.character >= other.character);
    }
  }

  class MockRange {
    readonly start: MockPosition;
    readonly end: MockPosition;
    constructor(start: MockPosition, end: MockPosition) {
      this.start = start;
      this.end = end;
    }
    isEqual(other: MockRange): boolean {
      return this.start.isEqual(other.start) && this.end.isEqual(other.end);
    }
    contains(other: MockRange | MockPosition): boolean {
      if (other instanceof MockPosition) {
        return this.start.isBeforeOrEqual(other) && other.isBeforeOrEqual(this.end);
      }
      return this.start.isBeforeOrEqual(other.start) && other.end.isBeforeOrEqual(this.end);
    }
    intersection(other: MockRange): MockRange | undefined {
      const start = this.start.isAfterOrEqual(other.start) ? this.start : other.start;
      const end = this.end.isBeforeOrEqual(other.end) ? this.end : other.end;
      if (!start.isBeforeOrEqual(end)) return undefined;
      return new MockRange(start, end);
    }
  }

  class MockSelection extends MockRange {
    readonly anchor: MockPosition;
    readonly active: MockPosition;
    constructor(anchor: MockPosition, active: MockPosition) {
      super(
        anchor.isBeforeOrEqual(active) ? anchor : active,
        anchor.isBeforeOrEqual(active) ? active : anchor,
      );
      this.anchor = anchor;
      this.active = active;
    }
  }

  class MockLocation {
    constructor(readonly uri: MockUri, readonly range: MockRange) {}
  }

  class MockDiagnosticRelatedInformation {
    constructor(readonly location: MockLocation, readonly message: string) {}
  }

  class MockDiagnostic {
    source?: string;
    code?: string | number | { value: string | number; target: MockUri };
    relatedInformation?: MockDiagnosticRelatedInformation[];
    constructor(
      readonly range: MockRange,
      readonly message: string,
      readonly severity: number = 0,
    ) {}
  }

  class MockCompletionItem {
    range?: MockRange;
    detail?: string;
    insertText?: string | MockSnippetString;
    constructor(readonly label: string, readonly kind?: number) {}
  }

  class MockSnippetString {
    constructor(public value: string) {}
  }

  class MockMarkdownString {
    value = '';
    appendMarkdown(text: string): this {
      this.value += text;
      return this;
    }
    appendCodeblock(code: string, language?: string): this {
      this.value += `\n\`\`\`${language ?? ''}\n${code}\n\`\`\`\n`;
      return this;
    }
  }

  class MockHover {
    constructor(readonly contents: MockMarkdownString, readonly range?: MockRange) {}
  }

  class MockParameterInformation {
    constructor(readonly label: string) {}
  }

  class MockSignatureInformation {
    parameters: MockParameterInformation[] = [];
    constructor(readonly label: string, readonly documentation?: MockMarkdownString) {}
  }

  class MockSignatureHelp {
    signatures: MockSignatureInformation[] = [];
    activeSignature = 0;
    activeParameter = 0;
  }

  class MockWorkspaceEdit {
    readonly edits: Array<{ uri: MockUri; range: MockRange; newText: string }> = [];
    replace(uri: MockUri, range: MockRange, newText: string): void {
      this.edits.push({ uri, range, newText });
    }
  }

  class MockTextEdit {
    constructor(readonly range: MockRange, readonly newText: string) {}
    static replace(range: MockRange, newText: string): MockTextEdit {
      return new MockTextEdit(range, newText);
    }
  }

  class MockCodeAction {
    edit?: MockWorkspaceEdit;
    diagnostics?: MockDiagnostic[];
    isPreferred?: boolean;
    constructor(readonly title: string, readonly kind?: string) {}
  }

  class MockDocumentSymbol {
    constructor(
      readonly name: string,
      readonly detail: string,
      readonly kind: number,
      readonly range: MockRange,
      readonly selectionRange: MockRange,
    ) {}
  }

  class MockRelativePattern {
    constructor(readonly base: { uri: MockUri }, readonly pattern: string) {}
  }

  const events = {
    onDidOpen: new MockEventEmitter<unknown>(),
    onDidChange: new MockEventEmitter<{ document: unknown }>(),
    onDidClose: new MockEventEmitter<unknown>(),
    onDidSave: new MockEventEmitter<unknown>(),
    onDidSelection: new MockEventEmitter<{ textEditor: unknown; selections: MockSelection[] }>(),
    onDidTheme: new MockEventEmitter<{ kind: number }>(),
    onDidConfig: new MockEventEmitter<{ affectsConfiguration(section: string, scope?: MockUri): boolean }>(),
    onDidTrust: new MockEventEmitter<void>(),
    onDidFolders: new MockEventEmitter<{ added: unknown[]; removed: unknown[] }>(),
    onDidChangeTabs: new MockEventEmitter<unknown>(),
    onDidChangeTabGroups: new MockEventEmitter<unknown>(),
  };

  return {
    MockEventEmitter,
    MockUri,
    MockPosition,
    MockRange,
    MockSelection,
    MockLocation,
    MockDiagnosticRelatedInformation,
    MockDiagnostic,
    MockCompletionItem,
    MockSnippetString,
    MockMarkdownString,
    MockHover,
    MockParameterInformation,
    MockSignatureInformation,
    MockSignatureHelp,
    MockWorkspaceEdit,
    MockTextEdit,
    MockCodeAction,
    MockDocumentSymbol,
    MockRelativePattern,
    state: {
      legacyExtensionEnabled: false,
      isTrusted: true,
      activeThemeKind: 1,
      envLanguage: 'en',
      config: new Map<string, unknown>(),
      workspaceFolders: [] as Array<{ name: string; uri: MockUri; index: number }>,
      textDocuments: [] as MockTextDocument[],
      visibleTextEditors: [] as MockTextEditor[],
      activeTextEditor: undefined as MockTextEditor | undefined,
      commands: new Map<string, (...args: unknown[]) => unknown>(),
      providers: {
        completion: [] as Array<{ provideCompletionItems: (...args: unknown[]) => Promise<unknown> }>,
        hover: [] as Array<{ provideHover: (...args: unknown[]) => unknown }>,
        signature: [] as Array<{ provideSignatureHelp: (...args: unknown[]) => unknown }>,
        definition: [] as Array<{ provideDefinition: (...args: unknown[]) => unknown }>,
        reference: [] as Array<{ provideReferences: (...args: unknown[]) => unknown }>,
        rename: [] as Array<{
          prepareRename: (...args: unknown[]) => unknown;
          provideRenameEdits: (...args: unknown[]) => Promise<unknown>;
        }>,
        codeAction: [] as Array<{ provideCodeActions: (...args: unknown[]) => unknown }>,
        formatting: [] as Array<{ provideDocumentFormattingEdits: (...args: unknown[]) => Promise<unknown> }>,
        symbol: [] as Array<{ provideDocumentSymbols: (...args: unknown[]) => unknown }>,
      },
      diagnosticsMap: new Map<string, MockDiagnostic[]>(),
      outputLines: [] as string[],
      infoMessages: [] as string[],
      warningMessages: [] as string[],
      errorMessages: [] as string[],
      openDialogResult: undefined as MockUri[] | undefined,
      saveDialogResult: undefined as MockUri | undefined,
      onShowSaveDialog: undefined as (() => void | Promise<void>) | undefined,
      quickPickResult: undefined as unknown,
      onPostMessage: undefined as
        | ((msg: unknown, webview: { receiveMessage(raw: unknown): void }) => void)
        | undefined,
      createdPanels: [] as Array<{
        viewType: string;
        title: string;
        webview: {
          cspSource: string;
          html: string;
          options: Record<string, unknown>;
          postedMessages: unknown[];
          receiveMessage(raw: unknown): void;
          asWebviewUri(uri: MockUri): MockUri;
          postMessage(msg: unknown): Promise<boolean>;
          onDidReceiveMessage(cb: Listener<unknown>): { dispose(): void };
        };
        visible: boolean;
        disposed: boolean;
        fireViewState(visible: boolean): void;
        reveal(): void;
        dispose(): void;
      }>,
      activeTabInput: undefined as { viewType?: string; uri?: MockUri } | undefined,
      customEditorProviders: new Map<
        string,
        {
          provider: {
            resolveCustomTextEditor(doc: unknown, panel: unknown, token: unknown): unknown;
          };
          options?: unknown;
        }
      >(),
      contextValues: new Map<string, unknown>(),
      untitledSeq: 0,
      events,
    },
  };
});

const {
  MockUri,
  MockPosition,
  MockRange,
  MockSelection,
  MockSnippetString,
  state: mockState,
} = mock;

type MockUri = InstanceType<typeof mock.MockUri>;
type MockPosition = InstanceType<typeof mock.MockPosition>;
type MockRange = InstanceType<typeof mock.MockRange>;
type MockSelection = InstanceType<typeof mock.MockSelection>;
type MockLocation = InstanceType<typeof mock.MockLocation>;
type MockDiagnostic = InstanceType<typeof mock.MockDiagnostic>;
type MockCompletionItem = InstanceType<typeof mock.MockCompletionItem>;
type MockHover = InstanceType<typeof mock.MockHover>;
type MockWorkspaceEdit = InstanceType<typeof mock.MockWorkspaceEdit>;
type MockTextEdit = InstanceType<typeof mock.MockTextEdit>;
type MockCodeAction = InstanceType<typeof mock.MockCodeAction>;
type MockDocumentSymbol = InstanceType<typeof mock.MockDocumentSymbol>;

interface MockTextDocument {
  readonly uri: MockUri;
  readonly languageId: string;
  version: number;
  getText(): string;
  setText(next: string, nextVersion?: number): void;
  positionAt(offset: number): MockPosition;
  offsetAt(position: MockPosition): number;
}

function createMockDocument(uri: MockUri, text: string, languageId = 'rhemlet', version = 1): MockTextDocument {
  let content = text;
  let lineIndex = buildLineIndex(content);
  const doc: MockTextDocument = {
    uri,
    languageId,
    version,
    getText: () => content,
    setText(next: string, nextVersion?: number) {
      content = next;
      lineIndex = buildLineIndex(content);
      doc.version = nextVersion ?? doc.version + 1;
    },
    positionAt(offset: number) {
      const p = positionAt(lineIndex, offset);
      return new MockPosition(p.line, p.character);
    },
    offsetAt(position: MockPosition) {
      return offsetAt(lineIndex, { line: position.line, character: position.character });
    },
  };
  return doc;
}

interface MockTextEditor {
  readonly document: MockTextDocument;
  selection: MockSelection;
  revealedRanges: MockRange[];
  revealRange(range: MockRange, _revealType?: number): void;
}

function createMockEditor(doc: MockTextDocument): MockTextEditor {
  return {
    document: doc,
    selection: new MockSelection(new MockPosition(0, 0), new MockPosition(0, 0)),
    revealedRanges: [],
    revealRange(range: MockRange) {
      this.revealedRanges.push(range);
    },
  };
}

vi.mock('vscode', () => ({
  Uri: mock.MockUri,
  Position: mock.MockPosition,
  Range: mock.MockRange,
  Selection: mock.MockSelection,
  Location: mock.MockLocation,
  Diagnostic: mock.MockDiagnostic,
  DiagnosticRelatedInformation: mock.MockDiagnosticRelatedInformation,
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  CompletionItem: mock.MockCompletionItem,
  CompletionItemKind: {
    Keyword: 13,
    Property: 9,
    Variable: 5,
    Value: 11,
    Function: 2,
  },
  SnippetString: mock.MockSnippetString,
  MarkdownString: mock.MockMarkdownString,
  Hover: mock.MockHover,
  ParameterInformation: mock.MockParameterInformation,
  SignatureInformation: mock.MockSignatureInformation,
  SignatureHelp: mock.MockSignatureHelp,
  WorkspaceEdit: mock.MockWorkspaceEdit,
  TextEdit: mock.MockTextEdit,
  CodeAction: mock.MockCodeAction,
  CodeActionKind: { QuickFix: 'quickfix' },
  DocumentSymbol: mock.MockDocumentSymbol,
  SymbolKind: {
    String: 14,
    Struct: 22,
    Function: 11,
    Variable: 12,
  },
  ViewColumn: { Active: -1, Beside: -2, One: 1 },
  TextEditorRevealType: { InCenterIfOutsideViewport: 2 },
  ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  RelativePattern: mock.MockRelativePattern,
  env: {
    get language() {
      return mock.state.envLanguage;
    },
  },
  workspace: {
    get isTrusted() {
      return mock.state.isTrusted;
    },
    get workspaceFolders() {
      return mock.state.workspaceFolders;
    },
    get textDocuments() {
      return mock.state.textDocuments;
    },
    fs: {
      async readFile(uri: MockUri) {
        return readFileSync(uri.fsPath);
      },
    },
    getWorkspaceFolder(uri: MockUri) {
      if (uri.scheme !== 'file') return undefined;
      const norm = uri.fsPath.toLowerCase();
      return mock.state.workspaceFolders.find((f) =>
        norm.startsWith(f.uri.fsPath.toLowerCase()),
      );
    },
    getConfiguration(section?: string) {
      const prefix = section ? `${section}.` : '';
      return {
        inspect(key: string) {
          return { globalValue: mock.state.config.get(`${prefix}${key}`) };
        },
        get<T>(key: string, defaultValue?: T): T {
          const fullKey = `${prefix}${key}`;
          return (mock.state.config.has(fullKey) ? mock.state.config.get(fullKey) : defaultValue) as T;
        },
        async update(key: string, value: unknown) {
          mock.state.config.set(`${prefix}${key}`, value);
        },
      };
    },
    createFileSystemWatcher() {
      const createE = new mock.MockEventEmitter<MockUri>();
      const changeE = new mock.MockEventEmitter<MockUri>();
      const deleteE = new mock.MockEventEmitter<MockUri>();
      return {
        onDidCreate: createE.event,
        onDidChange: changeE.event,
        onDidDelete: deleteE.event,
        dispose() {
          createE.dispose();
          changeE.dispose();
          deleteE.dispose();
        },
      };
    },
    async openTextDocument(arg: { language?: string; content?: string } | MockUri) {
      if (arg instanceof mock.MockUri) {
        return createMockDocument(arg, readFileSync(arg.fsPath, 'utf8'));
      }
      mock.state.untitledSeq += 1;
      const uri = mock.MockUri.parse(`untitled:Untitled-${mock.state.untitledSeq}.rmd`);
      const doc = createMockDocument(uri, arg.content ?? '', arg.language ?? 'rhemlet', 1);
      mock.state.textDocuments.push(doc);
      return doc;
    },
    onDidOpenTextDocument: mock.state.events.onDidOpen.event,
    onDidChangeTextDocument: mock.state.events.onDidChange.event,
    onDidCloseTextDocument: mock.state.events.onDidClose.event,
    onDidSaveTextDocument: mock.state.events.onDidSave.event,
    onDidChangeConfiguration: mock.state.events.onDidConfig.event,
    onDidGrantWorkspaceTrust: mock.state.events.onDidTrust.event,
    onDidChangeWorkspaceFolders: mock.state.events.onDidFolders.event,
  },
  window: {
    get activeColorTheme() {
      return { kind: mock.state.activeThemeKind };
    },
    get activeTextEditor() {
      return mock.state.activeTextEditor;
    },
    get visibleTextEditors() {
      return mock.state.visibleTextEditors;
    },
    get tabGroups() {
      return {
        get activeTabGroup() {
          return mock.state.activeTabInput
            ? { activeTab: { input: mock.state.activeTabInput, isActive: true } }
            : undefined;
        },
        onDidChangeTabs: mock.state.events.onDidChangeTabs.event,
        onDidChangeTabGroups: mock.state.events.onDidChangeTabGroups.event,
      };
    },
    registerCustomEditorProvider(
      viewType: string,
      provider: {
        resolveCustomTextEditor(doc: unknown, panel: unknown, token: unknown): unknown;
      },
      options?: unknown,
    ) {
      mock.state.customEditorProviders.set(viewType, { provider, options });
      return {
        dispose() {
          mock.state.customEditorProviders.delete(viewType);
        },
      };
    },
    createOutputChannel(_name: string) {
      return {
        appendLine(line: string) {
          mock.state.outputLines.push(line);
        },
        clear() {
          mock.state.outputLines.length = 0;
        },
        show() {},
        dispose() {},
      };
    },
    showInformationMessage(msg: string) {
      mock.state.infoMessages.push(msg);
      return Promise.resolve(undefined);
    },
    showWarningMessage(msg: string) {
      mock.state.warningMessages.push(msg);
      return Promise.resolve(undefined);
    },
    showErrorMessage(msg: string) {
      mock.state.errorMessages.push(msg);
      return Promise.resolve(undefined);
    },
    showOpenDialog() {
      return Promise.resolve(mock.state.openDialogResult);
    },
    async showSaveDialog() {
      if (mock.state.onShowSaveDialog) {
        await mock.state.onShowSaveDialog();
      }
      return mock.state.saveDialogResult;
    },
    showQuickPick(items?: unknown) {
      const value = mock.state.quickPickResult;
      return Promise.resolve(typeof value === 'function' ? value(items) : value);
    },
    async showTextDocument(doc: MockTextDocument) {
      const editor = createMockEditor(doc);
      mock.state.activeTextEditor = editor;
      mock.state.visibleTextEditors = [editor];
      return editor;
    },
    createWebviewPanel(
      viewType: string,
      title: string,
      _showOptions: unknown,
      options: Record<string, unknown>,
    ) {
      const recvEmitter = new mock.MockEventEmitter<unknown>();
      const viewEmitter = new mock.MockEventEmitter<{ webviewPanel: unknown }>();
      const disposeEmitter = new mock.MockEventEmitter<void>();
      const webview = {
        cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
        html: '',
        options,
        postedMessages: [] as unknown[],
        receiveMessage(raw: unknown) {
          recvEmitter.fire(raw);
        },
        asWebviewUri(uri: MockUri) {
          const encoded = encodeURIComponent(uri.fsPath.replace(/\\/g, '/'));
          return new mock.MockUri('https', uri.fsPath, `https://file+.vscode-resource.vscode-cdn.net/${encoded}`);
        },
        postMessage(msg: unknown) {
          webview.postedMessages.push(msg);
          mock.state.onPostMessage?.(msg, webview);
          return Promise.resolve(true);
        },
        onDidReceiveMessage: recvEmitter.event,
      };
      const panel = {
        viewType,
        title,
        webview,
        visible: true,
        active: true,
        disposed: false,
        onDidChangeViewState: viewEmitter.event,
        onDidDispose: disposeEmitter.event,
        fireViewState(visible: boolean) {
          panel.visible = visible;
          viewEmitter.fire({ webviewPanel: panel });
        },
        reveal() {
          panel.visible = true;
        },
        dispose() {
          if (panel.disposed) return;
          panel.disposed = true;
          disposeEmitter.fire();
          recvEmitter.dispose();
          viewEmitter.dispose();
          disposeEmitter.dispose();
        },
      };
      mock.state.createdPanels.push(panel);
      return panel;
    },
    onDidChangeTextEditorSelection: mock.state.events.onDidSelection.event,
    onDidChangeActiveColorTheme: mock.state.events.onDidTheme.event,
  },
  languages: {
    createDiagnosticCollection(_name: string) {
      return {
        set(uri: MockUri, items: MockDiagnostic[]) {
          mock.state.diagnosticsMap.set(uri.toString(), items);
        },
        delete(uri: MockUri) {
          mock.state.diagnosticsMap.delete(uri.toString());
        },
        dispose() {
          mock.state.diagnosticsMap.clear();
        },
      };
    },
    registerCompletionItemProvider(_sel: unknown, provider: { provideCompletionItems: (...args: unknown[]) => Promise<unknown> }) {
      mock.state.providers.completion.push(provider);
      return { dispose() {} };
    },
    registerHoverProvider(_sel: unknown, provider: { provideHover: (...args: unknown[]) => unknown }) {
      mock.state.providers.hover.push(provider);
      return { dispose() {} };
    },
    registerSignatureHelpProvider(_sel: unknown, provider: { provideSignatureHelp: (...args: unknown[]) => unknown }) {
      mock.state.providers.signature.push(provider);
      return { dispose() {} };
    },
    registerDefinitionProvider(_sel: unknown, provider: { provideDefinition: (...args: unknown[]) => unknown }) {
      mock.state.providers.definition.push(provider);
      return { dispose() {} };
    },
    registerReferenceProvider(_sel: unknown, provider: { provideReferences: (...args: unknown[]) => unknown }) {
      mock.state.providers.reference.push(provider);
      return { dispose() {} };
    },
    registerRenameProvider(
      _sel: unknown,
      provider: {
        prepareRename: (...args: unknown[]) => unknown;
        provideRenameEdits: (...args: unknown[]) => Promise<unknown>;
      },
    ) {
      mock.state.providers.rename.push(provider);
      return { dispose() {} };
    },
    registerCodeActionsProvider(_sel: unknown, provider: { provideCodeActions: (...args: unknown[]) => unknown }) {
      mock.state.providers.codeAction.push(provider);
      return { dispose() {} };
    },
    registerDocumentFormattingEditProvider(_sel: unknown, provider: { provideDocumentFormattingEdits: (...args: unknown[]) => Promise<unknown> }) {
      mock.state.providers.formatting.push(provider);
      return { dispose() {} };
    },
    registerDocumentSymbolProvider(_sel: unknown, provider: { provideDocumentSymbols: (...args: unknown[]) => unknown }) {
      mock.state.providers.symbol.push(provider);
      return { dispose() {} };
    },
  },
  extensions: {
    getExtension(id: string) {
      return id === 'reactivemd.reactive-md-vscode' && mock.state.legacyExtensionEnabled ? {} : undefined;
    },
  },
  commands: {
    async getCommands() { return [...mock.state.commands.keys()]; },
    registerCommand(id: string, handler: (...args: unknown[]) => unknown) {
      mock.state.commands.set(id, handler);
      return { dispose() {} };
    },
    async executeCommand(id: string, ...args: unknown[]) {
      if (id === 'setContext') {
        mock.state.contextValues.set(String(args[0]), args[1]);
        return undefined;
      }
      const handler = mock.state.commands.get(id);
      return handler ? handler(...args) : undefined;
    },
  },
}));

import type { RenderSnapshotMessage, RequestStateSnapshotMessage } from '../src/core/protocol';
import { activate, deactivate } from '../src/extension';
import { linkProjectPackages, resolveEngineExamplePath } from './project-fixture';
import { ProjectManager } from '../src/project/project-manager';
import { readRhemletConfig } from '../src/vscode/config';
import { PreviewManager } from '../src/vscode/preview-manager';
import { PreviewController } from '../src/webview/preview-controller';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const CANCEL_TOKEN = { isCancellationRequested: false };

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for condition.');
}

function makeExtensionContext(globalStoragePath: string) {
  return {
    extensionPath: repoRoot,
    globalStorageUri: MockUri.file(globalStoragePath),
    subscriptions: [] as Array<{ dispose(): void }>,
  };
}

describe('VS Code extension host integration', () => {
  let tmpDir: string;
  let storageDir: string;

  beforeEach(() => {
    tmpDir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'rhm-vscode-host-')));
    storageDir = path.join(tmpDir, 'storage');

    mockState.legacyExtensionEnabled = false;
    mockState.isTrusted = true;
    mockState.activeThemeKind = 1;
    mockState.envLanguage = 'en';
    mockState.config.clear();
    mockState.workspaceFolders = [{ name: 'ws', uri: MockUri.file(tmpDir), index: 0 }];
    mockState.textDocuments = [];
    mockState.visibleTextEditors = [];
    mockState.activeTextEditor = undefined;
    mockState.commands.clear();
    mockState.providers.completion = [];
    mockState.providers.hover = [];
    mockState.providers.signature = [];
    mockState.providers.definition = [];
    mockState.providers.reference = [];
    mockState.providers.rename = [];
    mockState.providers.codeAction = [];
    mockState.providers.formatting = [];
    mockState.providers.symbol = [];
    mockState.diagnosticsMap.clear();
    mockState.outputLines = [];
    mockState.infoMessages = [];
    mockState.warningMessages = [];
    mockState.errorMessages = [];
    mockState.openDialogResult = undefined;
    mockState.saveDialogResult = undefined;
    mockState.onShowSaveDialog = undefined;
    mockState.quickPickResult = undefined;
    mockState.onPostMessage = undefined;
    mockState.createdPanels = [];
    mockState.activeTabInput = undefined;
    mockState.customEditorProviders.clear();
    mockState.contextValues.clear();
    mockState.untitledSeq = 0;
  });

  afterEach(async () => {
    await deactivate();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('syncs diagnostics with UTF-16 & macro relatedInformation, clears on fix, and reclaims session on close', async () => {
    const docPath = path.join(tmpDir, 'macro-test.rmd');
    const broken = [
      '<!-- rhemlet: v1 + macros -->',
      '# 标题 😀',
      '',
      '<macro name="alpha" params="amount">',
      'Value: {{ amount + unknownVar }}',
      '</macro>',
      '<use macro="alpha" amount="1">',
    ].join('\r\n');
    const doc = createMockDocument(MockUri.file(docPath), broken, 'rhemlet', 1);
    mockState.textDocuments = [doc];
    const editor = createMockEditor(doc);
    mockState.activeTextEditor = editor;
    mockState.visibleTextEditors = [editor];

    await activate(makeExtensionContext(storageDir) as never);

    await waitFor(() => (mockState.diagnosticsMap.get(doc.uri.toString())?.length ?? 0) > 0);
    const diags = mockState.diagnosticsMap.get(doc.uri.toString()) ?? [];
    expect(diags.length).toBeGreaterThan(0);
    const scopeDiag = diags.find((d) => d.code === 'local.macro.scope');
    expect(scopeDiag).toBeDefined();
    expect(scopeDiag!.source).toBe('Rhemlet');
    // Verify exact UTF-16 line & column mapping across CRLF + CJK + emoji.
    const unknownOffset = broken.indexOf('unknownVar');
    const expectedPos = positionAt(buildLineIndex(broken), unknownOffset);
    expect(scopeDiag!.range.start.line).toBe(expectedPos.line);
    expect(scopeDiag!.range.start.character).toBe(expectedPos.character);
    // Verify macro definition & call-site relatedInformation chain.
    expect(scopeDiag!.relatedInformation).toBeDefined();
    expect(scopeDiag!.relatedInformation!.length).toBe(2);
    expect(scopeDiag!.relatedInformation!.some((r) => /definition/i.test(r.message))).toBe(true);
    expect(scopeDiag!.relatedInformation!.some((r) => /call site|<use>/i.test(r.message))).toBe(true);

    // Fix the document -> diagnostics clear.
    const fixed = [
      '# 标题 😀',
      '',
      '<slider bind="rate" label="Rate" min="0" max="100" step="1" initial="25">',
      '',
      'Rate: {{ rate }}',
    ].join('\r\n');
    doc.setText(fixed, 2);
    mockState.events.onDidChange.fire({ document: doc });

    await waitFor(() => (mockState.diagnosticsMap.get(doc.uri.toString())?.length ?? 0) === 0);
    expect(mockState.diagnosticsMap.get(doc.uri.toString())).toEqual([]);

    // Close the document -> diagnostics deleted & worker session reclaimed.
    mockState.events.onDidClose.fire(doc);
    await waitFor(() => !mockState.diagnosticsMap.has(doc.uri.toString()));
    await new Promise((r) => setTimeout(r, 80));

    await mockState.commands.get('rhemlet.showRuntimeInfo')?.();
    expect(mockState.outputLines.some((l) => l.includes('Active Worker Sessions: 0'))).toBe(true);
  });

  it('wires Completion (with snippet $0), Hover, Definition, References, Rename, QuickFix, Format, and Symbols', async () => {
    const docPath = path.join(tmpDir, 'providers.rmd');
    const source = [
      '# Report',
      '',
      '<slider   bind="rate" label="Rate" min="0" max="100" step="1" initial="10" >',
      '',
      'Doubled: {{ rate * 2 }}',
      '',
      '<sli',
    ].join('\n');
    const doc = createMockDocument(MockUri.file(docPath), source, 'rhemlet', 1);
    mockState.textDocuments = [doc];
    const editor = createMockEditor(doc);
    mockState.activeTextEditor = editor;
    mockState.visibleTextEditors = [editor];

    await activate(makeExtensionContext(storageDir) as never);
    await waitFor(() => {
      const syms = mockState.providers.symbol[0]?.provideDocumentSymbols(doc) as unknown[] | undefined;
      return Array.isArray(syms) && syms.length > 0;
    });

    // Symbols: heading + binding.
    const symbols = mockState.providers.symbol[0].provideDocumentSymbols(doc) as MockDocumentSymbol[];
    expect(symbols.some((s) => s.name === 'Report')).toBe(true);
    expect(symbols.some((s) => s.name === 'rate')).toBe(true);

    // Hover on `slider` tag.
    const sliderPos = doc.positionAt(source.indexOf('slider') + 2);
    const hover = mockState.providers.hover[0].provideHover(doc, sliderPos, CANCEL_TOKEN) as MockHover | undefined;
    expect(hover).toBeDefined();
    expect(hover?.contents.value.toLowerCase()).toContain('slider');

    // Definition & References on `rate` reference inside `{{ rate * 2 }}`.
    const refOffset = source.indexOf('{{ rate') + 4;
    const refPos = doc.positionAt(refOffset);
    const def = mockState.providers.definition[0].provideDefinition(doc, refPos, CANCEL_TOKEN) as MockLocation | undefined;
    expect(def).toBeDefined();
    expect(def?.range.start.line).toBe(2);

    const refs = mockState.providers.reference[0].provideReferences(
      doc,
      refPos,
      { includeDeclaration: true },
      CANCEL_TOKEN,
    ) as MockLocation[];
    expect(refs.length).toBeGreaterThanOrEqual(2);

    // Completion on `<sli` -> returns completion items (snippet `$0` when cursorOffset present).
    const compPos = doc.positionAt(source.length);
    const completions = (await mockState.providers.completion[0].provideCompletionItems(
      doc,
      compPos,
      CANCEL_TOKEN,
    )) as MockCompletionItem[];
    expect(completions.length).toBeGreaterThan(0);
    const sliderComp = completions.find((c) => c.label === 'slider');
    expect(sliderComp).toBeDefined();
    if (sliderComp?.insertText instanceof MockSnippetString) {
      expect(sliderComp.insertText.value).toContain('$0');
    }

    // Rename `rate` -> `score`.
    const prep = mockState.providers.rename[0].prepareRename(doc, refPos, CANCEL_TOKEN) as {
      range: MockRange;
      placeholder: string;
    };
    expect(prep.placeholder).toBe('rate');

    const renameEdit = (await mockState.providers.rename[0].provideRenameEdits(
      doc,
      refPos,
      'score',
      CANCEL_TOKEN,
    )) as MockWorkspaceEdit | undefined;
    expect(renameEdit).toBeDefined();
    expect(renameEdit!.edits.length).toBeGreaterThanOrEqual(2);
    expect(renameEdit!.edits.every((e) => e.newText === 'score')).toBe(true);

    // Format returns edit when changed === true.
    const cleanSource = [
      '# Report',
      '',
      '<slider   bind="rate" label="Rate" min="0" max="100" step="1" initial="10" >',
      '',
      'Doubled: {{ rate * 2 }}',
    ].join('\n');
    doc.setText(cleanSource, 2);
    mockState.events.onDidChange.fire({ document: doc });
    await waitFor(() => (mockState.diagnosticsMap.get(doc.uri.toString())?.length ?? 0) === 0);

    const fmtEdits = (await mockState.providers.formatting[0].provideDocumentFormattingEdits(
      doc,
      {},
      CANCEL_TOKEN,
    )) as MockTextEdit[];
    expect(fmtEdits).toHaveLength(1);
    expect(fmtEdits[0].newText).toContain('<slider bind="rate"');

    // QuickFix provider returns valid QuickFix actions on diagnostic range.
    const typoSource = '<slider bind="rate" labl="Rate" min="0" max="10" initial="5">';
    doc.setText(typoSource, 3);
    mockState.events.onDidChange.fire({ document: doc });
    await waitFor(() => (mockState.diagnosticsMap.get(doc.uri.toString())?.length ?? 0) > 0);
    const diagList = mockState.diagnosticsMap.get(doc.uri.toString()) ?? [];
    const actions = mockState.providers.codeAction[0].provideCodeActions(
      doc,
      diagList[0].range,
      { diagnostics: diagList },
      CANCEL_TOKEN,
    ) as MockCodeAction[];
    expect(Array.isArray(actions)).toBe(true);
    for (const action of actions) {
      expect(action.kind).toBe('quickfix');
      expect(action.edit).toBeDefined();
    }
  });

  it('opens preview with strict CSP, sends assetUris on ready, drops spoofed/stale messages, handles sourceNavigate and stateSnapshot', async () => {
    const imgDir = path.join(tmpDir, 'img');
    const docPath = path.join(tmpDir, 'preview.rmd');
    mkdirSync(imgDir, { recursive: true });
    writeFileSync(path.join(imgDir, 'chart.png'), TINY_PNG);
    writeFileSync(path.join(imgDir, 'icon.svg'), '<svg></svg>', 'utf8');

    const source = [
      '# Preview Doc',
      '',
      '![chart](./img/chart.png)',
      '![icon](./img/icon.svg)',
      '',
      '<slider bind="x" label="X" min="0" max="10" step="1" initial="3">',
    ].join('\n');
    const doc = createMockDocument(MockUri.file(docPath), source, 'rhemlet', 1);
    mockState.textDocuments = [doc];
    const editor = createMockEditor(doc);
    mockState.activeTextEditor = editor;
    mockState.visibleTextEditors = [editor];

    await activate(makeExtensionContext(storageDir) as never);
    await mockState.commands.get('rhemlet.openPreviewToSide')?.();

    expect(mockState.createdPanels).toHaveLength(1);
    const panel = mockState.createdPanels[0];

    // Verify strict CSP with nonce.
    expect(panel.webview.html).toContain("default-src 'none'");
    expect(panel.webview.html).toContain("connect-src 'none'");
    const nonceMatch = panel.webview.html.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/);
    expect(nonceMatch).not.toBeNull();
    const nonce = nonceMatch![1];
    expect(panel.webview.html).toContain(`<script nonce="${nonce}" src=`);

    // Simulate webview `ready` handshake.
    panel.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
    await waitFor(() =>
      panel.webview.postedMessages.some(
        (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'renderSnapshot',
      ),
    );

    const snapshotMsg = panel.webview.postedMessages.find(
      (m) => (m as { type?: string }).type === 'renderSnapshot',
    ) as {
      doc: { uri: string; openInstanceId: string; revision: number; configKey: string };
      assetUris: Record<string, string>;
    };

    expect(snapshotMsg.assetUris['./img/chart.png']).toContain('https://file+.vscode-resource.vscode-cdn.net/');
    expect(snapshotMsg.assetUris['./img/icon.svg']).toBeUndefined();

    // Spoofed / wrong-document / stale-revision sourceNavigate must be ignored.
    const startOffset = source.indexOf('# Preview');
    panel.webview.receiveMessage({
      type: 'sourceNavigate',
      doc: { ...snapshotMsg.doc, uri: 'file:///other.rmd' },
      range: { start: startOffset, end: startOffset + 5 },
    });
    panel.webview.receiveMessage({
      type: 'sourceNavigate',
      doc: { ...snapshotMsg.doc, revision: 999 },
      range: { start: startOffset, end: startOffset + 5 },
    });
    panel.webview.receiveMessage({ type: 'not-a-valid-type' });
    await new Promise((r) => setTimeout(r, 30));
    expect(editor.revealedRanges).toHaveLength(0);

    // Valid sourceNavigate reveals exact UTF-16 range.
    const targetStart = source.indexOf('Preview Doc');
    panel.webview.receiveMessage({
      type: 'sourceNavigate',
      doc: snapshotMsg.doc,
      range: { start: targetStart, end: targetStart + 7 },
    });
    await waitFor(() => editor.revealedRanges.length === 1);
    expect(editor.selection.start).toEqual(doc.positionAt(targetStart));
    expect(editor.selection.end).toEqual(doc.positionAt(targetStart + 7));

    // Export state snapshot via PreviewManager with identity check (reject stale, accept exact).
    const pm = new PreviewManager({
      extensionPath: repoRoot,
      projectManager: new ProjectManager({ cacheDir: path.join(storageDir, 'pm-test') }),
      outputChannel: {
        appendLine() {},
        clear() {},
        show() {},
        dispose() {},
      } as never,
    });
    try {
      pm.openOrReveal(doc as never, -2, {
        doc: snapshotMsg.doc,
        compiled: null,
        source,
      });
      const testPanel = mockState.createdPanels[mockState.createdPanels.length - 1];
      testPanel.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });

      const pendingSnap = pm.requestStateSnapshot(doc.uri.toString(), snapshotMsg.doc, 2000);
      const reqMsg = testPanel.webview.postedMessages.find(
        (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'requestStateSnapshot',
      ) as { requestId: string; doc: typeof snapshotMsg.doc };
      expect(reqMsg).toBeDefined();

      // Stale revision response is rejected.
      testPanel.webview.receiveMessage({
        type: 'stateSnapshot',
        requestId: reqMsg.requestId,
        doc: { ...snapshotMsg.doc, revision: snapshotMsg.doc.revision + 1 },
        state: { parameters: { x: 999 } },
      });
      // Exact revision response resolves.
      testPanel.webview.receiveMessage({
        type: 'stateSnapshot',
        requestId: reqMsg.requestId,
        doc: snapshotMsg.doc,
        state: { parameters: { x: 7 } },
      });
      const resolved = await pendingSnap;
      expect(resolved?.state.parameters).toEqual({ x: 7 });
    } finally {
      pm.dispose();
    }
  });

  it('imports CSV dataset into a new untitled document and preserves active editor on error', async () => {
    const activePath = path.join(tmpDir, 'active.rmd');
    const activeDoc = createMockDocument(MockUri.file(activePath), '# Keep Me', 'rhemlet', 1);
    mockState.textDocuments = [activeDoc];
    const activeEditor = createMockEditor(activeDoc);
    mockState.activeTextEditor = activeEditor;
    mockState.visibleTextEditors = [activeEditor];

    await activate(makeExtensionContext(storageDir) as never);

    // Cancelled dialog preserves active editor.
    mockState.openDialogResult = undefined;
    await mockState.commands.get('rhemlet.importDataset')?.();
    expect(mockState.activeTextEditor.document.getText()).toBe('# Keep Me');

    // Valid CSV creates new untitled rhemlet doc.
    const csvPath = path.join(tmpDir, 'sales.csv');
    writeFileSync(csvPath, 'region,amount\nNorth,120\nSouth,80\n', 'utf8');
    mockState.openDialogResult = [MockUri.file(csvPath)];
    await mockState.commands.get('rhemlet.importDataset')?.();

    expect(mockState.activeTextEditor.document.uri.scheme).toBe('untitled');
    expect(mockState.activeTextEditor.document.languageId).toBe('rhemlet');
    expect(mockState.activeTextEditor.document.getText()).toContain('sales');
    expect(activeDoc.getText()).toBe('# Keep Me');

    // Read error leaves active editor untouched and displays error message.
    const editorBeforeErr = mockState.activeTextEditor;
    mockState.openDialogResult = [MockUri.file(path.join(tmpDir, 'missing.csv'))];
    await mockState.commands.get('rhemlet.importDataset')?.();
    expect(mockState.activeTextEditor).toBe(editorBeforeErr);
    expect(mockState.errorMessages.some((m) => /Failed to read dataset file/i.test(m))).toBe(true);
  });

  it('reads safe pre-rename preferences until explicitly overridden; executable settings need a fresh opt-in', () => {
    for (const [key, value] of Object.entries({
      'reactiveMd.preview.locale': 'zh', 'reactiveMd.compiler.backend': 'js',
      'reactiveMd.preview.syncScroll': false, 'reactiveMd.projectExtensions.enabled': true,
      'reactiveMd.projectExtensions.extensionsEntry': 'plugins.ts', 'reactiveMd.pdf.executablePath': '/old/browser',
    })) mockState.config.set(key, value);
    const old = readRhemletConfig();
    expect([old.locale, old.compilerBackend, old.syncScroll]).toEqual(['zh', 'js', false]);
    expect(old.projectExtensions.enabled).toBe(false);
    expect(old.projectExtensions.extensionsEntry).toBeUndefined();
    expect(old.pdfExecutablePath).toBeUndefined();
    mockState.config.set('rhemlet.preview.locale', 'auto');
    mockState.config.set('rhemlet.preview.syncScroll', true);
    expect(readRhemletConfig().locale).toBe('en');
    expect(readRhemletConfig().syncScroll).toBe(true);
  });

  it('keeps old keybindings usable without adding duplicate palette entries', async () => {
    const manifest = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    await activate(makeExtensionContext(storageDir) as never);
    for (const { command } of manifest.contributes.commands) {
      const legacy = command.replace(/^rhemlet\./, 'reactiveMd.');
      expect(legacy).not.toBe(command);
      expect(manifest.activationEvents).toContain('onCommand:' + legacy);
      expect(mockState.commands.get(legacy)).toBe(mockState.commands.get(command));
    }
    await mockState.commands.get('reactiveMd.showRuntimeInfo')?.();
    expect(mockState.outputLines).toContain('=== Rhemlet Runtime Info ===');
  });

  it('preserves an existing legacy command owned by a different extension', async () => {
    const other = () => 'other';
    mockState.commands.set('reactiveMd.openPreview', other);
    await activate(makeExtensionContext(storageDir) as never);
    expect(mockState.commands.get('reactiveMd.openPreview')).toBe(other);
    expect(mockState.commands.get('rhemlet.openPreview')).not.toBe(other);
  });

  it('migrates the legacy Markdown language association and preserves other file patterns', async () => {
    mockState.config.set('files.associations', { '*.md': 'reactive-md', 'docs/*.md': 'markdown' });
    await activate(makeExtensionContext(storageDir) as never);
    expect(mockState.config.get('files.associations')).toEqual({
      '*.md': 'rhemlet',
      'docs/*.md': 'markdown',
    });
  });

  it('respects an explicit Markdown language choice', async () => {
    const associations = { '*.md': 'markdown' };
    mockState.config.set('files.associations', associations);
    await activate(makeExtensionContext(storageDir) as never);
    expect(mockState.config.get('files.associations')).toBe(associations);
  });

  it('leaves command and language ownership to the original extension if enabled', async () => {
    mockState.legacyExtensionEnabled = true;
    const associations = { '*.md': 'reactive-md' };
    mockState.config.set('files.associations', associations);
    await activate(makeExtensionContext(storageDir) as never);
    expect(mockState.config.get('files.associations')).toBe(associations);
    expect(mockState.commands.has('rhemlet.openPreview')).toBe(true);
    expect(mockState.commands.has('reactiveMd.openPreview')).toBe(false);
  });

  it('ignores a .Rmd assigned to R Markdown; legacy source in Rhemlet mode still previews', async () => {
    const other = createMockDocument(MockUri.file(path.join(tmpDir, 'lab.Rmd')), '# R Markdown', 'rmd');
    const ours = createMockDocument(MockUri.file(path.join(tmpDir, 'lab.reactive.md')), '# Rhemlet', 'rhemlet');
    mockState.textDocuments = [other, ours];
    mockState.activeTextEditor = createMockEditor(other);
    await activate(makeExtensionContext(storageDir) as never);
    expect(mockState.diagnosticsMap.has(other.uri.toString())).toBe(false);
    expect(mockState.diagnosticsMap.has(ours.uri.toString())).toBe(true);
    await mockState.commands.get('rhemlet.openPreview')?.();
    expect(mockState.createdPanels).toHaveLength(0);
    mockState.activeTextEditor = createMockEditor(ours);
    await mockState.commands.get('reactiveMd.openPreview')?.();
    expect(mockState.createdPanels).toHaveLength(1);
  });

  it('blocks project extensions and ignores custom pdf.executablePath in Restricted Mode', async () => {
    mockState.isTrusted = false;
    mockState.config.set('rhemlet.projectExtensions.enabled', true);
    mockState.config.set('rhemlet.pdf.executablePath', '/custom/chromium');

    await activate(makeExtensionContext(storageDir) as never);

    const cfg = readRhemletConfig(MockUri.file(path.join(tmpDir, 'doc.rmd')) as never);
    expect(cfg.isTrusted).toBe(false);
    expect(cfg.projectExtensions.enabled).toBe(false);
    expect(cfg.projectExtensions.blockedByTrust).toBe(true);
    expect(cfg.pdfExecutablePath).toBeUndefined();
    expect(cfg.pdfExecutableBlockedByTrust).toBe(true);

    // Enable command must refuse in Restricted Mode.
    await mockState.commands.get('rhemlet.enableProjectExtensions')?.();
    expect(mockState.errorMessages.some((m) => /Restricted Mode/i.test(m))).toBe(true);

    // Reload command must refuse in Restricted Mode.
    mockState.errorMessages = [];
    await mockState.commands.get('rhemlet.reloadProjectExtensions')?.();
    expect(mockState.errorMessages.some((m) => /Restricted Mode/i.test(m))).toBe(true);
  });

  it('P1-2 + P2-5: exports locked revision consistently with preview stateSnapshot when edited during save dialog', async () => {
    const docPath = path.join(tmpDir, 'export-lock.rmd');
    const outPath = path.join(tmpDir, 'export-lock.html');
    const v1Source = [
      '# Locked Report V1',
      '',
      '<slider bind="rate" label="Rate" min="0" max="100" step="1" initial="10">',
      '',
      'Rate value: {{ rate }}',
    ].join('\n');
    const v2Source = [
      '# Mutated Report V2',
      '',
      '<slider bind="rate" label="Rate" min="0" max="100" step="1" initial="99">',
      '',
      'Rate value: {{ rate }}',
    ].join('\n');

    const doc = createMockDocument(MockUri.file(docPath), v1Source, 'rhemlet', 1);
    mockState.textDocuments = [doc];
    const editor = createMockEditor(doc);
    mockState.activeTextEditor = editor;
    mockState.visibleTextEditors = [editor];

    const controller = new PreviewController();
    mockState.onPostMessage = (msg, webview) => {
      if (typeof msg !== 'object' || msg === null) return;
      const typed = msg as { type?: string };
      if (typed.type === 'renderSnapshot') {
        const snapMsg = msg as RenderSnapshotMessage;
        controller.applyRenderSnapshot(snapMsg);
        if (snapMsg.doc.revision === 1) {
          controller.getState().runtime?.setParameter('rate', 42);
        }
      } else if (typed.type === 'requestStateSnapshot') {
        const reply = controller.captureStateSnapshot(msg as RequestStateSnapshotMessage);
        if (reply) {
          webview.receiveMessage(reply);
        }
      }
    };

    try {
      await activate(makeExtensionContext(storageDir) as never);
      await mockState.commands.get('rhemlet.openPreviewToSide')?.();

      expect(mockState.createdPanels).toHaveLength(1);
      const panel = mockState.createdPanels[0];
      panel.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
      await waitFor(() => controller.getState().runtime !== null);

      const previewDoc = controller.getState().doc!;
      expect(previewDoc.revision).toBe(1);
      expect(previewDoc.hostConfigKey).toBeTruthy();

      // Choose "Current Preview Values" in quick pick.
      mockState.quickPickResult = (items: Array<{ value: string }>) =>
        items.find((item) => item.value === 'preview');
      mockState.saveDialogResult = MockUri.file(outPath);

      // Mutate document during showSaveDialog to simulate a race while export dialog is open.
      mockState.onShowSaveDialog = () => {
        doc.setText(v2Source, 2);
        mockState.events.onDidChange.fire({ document: doc });
      };

      await mockState.commands.get('rhemlet.exportInteractiveHtml')?.();

      const html = readFileSync(outPath, 'utf8');
      // Export MUST contain locked V1 content + live preview parameter rate=42 (never V2!).
      expect(html).toContain('Locked Report V1');
      expect(html).not.toContain('Mutated Report V2');
      expect(html).toContain('<span class="local-interpolation">42</span>');
      expect(mockState.warningMessages.some((m) => /locked revision v1/i.test(m))).toBe(true);
    } finally {
      controller.dispose();
    }
  });

  it('limits a folder configuration change to the affected project', async () => {
    const first = MockUri.file(path.join(tmpDir, 'first'));
    const second = MockUri.file(path.join(tmpDir, 'second'));
    mockState.workspaceFolders = [
      { name: 'first', uri: first, index: 0 },
      { name: 'second', uri: second, index: 1 },
    ];
    const doc = createMockDocument(MockUri.file(path.join(second.fsPath, 'a.rmd')), '# Hello', 'rhemlet', 1);
    mockState.textDocuments = [doc];
    mockState.activeTextEditor = createMockEditor(doc);
    await activate(makeExtensionContext(storageDir) as never);
    await mockState.commands.get('rhemlet.openPreviewToSide')?.();
    const panel = mockState.createdPanels[0];
    const page = panel.webview.html;
    const refresh = vi.spyOn(PreviewManager.prototype, 'refreshProjectRoot');
    try {
      mockState.events.onDidConfig.fire({
        affectsConfiguration: (section, scope) =>
          section === 'rhemlet' || (section === 'rhemlet.projectExtensions' && (!scope || scope === first)),
      });
      await waitFor(() => refresh.mock.calls.some(([root]) => root === first.fsPath));
      expect(refresh).not.toHaveBeenCalledWith(second.fsPath);
      expect(panel.webview.html).toBe(page);
    } finally {
      refresh.mockRestore();
    }
  });

  it('P2-4: refreshes diagnostics and preview snapshot immediately after enabling project extensions without editing source', async () => {
    linkProjectPackages(tmpDir);
    const discountFixtureDir = resolveEngineExamplePath('p4-discount-selector');
    const pluginDir = path.join(tmpDir, 'plugin', 'discount-selector');
    mkdirSync(pluginDir, { recursive: true });
    cpSync(path.join(discountFixtureDir, 'src'), path.join(pluginDir, 'src'), { recursive: true });
    writeFileSync(
      path.join(pluginDir, 'index.tsx'),
      `export { reactPreset as default, reactPreset } from './src/react.js';\n`,
      'utf8',
    );

    const docPath = path.join(tmpDir, 'discount.rmd');
    const source = [
      '# Quote Builder',
      '',
      '<discount-selector bind="rate" label="VIP Discount" state-key="vip" initial="15" />',
      '',
      'Selected rate: {{ rate }}%',
    ].join('\n');

    const doc = createMockDocument(MockUri.file(docPath), source, 'rhemlet', 1);
    mockState.textDocuments = [doc];
    const editor = createMockEditor(doc);
    mockState.activeTextEditor = editor;
    mockState.visibleTextEditors = [editor];

    await activate(makeExtensionContext(storageDir) as never);
    await waitFor(() =>
      (mockState.diagnosticsMap.get(doc.uri.toString()) ?? []).some(
        (d) => d.code === 'local.component.unknown',
      ),
    );

    await mockState.commands.get('rhemlet.openPreviewToSide')?.();
    const panel = mockState.createdPanels[0];
    panel.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
    await waitFor(() =>
      panel.webview.postedMessages.some(
        (m) => (m as { type?: string }).type === 'renderSnapshot',
      ),
    );

    const beforeSnapshot = [...panel.webview.postedMessages]
      .reverse()
      .find((m) => (m as { type?: string }).type === 'renderSnapshot') as RenderSnapshotMessage;
    expect(
      (beforeSnapshot.diagnostics ?? []).some(
        (d) => (d as { code?: string }).code === 'local.component.unknown',
      ),
    ).toBe(true);

    // Clear recorded messages and enable project extensions WITHOUT editing `doc`.
    panel.webview.postedMessages.length = 0;
    await mockState.commands.get('rhemlet.enableProjectExtensions')?.();

    await waitFor(() => (mockState.diagnosticsMap.get(doc.uri.toString()) ?? []).length === 0);
    expect(mockState.diagnosticsMap.get(doc.uri.toString())).toEqual([]);

    // Rebuilt webview must receive a fresh snapshot with zero unknown-component errors.
    panel.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
    await waitFor(() =>
      panel.webview.postedMessages.some(
        (m) => (m as { type?: string }).type === 'renderSnapshot',
      ),
    );
    const afterSnapshot = [...panel.webview.postedMessages]
      .reverse()
      .find((m) => (m as { type?: string }).type === 'renderSnapshot') as RenderSnapshotMessage;
    expect(afterSnapshot.renderState).toBe('normal');
    expect(afterSnapshot.stale).toBe(false);
    expect(
      (afterSnapshot.diagnostics ?? []).some(
        (d) => (d as { code?: string }).code === 'local.component.unknown',
      ),
    ).toBe(false);
    expect(afterSnapshot.doc.hostConfigKey).not.toBe(beforeSnapshot.doc.hostConfigKey);
    const page = panel.webview.html;
    await mockState.commands.get('rhemlet.reloadProjectExtensions')?.();
    expect(panel.webview.html).toBe(page);
  }, 120_000);

  it('keeps previews current and reports only warnings for an unfinished panel across edits and reopen', async () => {
    const docPath = path.join(tmpDir, 'render-state.rmd');
    const broken = [
      '# Broken Panel',
      '',
      '<panel title="Open Panel">',
      'Inside panel',
    ].join('\n');
    const fixed = [
      '# Fixed Panel',
      '',
      '<panel title="Open Panel">',
      'Inside panel',
      '</panel>',
    ].join('\n');

    const doc = createMockDocument(MockUri.file(docPath), broken, 'rhemlet', 1);
    mockState.textDocuments = [doc];
    const editor = createMockEditor(doc);
    mockState.activeTextEditor = editor;
    mockState.visibleTextEditors = [editor];

    await activate(makeExtensionContext(storageDir) as never);
    await waitFor(() => (mockState.diagnosticsMap.get(doc.uri.toString())?.length ?? 0) > 0);

    const diagnostics = mockState.diagnosticsMap.get(doc.uri.toString())!;
    expect(diagnostics.every(d => d.severity === 1)).toBe(true);
    await mockState.commands.get('rhemlet.openPreviewToSide')?.();
    const panel1 = mockState.createdPanels[0];
    panel1.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
    await waitFor(() =>
      panel1.webview.postedMessages.some((m) => (m as { type?: string }).type === 'renderSnapshot'),
    );
    const initialMsg = [...panel1.webview.postedMessages]
      .reverse()
      .find((m) => (m as { type?: string }).type === 'renderSnapshot') as RenderSnapshotMessage;
    expect(initialMsg.renderState).toBe('normal');
    expect(initialMsg.stale).toBe(false);

    // Closing the panel clears the warning.
    doc.setText(fixed, 2);
    mockState.events.onDidChange.fire({ document: doc });
    await waitFor(() =>
      panel1.webview.postedMessages.some(
        (m) =>
          (m as { type?: string }).type === 'renderSnapshot' &&
          (m as RenderSnapshotMessage).doc.revision === 2,
      ),
    );
    const fixedMsg = [...panel1.webview.postedMessages]
      .reverse()
      .find((m) => (m as { type?: string }).type === 'renderSnapshot') as RenderSnapshotMessage;
    expect(fixedMsg.renderState).toBe('normal');
    expect(fixedMsg.stale).toBe(false);
    expect(mockState.diagnosticsMap.get(doc.uri.toString())).toEqual([]);

    // Deleting the closing tag should still show the latest text.
    doc.setText(broken, 3);
    mockState.events.onDidChange.fire({ document: doc });
    await waitFor(() =>
      panel1.webview.postedMessages.some(
        (m) =>
          (m as { type?: string }).type === 'renderSnapshot' &&
          (m as RenderSnapshotMessage).doc.revision === 3,
      ),
    );
    const editedMsg = [...panel1.webview.postedMessages]
      .reverse()
      .find((m) => (m as { type?: string }).type === 'renderSnapshot') as RenderSnapshotMessage;
    expect(editedMsg.renderState).toBe('normal');
    expect(editedMsg.stale).toBe(false);
    expect(editedMsg.compiled).toMatchObject({ source: broken });

    // Reopening uses the same tolerant snapshot.
    panel1.dispose();
    await mockState.commands.get('rhemlet.openPreviewToSide')?.();
    expect(mockState.createdPanels).toHaveLength(2);
    const panel2 = mockState.createdPanels[1];
    panel2.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
    await waitFor(() =>
      panel2.webview.postedMessages.some((m) => (m as { type?: string }).type === 'renderSnapshot'),
    );
    const reopenMsg = [...panel2.webview.postedMessages]
      .reverse()
      .find((m) => (m as { type?: string }).type === 'renderSnapshot') as RenderSnapshotMessage;
    expect(reopenMsg.renderState).toBe('normal');
    expect(reopenMsg.stale).toBe(false);
  });

  it.each(['rhemlet', 'rmd', 'markdown'])('syncs and navigates a %s document opened in Rhemlet Preview', async (languageId) => {
    const vscode = await import('vscode');
    const filename = languageId === 'markdown' ? 'custom-editor.md' : 'custom-editor.rmd';
    const docPath = path.join(tmpDir, filename);
    const source = [
      '# Live Custom Editor',
      '',
      '<slider bind="units" label="Units" initial="10" min="0" max="100" step="1">',
      '',
      'Units doubled: {{ units * 2 }}',
    ].join('\n');
    const doc = createMockDocument(MockUri.file(docPath), source, languageId, 1);
    mockState.textDocuments = [doc];
    mockState.activeTextEditor = undefined;
    mockState.visibleTextEditors = [];
    mockState.activeTabInput = { viewType: 'rhemlet.editor', uri: doc.uri };

    await activate(makeExtensionContext(storageDir) as never);

    if (languageId !== 'rhemlet') expect(mockState.diagnosticsMap.has(doc.uri.toString())).toBe(false);
    const registration = mockState.customEditorProviders.get('rhemlet.editor');
    expect(registration).toBeDefined();
    expect(registration?.options).toMatchObject({
      webviewOptions: { retainContextWhenHidden: true },
    });

    const panelStart = mockState.createdPanels.length;
    vscode.window.createWebviewPanel(
      'rhemlet.editor',
      filename,
      vscode.ViewColumn.Active,
      { enableScripts: true },
    );
    const customPanel = mockState.createdPanels[panelStart];
    await registration!.provider.resolveCustomTextEditor(doc, customPanel, CANCEL_TOKEN);

    expect(customPanel.webview.html).toContain('Content-Security-Policy');
    expect(customPanel.webview.html).toContain("default-src 'none'");
    expect(customPanel.webview.html).toContain('preview.js');
    expect(customPanel.webview.options.enableScripts).toBe(true);

    customPanel.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
    await waitFor(() =>
      customPanel.webview.postedMessages.some(
        (m) => (m as { type?: string }).type === 'renderSnapshot',
      ),
    );
    await waitFor(
      () => mockState.contextValues.get('rhemlet.customEditorActive') === true,
    );

    const initialMsg = [...customPanel.webview.postedMessages]
      .reverse()
      .find((m) => (m as { type?: string }).type === 'renderSnapshot') as RenderSnapshotMessage;
    expect(initialMsg.renderState).toBe('normal');

    // Stale/wrong-document sourceNavigate is rejected even in custom editor.
    customPanel.webview.receiveMessage({
      type: 'sourceNavigate',
      doc: { ...initialMsg.doc, revision: initialMsg.doc.revision + 99 },
      range: { start: 0, end: 5 },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(mockState.visibleTextEditors).toHaveLength(0);

    // Valid sourceNavigate with no visible text editor opens source beside and reveals range.
    const targetStart = source.indexOf('Live Custom');
    customPanel.webview.receiveMessage({
      type: 'sourceNavigate',
      doc: initialMsg.doc,
      range: { start: targetStart, end: targetStart + 4 },
    });
    await waitFor(() =>
      mockState.visibleTextEditors.some((ed) => ed.revealedRanges.length === 1),
    );
    const revealedEditor = mockState.visibleTextEditors[0];
    expect(revealedEditor.selection.start).toEqual(doc.positionAt(targetStart));
    expect(revealedEditor.selection.end).toEqual(doc.positionAt(targetStart + 4));

    // Opening standalone preview alongside custom editor keeps both views live.
    const beforeStandalone = mockState.createdPanels.length;
    await mockState.commands.get('rhemlet.openPreviewToSide')?.();
    expect(mockState.createdPanels.length).toBe(beforeStandalone + 1);
    const sidePanel = mockState.createdPanels[mockState.createdPanels.length - 1];
    sidePanel.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
    await waitFor(() =>
      sidePanel.webview.postedMessages.some(
        (m) => (m as { type?: string }).type === 'renderSnapshot',
      ),
    );

    // Calling openPreviewToSide again reuses existing standalone panel (no duplicate).
    await mockState.commands.get('rhemlet.openPreviewToSide')?.();
    expect(mockState.createdPanels.length).toBe(beforeStandalone + 1);

    const updatedSource = `${source}\n\nExtra line: {{ units + 1 }}\n`;
    doc.setText(updatedSource, 2);
    mockState.events.onDidChange.fire({ document: doc });
    await waitFor(() =>
      customPanel.webview.postedMessages.some(
        (m) =>
          (m as { type?: string }).type === 'renderSnapshot' &&
          (m as RenderSnapshotMessage).doc.revision === 2,
      ),
    );
    await waitFor(() =>
      sidePanel.webview.postedMessages.some(
        (m) =>
          (m as { type?: string }).type === 'renderSnapshot' &&
          (m as RenderSnapshotMessage).doc.revision === 2,
      ),
    );

    // Disposing custom editor removes only its view; standalone preview keeps updating.
    customPanel.dispose();
    const customMessagesAtDispose = customPanel.webview.postedMessages.length;
    doc.setText(`${updatedSource}\nMore text\n`, 3);
    mockState.events.onDidChange.fire({ document: doc });
    await waitFor(() =>
      sidePanel.webview.postedMessages.some(
        (m) =>
          (m as { type?: string }).type === 'renderSnapshot' &&
          (m as RenderSnapshotMessage).doc.revision === 3,
      ),
    );
    expect(customPanel.webview.postedMessages).toHaveLength(customMessagesAtDispose);

    mockState.activeTabInput = undefined;
    mockState.events.onDidChangeTabs.fire({});
    await waitFor(
      () => mockState.contextValues.get('rhemlet.customEditorActive') === false,
    );

    sidePanel.dispose();
  });

  it('exports current preview values from a focused custom editor without an active text editor', async () => {
    const vscode = await import('vscode');
    const docPath = path.join(tmpDir, 'custom-export.rmd');
    const outPath = path.join(tmpDir, 'custom-export.html');
    const source = [
      '# Custom Editor Export',
      '',
      '<slider bind="rate" label="Rate" min="0" max="100" step="1" initial="10">',
      '',
      'Rate value: {{ rate }}',
    ].join('\n');

    const doc = createMockDocument(MockUri.file(docPath), source, 'rhemlet', 1);
    mockState.textDocuments = [doc];
    mockState.activeTextEditor = undefined;
    mockState.visibleTextEditors = [];
    mockState.activeTabInput = { viewType: 'rhemlet.editor', uri: doc.uri };

    const panelStart = mockState.createdPanels.length;
    vscode.window.createWebviewPanel(
      'rhemlet.editor',
      'custom-export.rmd',
      vscode.ViewColumn.Active,
      { enableScripts: true },
    );
    const customPanel = mockState.createdPanels[panelStart];

    const controller = new PreviewController();
    mockState.onPostMessage = (msg, webview) => {
      if (webview !== customPanel.webview) return;
      if (typeof msg !== 'object' || msg === null) return;
      const typed = msg as { type?: string };
      if (typed.type === 'renderSnapshot') {
        const snapMsg = msg as RenderSnapshotMessage;
        controller.applyRenderSnapshot(snapMsg);
        if (snapMsg.doc.revision === 1) {
          controller.getState().runtime?.setParameter('rate', 42);
        }
      } else if (typed.type === 'requestStateSnapshot') {
        const reply = controller.captureStateSnapshot(msg as RequestStateSnapshotMessage);
        if (reply) {
          webview.receiveMessage(reply);
        }
      }
    };

    try {
      await activate(makeExtensionContext(storageDir) as never);
      const registration = mockState.customEditorProviders.get('rhemlet.editor');
      expect(registration).toBeDefined();
      await registration!.provider.resolveCustomTextEditor(doc, customPanel, CANCEL_TOKEN);

      customPanel.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
      await waitFor(() => controller.getState().runtime !== null);
      await waitFor(
        () => mockState.contextValues.get('rhemlet.customEditorActive') === true,
      );

      mockState.quickPickResult = (items: Array<{ value: string }>) =>
        items.find((item) => item.value === 'preview');
      mockState.saveDialogResult = MockUri.file(outPath);

      expect(mockState.activeTextEditor).toBeUndefined();
      await mockState.commands.get('rhemlet.exportInteractiveHtml')?.();

      expect(mockState.errorMessages).toEqual([]);
      const html = readFileSync(outPath, 'utf8');
      expect(html).toContain('Custom Editor Export');
      expect(html).toContain('<span class="local-interpolation">42</span>');
    } finally {
      controller.dispose();
    }
  });

  it('opens verified relative links from preview via vscode.open and rejects escaping links', async () => {
    const guidesDir = path.join(tmpDir, 'docs', 'guides');
    const refDir = path.join(tmpDir, 'docs', 'reference');
    mkdirSync(guidesDir, { recursive: true });
    mkdirSync(refDir, { recursive: true });

    const enPath = path.join(guidesDir, 'local-guide-en.rmd');
    const chPath = path.join(guidesDir, 'local-guide-ch.md');
    const refPath = path.join(refDir, 'syntax.md');
    const outsideDir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'rhm-vscode-link-outside-')));
    const outsidePath = path.join(outsideDir, 'secret.md');
    writeFileSync(enPath, '**English** · [中文](local-guide-ch.md)\n');
    writeFileSync(chPath, '# 中文\n');
    writeFileSync(refPath, '# Syntax\n\nLine 3\n');
    writeFileSync(outsidePath, '# Secret\n');

    const openedCalls: Array<{ uri: string; options?: unknown }> = [];
    mockState.commands.set('vscode.open', (...args: unknown[]) => {
      const uri = args[0] as { fsPath: string };
      openedCalls.push({ uri: uri.fsPath, options: args[1] });
    });

    try {
      const doc = createMockDocument(
        MockUri.file(enPath),
        '**English** · [中文](local-guide-ch.md)\n',
        'rhemlet',
        1,
      );
      mockState.textDocuments = [doc];
      mockState.activeTextEditor = createMockEditor(doc);
      mockState.visibleTextEditors = [mockState.activeTextEditor];

      await activate(makeExtensionContext(storageDir) as never);
      await mockState.commands.get('rhemlet.openPreviewToSide')?.();

      const panel = mockState.createdPanels[mockState.createdPanels.length - 1];
      expect(panel).toBeDefined();
      panel.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });

      let snapshot: RenderSnapshotMessage | undefined;
      await waitFor(() => {
        snapshot = panel.webview.postedMessages.find(
          (m): m is RenderSnapshotMessage =>
            typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'renderSnapshot',
        );
        return snapshot !== undefined;
      });
      expect(snapshot?.maxParentDepth).toBe(2);

      // 1. Same-directory relative link opens via vscode.open.
      panel.webview.receiveMessage({
        type: 'openRelativeLink',
        doc: snapshot!.doc,
        href: 'local-guide-ch.md',
      });
      await waitFor(() => openedCalls.length === 1);
      expect(path.resolve(openedCalls[0].uri)).toBe(path.resolve(chPath));

      // 2. Sibling workspace directory link with #L3 opens with selection range.
      panel.webview.receiveMessage({
        type: 'openRelativeLink',
        doc: snapshot!.doc,
        href: '../reference/syntax.md#L3',
      });
      await waitFor(() => openedCalls.length === 2);
      expect(path.resolve(openedCalls[1].uri)).toBe(path.resolve(refPath));
      expect(openedCalls[1].options).toMatchObject({
        selection: { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } },
      });

      // 3. Escaping link outside workspace root is rejected and never opened.
      const relOutside = path.relative(guidesDir, outsidePath).replace(/\\/g, '/');
      panel.webview.receiveMessage({
        type: 'openRelativeLink',
        doc: snapshot!.doc,
        href: relOutside,
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(openedCalls).toHaveLength(2);
      expect(mockState.outputLines.some((l) => l.includes('outside-root'))).toBe(true);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
