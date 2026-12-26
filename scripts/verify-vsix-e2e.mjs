#!/usr/bin/env node
/**
 * Standalone unpacked-VSIX end-to-end verifier for Rhemlet-VSCode.
 *
 * Extracts the target `.vsix` archive into a completely isolated temp directory
 * (no dev `node_modules` anywhere up its path), verifies runtime packaging
 * isolation, hooks ONLY `'vscode'` in Node's `Module._load`, activates the real
 * bundled `extension/dist/extension.cjs`, and runs E2E-1 through E2E-5.
 *
 * Usage:
 *   node scripts/verify-vsix-e2e.mjs [path-to.vsix]
 */

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const Module = require('node:module');

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const WORKSPACE_ROOT = path.resolve(REPO_ROOT, '..');
const manifest = require('../package.json');
const DEFAULT_VSIX_PATH = path.resolve(REPO_ROOT, `${manifest.name}-${manifest.version}.vsix`);
const REPORT_PATH = path.resolve(WORKSPACE_ROOT, 'artifacts', 'vsix-e2e-report.json');

function resolveSiblingRepo(candidates) {
  for (const name of candidates) {
    const candidate = path.resolve(WORKSPACE_ROOT, name);
    if (existsSync(candidate)) return candidate;
  }
  return path.resolve(WORKSPACE_ROOT, candidates[0]);
}

function resolveEngineExamplePath(...segments) {
  const direct = path.resolve(REPO_ROOT, 'node_modules', '@rhemlet', 'engine', 'examples', ...segments);
  if (existsSync(direct)) return direct;
  try {
    const pkgDir = path.dirname(require.resolve('@rhemlet/engine/package.json', { paths: [REPO_ROOT] }));
    const installed = path.resolve(pkgDir, 'examples', ...segments);
    if (existsSync(installed)) return installed;
  } catch {
    // Fall back to sibling engine checkout if installed package examples are unavailable.
  }
  return path.resolve(resolveSiblingRepo(['Rhemlet', 'ReactiveMD']), 'examples', ...segments);
}

const DISCOUNT_FIXTURE_DIR = resolveEngineExamplePath('p4-discount-selector');
const SCIFI_THEME_DIR = process.env.RHEMLET_TEST_THEME_DIR
  ? path.resolve(process.env.RHEMLET_TEST_THEME_DIR)
  : path.join(REPO_ROOT, 'tests', 'fixtures', 'sci-fi');

const EOCD_SIGNATURE = 0x06054b50;
const CD_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const MAX_EOCD_SEARCH = 65_535 + 22;

const FNV_PRIME = 16777619;
const TEXT_ENCODER = new TextEncoder();

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, description, timeoutMs = 15_000, intervalMs = 25) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
}

function localSourceDigest(source) {
  const bytes = TEXT_ENCODER.encode(source);
  let hash = -2128831035; // 0x811c9dc5
  for (let i = 0; i < bytes.length; i += 1) {
    hash = Math.imul(hash ^ bytes[i], FNV_PRIME);
  }
  return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function normalizePathForCompare(value) {
  const normalized = path.resolve(value).replaceAll('\\', '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(normalized)
    ? `${normalized[0].toLowerCase()}${normalized.slice(1)}`
    : normalized;
}

/* ------------------------------------------------------------------ */
/* Pure Node ZIP extractor (zero external dependencies)                */
/* ------------------------------------------------------------------ */

function parseZipEntries(buffer) {
  const minOffset = Math.max(0, buffer.length - MAX_EOCD_SEARCH);
  let eocdOffset = -1;
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLen = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buffer.length) {
        eocdOffset = offset;
        break;
      }
    }
  }
  assert(eocdOffset !== -1, 'Not a valid ZIP/VSIX archive: EOCD record not found.');

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  assert(
    totalEntries !== 0xffff && cdSize !== 0xffffffff && cdOffset !== 0xffffffff,
    'ZIP64 archives are not supported.',
  );
  assert(
    cdOffset + cdSize <= buffer.length,
    'Corrupt ZIP/VSIX archive: central directory extends past EOF.',
  );

  const entries = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    assert(cursor + 46 <= buffer.length, `Truncated central directory entry #${i}.`);
    assert(
      buffer.readUInt32LE(cursor) === CD_HEADER_SIGNATURE,
      `Invalid central directory signature at offset ${cursor}.`,
    );

    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    assert(
      nameEnd + extraLen + commentLen <= buffer.length,
      `Truncated central directory metadata #${i}.`,
    );

    const encoding = (flags & 0x0800) !== 0 ? 'utf8' : 'latin1';
    const rawName = buffer.toString(encoding, nameStart, nameEnd).replaceAll('\\', '/');

    entries.push({
      name: rawName,
      isDirectory: rawName.endsWith('/'),
      method,
      compressedSize,
      externalAttrs,
      localHeaderOffset,
    });

    cursor = nameEnd + extraLen + commentLen;
  }

  return entries;
}

function extractZipEntry(buffer, entry) {
  const offset = entry.localHeaderOffset;
  assert(
    offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === LOCAL_HEADER_SIGNATURE,
    `Invalid local file header for "${entry.name}".`,
  );
  const nameLen = buffer.readUInt16LE(offset + 26);
  const extraLen = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  assert(dataEnd <= buffer.length, `Truncated compressed payload for "${entry.name}".`);

  const raw = buffer.subarray(dataStart, dataEnd);
  if (entry.method === 0) return raw;
  if (entry.method === 8) return inflateRawSync(raw);
  throw new Error(`Unsupported ZIP compression method ${entry.method} for "${entry.name}".`);
}

function extractVsixArchive(vsixPath, targetDir) {
  const buffer = readFileSync(vsixPath);
  const entries = parseZipEntries(buffer);
  const resolvedRoot = path.resolve(targetDir);
  mkdirSync(resolvedRoot, { recursive: true });

  let extractedFiles = 0;
  for (const entry of entries) {
    assert(
      entry.name.length > 0 && !entry.name.startsWith('/') && !/^[A-Za-z]:/.test(entry.name),
      `Unsafe absolute path in VSIX: "${entry.name}".`,
    );
    const destPath = path.resolve(resolvedRoot, entry.name);
    const rel = path.relative(resolvedRoot, destPath);
    assert(
      !rel.startsWith('..') && !path.isAbsolute(rel),
      `Path traversal detected in VSIX entry: "${entry.name}".`,
    );

    if (entry.isDirectory) {
      mkdirSync(destPath, { recursive: true });
      continue;
    }

    mkdirSync(path.dirname(destPath), { recursive: true });
    writeFileSync(destPath, extractZipEntry(buffer, entry));
    const unixMode = (entry.externalAttrs >>> 16) & 0o777;
    if (unixMode !== 0 && process.platform !== 'win32') {
      try {
        chmodSync(destPath, unixMode);
      } catch {
        // Best-effort permission restoration on POSIX.
      }
    }
    extractedFiles += 1;
  }

  return { totalEntries: entries.length, extractedFiles };
}

function assertNoAncestorNodeModules(dirPath) {
  const forbiddenPackages = ['vite', 'playwright', 'playwright-core', '@rhemlet/engine', 'react', 'react-dom'];
  let current = path.resolve(dirPath);
  const leaked = [];
  while (true) {
    const candidate = path.join(current, 'node_modules');
    if (existsSync(candidate)) {
      for (const pkg of forbiddenPackages) {
        const pkgDir = path.join(candidate, pkg);
        if (existsSync(pkgDir)) {
          leaked.push(pkgDir);
        }
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  assert(
    leaked.length === 0,
    `Temp extraction directory is not isolated; found ancestor package(s): ${leaked.join(', ')}`,
  );
}

/* ------------------------------------------------------------------ */
/* UTF-16 line/column helpers (matches VS Code & src/core/position.ts) */
/* ------------------------------------------------------------------ */

function buildLineIndex(text) {
  const lineStarts = [0];
  const lineBreakLengths = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        lineBreakLengths.push(2);
        lineStarts.push(i + 2);
        i += 1;
      } else {
        lineBreakLengths.push(1);
        lineStarts.push(i + 1);
      }
    } else if (ch === 10) {
      lineBreakLengths.push(1);
      lineStarts.push(i + 1);
    }
  }
  lineBreakLengths.push(0);
  return { textLength: text.length, lineStarts, lineBreakLengths };
}

function positionAt(index, offset) {
  const clamped = !Number.isFinite(offset) || offset <= 0
    ? 0
    : Math.min(Math.trunc(offset), index.textLength);
  let lo = 0;
  let hi = index.lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (index.lineStarts[mid] <= clamped) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo, character: clamped - index.lineStarts[lo] };
}

function offsetAt(index, pos) {
  const lineCount = index.lineStarts.length;
  const line = Number.isFinite(pos.line)
    ? Math.max(0, Math.min(Math.trunc(pos.line), lineCount - 1))
    : 0;
  const lineStart = index.lineStarts[line];
  const nextLineStart = line + 1 < lineCount ? index.lineStarts[line + 1] : index.textLength;
  const contentEnd = Math.max(lineStart, nextLineStart - index.lineBreakLengths[line]);
  const character = Number.isFinite(pos.character) ? Math.max(0, Math.trunc(pos.character)) : 0;
  return Math.min(lineStart + character, contentEnd);
}

/* ------------------------------------------------------------------ */
/* Minimal faithful in-memory `vscode` mock (ONLY `'vscode'` hooked)   */
/* ------------------------------------------------------------------ */

function createMockVscode() {
  class MockEventEmitter {
    constructor() {
      this._listeners = new Set();
      this.event = (listener) => {
        this._listeners.add(listener);
        return { dispose: () => this._listeners.delete(listener) };
      };
    }
    fire(data) {
      for (const listener of [...this._listeners]) {
        listener(data);
      }
    }
    dispose() {
      this._listeners.clear();
    }
  }

  class MockUri {
    constructor(scheme, fsPath, serialized) {
      this.scheme = scheme;
      this.fsPath = fsPath;
      this.path = fsPath.replaceAll('\\', '/');
      this._serialized = serialized;
    }
    toString() {
      return this._serialized;
    }
    static file(fsPath) {
      const resolved = path.resolve(fsPath);
      const normalized = resolved.replaceAll('\\', '/');
      const url = normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
      return new MockUri('file', resolved, url);
    }
    static parse(value) {
      const idx = value.indexOf(':');
      const scheme = idx >= 0 ? value.slice(0, idx) : 'untitled';
      return new MockUri(scheme, value, value);
    }
    static joinPath(base, ...segments) {
      return MockUri.file(path.join(base.fsPath, ...segments));
    }
  }

  class MockPosition {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
    isEqual(other) {
      return this.line === other.line && this.character === other.character;
    }
    isBeforeOrEqual(other) {
      return this.line < other.line || (this.line === other.line && this.character <= other.character);
    }
    isAfterOrEqual(other) {
      return this.line > other.line || (this.line === other.line && this.character >= other.character);
    }
  }

  class MockRange {
    constructor(start, end) {
      this.start = start;
      this.end = end;
    }
    isEqual(other) {
      return this.start.isEqual(other.start) && this.end.isEqual(other.end);
    }
    contains(other) {
      if (other instanceof MockPosition) {
        return this.start.isBeforeOrEqual(other) && other.isBeforeOrEqual(this.end);
      }
      return this.start.isBeforeOrEqual(other.start) && other.end.isBeforeOrEqual(this.end);
    }
    intersection(other) {
      const start = this.start.isAfterOrEqual(other.start) ? this.start : other.start;
      const end = this.end.isBeforeOrEqual(other.end) ? this.end : other.end;
      if (!start.isBeforeOrEqual(end)) return undefined;
      return new MockRange(start, end);
    }
  }

  class MockSelection extends MockRange {
    constructor(anchor, active) {
      super(
        anchor.isBeforeOrEqual(active) ? anchor : active,
        anchor.isBeforeOrEqual(active) ? active : anchor,
      );
      this.anchor = anchor;
      this.active = active;
    }
  }

  class MockLocation {
    constructor(uri, range) {
      this.uri = uri;
      this.range = range;
    }
  }

  class MockDiagnosticRelatedInformation {
    constructor(location, message) {
      this.location = location;
      this.message = message;
    }
  }

  class MockDiagnostic {
    constructor(range, message, severity = 0) {
      this.range = range;
      this.message = message;
      this.severity = severity;
      this.source = undefined;
      this.code = undefined;
      this.relatedInformation = undefined;
    }
  }

  class MockCompletionItem {
    constructor(label, kind) {
      this.label = label;
      this.kind = kind;
    }
  }

  class MockSnippetString {
    constructor(value) {
      this.value = value;
    }
  }

  class MockMarkdownString {
    constructor(initial = '') {
      this.value = initial;
    }
    appendMarkdown(text) {
      this.value += text;
      return this;
    }
    appendCodeblock(code, language = '') {
      this.value += `\n\`\`\`${language}\n${code}\n\`\`\`\n`;
      return this;
    }
  }

  class MockHover {
    constructor(contents, range) {
      this.contents = contents;
      this.range = range;
    }
  }

  class MockParameterInformation {
    constructor(label) {
      this.label = label;
    }
  }

  class MockSignatureInformation {
    constructor(label, documentation) {
      this.label = label;
      this.documentation = documentation;
      this.parameters = [];
    }
  }

  class MockSignatureHelp {
    constructor() {
      this.signatures = [];
      this.activeSignature = 0;
      this.activeParameter = 0;
    }
  }

  class MockWorkspaceEdit {
    constructor() {
      this.edits = [];
    }
    replace(uri, range, newText) {
      this.edits.push({ uri, range, newText });
    }
  }

  class MockTextEdit {
    constructor(range, newText) {
      this.range = range;
      this.newText = newText;
    }
    static replace(range, newText) {
      return new MockTextEdit(range, newText);
    }
  }

  class MockCodeAction {
    constructor(title, kind) {
      this.title = title;
      this.kind = kind;
    }
  }

  class MockDocumentSymbol {
    constructor(name, detail, kind, range, selectionRange) {
      this.name = name;
      this.detail = detail;
      this.kind = kind;
      this.range = range;
      this.selectionRange = selectionRange;
      this.children = [];
    }
  }

  class MockRelativePattern {
    constructor(base, pattern) {
      this.base = base;
      this.pattern = pattern;
    }
  }

  const events = {
    onDidOpen: new MockEventEmitter(),
    onDidChange: new MockEventEmitter(),
    onDidClose: new MockEventEmitter(),
    onDidSave: new MockEventEmitter(),
    onDidSelection: new MockEventEmitter(),
    onDidTheme: new MockEventEmitter(),
    onDidConfig: new MockEventEmitter(),
    onDidTrust: new MockEventEmitter(),
    onDidFolders: new MockEventEmitter(),
    onDidChangeTabs: new MockEventEmitter(),
    onDidChangeTabGroups: new MockEventEmitter(),
    onDidChangeActiveTextEditor: new MockEventEmitter(),
  };

  const state = {
    isTrusted: true,
    activeThemeKind: 1,
    envLanguage: 'en',
    config: new Map(),
    workspaceFolders: [],
    textDocuments: [],
    visibleTextEditors: [],
    activeTextEditor: undefined,
    commands: new Map(),
    providers: {
      completion: [],
      hover: [],
      signature: [],
      definition: [],
      reference: [],
      rename: [],
      codeAction: [],
      formatting: [],
      symbol: [],
    },
    diagnosticsMap: new Map(),
    outputLines: [],
    infoMessages: [],
    warningMessages: [],
    errorMessages: [],
    onOpenDialog: undefined,
    onSaveDialog: undefined,
    onQuickPick: undefined,
    createdPanels: [],
    activeTabInput: undefined,
    customEditorProviders: new Map(),
    contextValues: new Map(),
    untitledSeq: 0,
    events,
  };

  function createDocument(uri, text, languageId = 'rhemlet', version = 1) {
    let content = text;
    let lineIndex = buildLineIndex(content);
    const doc = {
      uri,
      fileName: uri.fsPath,
      languageId,
      version,
      getText: () => content,
      setText(next, nextVersion) {
        content = next;
        lineIndex = buildLineIndex(content);
        doc.version = nextVersion ?? doc.version + 1;
      },
      positionAt(offset) {
        const p = positionAt(lineIndex, offset);
        return new MockPosition(p.line, p.character);
      },
      offsetAt(pos) {
        return offsetAt(lineIndex, pos);
      },
    };
    return doc;
  }

  function createEditor(doc) {
    return {
      document: doc,
      selection: new MockSelection(new MockPosition(0, 0), new MockPosition(0, 0)),
      revealedRanges: [],
      revealRange(range) {
        this.revealedRanges.push(range);
      },
    };
  }

  function makeWorkspaceConfig(section, resource) {
    const prefix = section ? `${section}.` : '';
    const scopeKey = resource ? normalizePathForCompare(resource.fsPath) : undefined;
    return {
      inspect(key) {
        const fullKey = `${prefix}${key}`;
        return {
          globalValue: state.config.get(fullKey),
          workspaceFolderValue: scopeKey === undefined ? undefined : state.config.get(`${scopeKey}::${fullKey}`),
        };
      },
      get(key, defaultValue) {
        const fullKey = `${prefix}${key}`;
        if (scopeKey !== undefined) {
          const scoped = state.config.get(`${scopeKey}::${fullKey}`);
          if (scoped !== undefined) return scoped;
        }
        return state.config.has(fullKey) ? state.config.get(fullKey) : defaultValue;
      },
      async update(key, value) {
        const fullKey = `${prefix}${key}`;
        state.config.set(fullKey, value);
      },
    };
  }

  const vscodeApi = {
    Uri: MockUri,
    Position: MockPosition,
    Range: MockRange,
    Selection: MockSelection,
    Location: MockLocation,
    Diagnostic: MockDiagnostic,
    DiagnosticRelatedInformation: MockDiagnosticRelatedInformation,
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    CompletionItem: MockCompletionItem,
    CompletionItemKind: {
      Keyword: 13,
      Property: 9,
      Variable: 5,
      Value: 11,
      Function: 2,
    },
    SnippetString: MockSnippetString,
    MarkdownString: MockMarkdownString,
    Hover: MockHover,
    ParameterInformation: MockParameterInformation,
    SignatureInformation: MockSignatureInformation,
    SignatureHelp: MockSignatureHelp,
    WorkspaceEdit: MockWorkspaceEdit,
    TextEdit: MockTextEdit,
    CodeAction: MockCodeAction,
    CodeActionKind: { QuickFix: 'quickfix' },
    DocumentSymbol: MockDocumentSymbol,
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
    RelativePattern: MockRelativePattern,
    EventEmitter: MockEventEmitter,
    env: {
      get language() {
        return state.envLanguage;
      },
    },
    workspace: {
      get isTrusted() {
        return state.isTrusted;
      },
      get workspaceFolders() {
        return state.workspaceFolders;
      },
      get textDocuments() {
        return state.textDocuments;
      },
      fs: {
        async readFile(uri) {
          return readFileSync(uri.fsPath);
        },
      },
      getWorkspaceFolder(uri) {
        if (uri.scheme !== 'file') return undefined;
        const norm = normalizePathForCompare(uri.fsPath);
        return state.workspaceFolders.find((folder) => {
          const root = normalizePathForCompare(folder.uri.fsPath);
          return norm === root || norm.startsWith(`${root}/`);
        });
      },
      getConfiguration(section, resource) {
        return makeWorkspaceConfig(section, resource);
      },
      createFileSystemWatcher() {
        const createE = new MockEventEmitter();
        const changeE = new MockEventEmitter();
        const deleteE = new MockEventEmitter();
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
      async openTextDocument(arg) {
        if (arg instanceof MockUri) {
          const existing = state.textDocuments.find((d) => d.uri.toString() === arg.toString());
          if (existing) return existing;
          const doc = createDocument(arg, readFileSync(arg.fsPath, 'utf8'));
          state.textDocuments.push(doc);
          return doc;
        }
        state.untitledSeq += 1;
        const uri = MockUri.parse(`untitled:Untitled-${state.untitledSeq}.rmd`);
        const doc = createDocument(uri, arg?.content ?? '', arg?.language ?? 'rhemlet', 1);
        state.textDocuments.push(doc);
        return doc;
      },
      onDidOpenTextDocument: events.onDidOpen.event,
      onDidChangeTextDocument: events.onDidChange.event,
      onDidCloseTextDocument: events.onDidClose.event,
      onDidSaveTextDocument: events.onDidSave.event,
      onDidChangeConfiguration: events.onDidConfig.event,
      onDidGrantWorkspaceTrust: events.onDidTrust.event,
      onDidChangeWorkspaceFolders: events.onDidFolders.event,
    },
    window: {
      get activeColorTheme() {
        return { kind: state.activeThemeKind };
      },
      get activeTextEditor() {
        return state.activeTextEditor;
      },
      get visibleTextEditors() {
        return state.visibleTextEditors;
      },
      get tabGroups() {
        return {
          get activeTabGroup() {
            return state.activeTabInput
              ? { activeTab: { input: state.activeTabInput, isActive: true } }
              : undefined;
          },
          onDidChangeTabs: events.onDidChangeTabs.event,
          onDidChangeTabGroups: events.onDidChangeTabGroups.event,
        };
      },
      onDidChangeActiveTextEditor: events.onDidChangeActiveTextEditor.event,
      registerCustomEditorProvider(viewType, provider, options) {
        state.customEditorProviders.set(viewType, { provider, options });
        return {
          dispose() {
            state.customEditorProviders.delete(viewType);
          },
        };
      },
      createOutputChannel() {
        return {
          appendLine(line) {
            state.outputLines.push(String(line));
          },
          clear() {
            state.outputLines.length = 0;
          },
          show() {},
          dispose() {},
        };
      },
      showInformationMessage(msg) {
        state.infoMessages.push(String(msg));
        return Promise.resolve(undefined);
      },
      showWarningMessage(msg) {
        state.warningMessages.push(String(msg));
        return Promise.resolve(undefined);
      },
      showErrorMessage(msg) {
        state.errorMessages.push(String(msg));
        return Promise.resolve(undefined);
      },
      showOpenDialog(options) {
        return Promise.resolve(state.onOpenDialog ? state.onOpenDialog(options) : undefined);
      },
      showSaveDialog(options) {
        return Promise.resolve(state.onSaveDialog ? state.onSaveDialog(options) : undefined);
      },
      showQuickPick(items, options) {
        return Promise.resolve(state.onQuickPick ? state.onQuickPick(items, options) : undefined);
      },
      async showTextDocument(doc) {
        const editor = createEditor(doc);
        state.activeTextEditor = editor;
        state.visibleTextEditors = [editor];
        return editor;
      },
      createWebviewPanel(viewType, title, _showOptions, options) {
        const recvEmitter = new MockEventEmitter();
        const viewEmitter = new MockEventEmitter();
        const disposeEmitter = new MockEventEmitter();
        const postListeners = new Set();
        let htmlContent = '';
        let readySent = false;

        const webview = {
          cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
          options,
          postedMessages: [],
          autoReadyOnHtmlReload: false,
          get html() {
            return htmlContent;
          },
          set html(value) {
            htmlContent = String(value);
            if (webview.autoReadyOnHtmlReload && readySent) {
              setImmediate(() => {
                if (!panel.disposed) {
                  recvEmitter.fire({ type: 'ready', protocolVersion: 1 });
                }
              });
            }
          },
          onDidPostMessage(cb) {
            postListeners.add(cb);
            return { dispose: () => postListeners.delete(cb) };
          },
          receiveMessage(raw) {
            if (raw && typeof raw === 'object' && raw.type === 'ready') {
              readySent = true;
            }
            recvEmitter.fire(raw);
          },
          asWebviewUri(uri) {
            const encoded = encodeURIComponent(uri.fsPath.replaceAll('\\', '/'));
            return new MockUri('https', uri.fsPath, `https://file+.vscode-resource.vscode-cdn.net/${encoded}`);
          },
          postMessage(msg) {
            webview.postedMessages.push(msg);
            for (const listener of [...postListeners]) {
              listener(msg);
            }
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
          fireViewState(visible) {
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
            postListeners.clear();
            recvEmitter.dispose();
            viewEmitter.dispose();
            disposeEmitter.dispose();
          },
        };

        state.createdPanels.push(panel);
        return panel;
      },
      onDidChangeTextEditorSelection: events.onDidSelection.event,
      onDidChangeActiveColorTheme: events.onDidTheme.event,
    },
    languages: {
      createDiagnosticCollection() {
        return {
          set(uri, items) {
            state.diagnosticsMap.set(uri.toString(), items);
          },
          delete(uri) {
            state.diagnosticsMap.delete(uri.toString());
          },
          dispose() {
            state.diagnosticsMap.clear();
          },
        };
      },
      registerCompletionItemProvider(_sel, provider) {
        state.providers.completion.push(provider);
        return { dispose() {} };
      },
      registerHoverProvider(_sel, provider) {
        state.providers.hover.push(provider);
        return { dispose() {} };
      },
      registerSignatureHelpProvider(_sel, provider) {
        state.providers.signature.push(provider);
        return { dispose() {} };
      },
      registerDefinitionProvider(_sel, provider) {
        state.providers.definition.push(provider);
        return { dispose() {} };
      },
      registerReferenceProvider(_sel, provider) {
        state.providers.reference.push(provider);
        return { dispose() {} };
      },
      registerRenameProvider(_sel, provider) {
        state.providers.rename.push(provider);
        return { dispose() {} };
      },
      registerCodeActionsProvider(_sel, provider) {
        state.providers.codeAction.push(provider);
        return { dispose() {} };
      },
      registerDocumentFormattingEditProvider(_sel, provider) {
        state.providers.formatting.push(provider);
        return { dispose() {} };
      },
      registerDocumentSymbolProvider(_sel, provider) {
        state.providers.symbol.push(provider);
        return { dispose() {} };
      },
    },
    extensions: { getExtension() { return undefined; } },
    commands: {
      registerCommand(id, handler) {
        state.commands.set(id, handler);
        return { dispose() {} };
      },
      async executeCommand(id, ...args) {
        if (id === 'setContext') {
          state.contextValues.set(String(args[0]), args[1]);
          return undefined;
        }
        const handler = state.commands.get(id);
        return handler ? handler(...args) : undefined;
      },
    },
  };

  return { vscodeApi, state, MockUri, createDocument, createEditor };
}

/* ------------------------------------------------------------------ */
/* Helpers for project fixture setup & panel management                */
/* ------------------------------------------------------------------ */

function openDocInHost(mock, fsPath, text) {
  const uri = mock.MockUri.file(fsPath);
  const doc = mock.createDocument(uri, text, 'rhemlet', 1);
  const editor = mock.createEditor(doc);
  mock.state.textDocuments.push(doc);
  mock.state.activeTextEditor = editor;
  mock.state.visibleTextEditors = [editor];
  mock.state.events.onDidOpen.fire(doc);
  return { doc, editor };
}

function closeDocInHost(mock, doc) {
  mock.state.textDocuments = mock.state.textDocuments.filter((d) => d !== doc);
  if (mock.state.activeTextEditor?.document === doc) {
    mock.state.activeTextEditor = undefined;
    mock.state.visibleTextEditors = [];
  }
  mock.state.events.onDidClose.fire(doc);
}

function resetMessages(mock) {
  mock.state.infoMessages.length = 0;
  mock.state.warningMessages.length = 0;
  mock.state.errorMessages.length = 0;
  mock.state.outputLines.length = 0;
  mock.state.onOpenDialog = undefined;
  mock.state.onSaveDialog = undefined;
  mock.state.onQuickPick = undefined;
}

function linkNodeModuleDir(targetPkgPath, linkPath) {
  assert(existsSync(targetPkgPath), `Missing dependency package for project fixture: ${targetPkgPath}`);
  mkdirSync(path.dirname(linkPath), { recursive: true });
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(targetPkgPath, linkPath, type);
}

function populateTrustedProjectFixture(projectDir) {
  const pluginDir = path.join(projectDir, 'plugin', 'discount-selector');
  const themeDir = path.join(projectDir, 'theme', 'sci-fi');
  const nodeModulesDir = path.join(projectDir, 'node_modules');

  mkdirSync(pluginDir, { recursive: true });
  mkdirSync(path.dirname(themeDir), { recursive: true });
  mkdirSync(nodeModulesDir, { recursive: true });

  cpSync(path.join(DISCOUNT_FIXTURE_DIR, 'src'), path.join(pluginDir, 'src'), { recursive: true });
  writeFileSync(
    path.join(pluginDir, 'index.ts'),
    "export { reactPreset as default, reactPreset } from './src/react.js';\n",
    'utf8',
  );

  cpSync(SCIFI_THEME_DIR, themeDir, { recursive: true });

  writeFileSync(
    path.join(projectDir, 'package.json'),
    JSON.stringify(
      {
        name: 'rhm-vsix-e2e-project',
        version: '0.0.0',
        private: true,
        type: 'module',
      },
      null,
      2,
    ),
    'utf8',
  );

  for (const pkgName of ['vite', '@rhemlet/engine', 'react', 'react-dom']) {
    linkNodeModuleDir(
      path.join(REPO_ROOT, 'node_modules', pkgName),
      path.join(nodeModulesDir, pkgName),
    );
  }
}

/* ------------------------------------------------------------------ */
/* Main E2E runner                                                     */
/* ------------------------------------------------------------------ */

async function runScenario(scenarios, id, name, fn) {
  const start = Date.now();
  try {
    const details = await fn();
    const durationMs = Date.now() - start;
    scenarios.push({ id, name, status: 'pass', durationMs, details: details ?? {} });
    process.stdout.write(`PASS ${id} (${durationMs}ms): ${name}\n`);
  } catch (error) {
    const durationMs = Date.now() - start;
    const message = error instanceof Error ? error.stack || error.message : String(error);
    scenarios.push({ id, name, status: 'fail', durationMs, error: message });
    process.stderr.write(`FAIL ${id} (${durationMs}ms): ${name}\n  ${message}\n`);
  }
}

async function verifyDiscountExport({ extensionDir, exportDir, mock, panel, doc, source }) {
  const { chromium } = createRequire(path.join(extensionDir, 'package.json'))('playwright-core');
  const executablePath = chromium.executablePath();
  const browser = await chromium.launch(existsSync(executablePath) ? { executablePath } : { channel: 'chrome' });
  const output = path.join(exportDir, 'discount-history.html');
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', (error) => console.error(error.message));
  const subscription = panel.webview.onDidPostMessage((message) => {
    void page.evaluate((data) => window.postMessage(data, '*'), message);
  });
  try {
    // Serve the exact CSP-protected Webview and its packaged scripts without a network server.
    const origin = panel.webview.cspSource;
    const roots = panel.webview.options.localResourceRoots.map((uri) => path.resolve(uri.fsPath));
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url === origin + '/') {
        return route.fulfill({ contentType: 'text/html', body: panel.webview.html });
      }
      if (!url.startsWith(origin + '/')) return route.abort();
      const file = path.resolve(decodeURIComponent(new URL(url).pathname.slice(1)));
      if (!roots.some((root) => file.startsWith(root + path.sep))) return route.abort();
      return route.fulfill({ path: file });
    });
    await page.exposeFunction('postToHost', (message) => panel.webview.receiveMessage(message));
    await page.addInitScript(() => {
      window.acquireVsCodeApi = () => ({ postMessage: window.postToHost });
    });
    await page.goto(origin);
    await page.getByRole('button', { name: '20%', exact: true }).click();
    await page.locator('[data-discount-changes="1"]').waitFor();
    doc.setText(source + '\nEdited quote\n', doc.version + 1);
    mock.state.events.onDidChange.fire({ document: doc });
    await page.getByText('Edited quote').waitFor();
    mock.state.onQuickPick = (items) => items.find((item) => item.value === 'preview');
    mock.state.onSaveDialog = () => mock.MockUri.file(output);
    await mock.vscodeApi.commands.executeCommand('rhemlet.exportInteractiveHtml');
    assert(existsSync(output), 'Discount export failed: ' + mock.state.errorMessages.join(' | '));
    assert(!readFileSync(output, 'utf8').includes(doc.uri.toString()), 'Export leaked the source URI');
    const offline = await browser.newPage({ offline: true });
    offline.setDefaultTimeout(6000);
    await offline.goto(pathToFileURL(output).href);
    await offline.locator('[data-discount-changes="1"] output').getByText('20%').waitFor();
    await offline.locator('[data-discount-previous]').click();
    await offline.locator('[data-discount-changes="2"] output').getByText('15%').waitFor();
  } finally {
    subscription.dispose();
    await browser.close();
  }
}

async function main() {
  const runStart = Date.now();
  const vsixPath = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_VSIX_PATH;
  assert(existsSync(vsixPath), `VSIX file not found: ${vsixPath}`);

  const randomSuffix = randomBytes(6).toString('hex');
  const extractDir = path.join(os.tmpdir(), `rhm-vsix-e2e-${randomSuffix}`);
  const projectDir = mkdtempSync(path.join(os.tmpdir(), 'rhm-vsix-e2e-project-'));
  const exportDir = mkdtempSync(path.join(os.tmpdir(), 'rhm-vsix-e2e-export-'));
  const storageDir = path.join(extractDir, 'storage');

  const originalLoad = Module._load;
  let ext;
  let activated = false;
  const scenarios = [];
  const isolation = {};

  try {
    // 1. Unpack VSIX into an isolated temp directory.
    const unpackInfo = extractVsixArchive(vsixPath, extractDir);
    assertNoAncestorNodeModules(extractDir);

    // 2. Verify unpacked VSIX isolation.
    const extensionDir = path.join(extractDir, 'extension');
    const extensionCjsPath = path.join(extensionDir, 'dist', 'extension.cjs');
    assert(existsSync(extensionCjsPath), `Missing unpacked entry: ${extensionCjsPath}`);

    const bundledNodeModulesDir = path.join(extensionDir, 'node_modules');
    assert(
      !existsSync(path.join(bundledNodeModulesDir, 'vite')),
      'Isolation violation: unpacked VSIX contains node_modules/vite.',
    );
    assert(
      !existsSync(path.join(bundledNodeModulesDir, '@rhemlet', 'engine')),
      'Isolation violation: unpacked VSIX contains node_modules/@rhemlet/engine.',
    );

    const bundledPackages = existsSync(bundledNodeModulesDir)
      ? readdirSync(bundledNodeModulesDir)
      : [];
    const unexpectedPackages = bundledPackages.filter((entry) => entry !== 'playwright-core');
    assert(
      unexpectedPackages.length === 0,
      `Isolation violation: unexpected packages in extension/node_modules: ${unexpectedPackages.join(', ')}`,
    );
    assert(
      existsSync(path.join(bundledNodeModulesDir, 'playwright-core', 'package.json')),
      'Missing bundled playwright-core package.json in unpacked VSIX.',
    );

    Object.assign(isolation, {
      extractDir,
      extractedFiles: unpackInfo.extractedFiles,
      totalEntries: unpackInfo.totalEntries,
      bundledPackages,
      ancestorNodeModules: false,
    });

    // 3. Hook ONLY 'vscode' in Node Module._load.
    const mock = createMockVscode();
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') {
        return mock.vscodeApi;
      }
      return originalLoad.apply(this, arguments);
    };

    // 4. Load and activate the ACTUAL unpacked extension/dist/extension.cjs.
    ext = require(extensionCjsPath);
    assert(typeof ext.activate === 'function', 'Unpacked extension.cjs does not export activate().');
    assert(typeof ext.deactivate === 'function', 'Unpacked extension.cjs does not export deactivate().');

    const mockContext = {
      extensionPath: extensionDir,
      extensionUri: mock.MockUri.file(extensionDir),
      globalStorageUri: mock.MockUri.file(storageDir),
      subscriptions: [],
    };
    await ext.activate(mockContext);
    activated = true;

    // E2E-1: P1-2 + P2-5 — Preview-State Export with Real Language Service Keys + Mid-Dialog Edit Lock
    await runScenario(
      scenarios,
      'E2E-1',
      'Preview-state export uses real language service keys and locks revision across save dialog',
      async () => {
        resetMessages(mock);
        const docPath = path.join(REPO_ROOT, 'examples', 'structured-samples.rmd');
        const originalSource = readFileSync(docPath, 'utf8');
        const { doc } = openDocInHost(mock, docPath, originalSource);
        const panelStartCount = mock.state.createdPanels.length;

        try {
          await mock.vscodeApi.commands.executeCommand('rhemlet.openPreviewToSide');
          assert(
            mock.state.createdPanels.length === panelStartCount + 1,
            'Expected openPreviewToSide to create a preview panel.',
          );
          const panel = mock.state.createdPanels[mock.state.createdPanels.length - 1];

          panel.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
          await waitFor(
            () => panel.webview.postedMessages.some((m) => m && m.type === 'renderSnapshot'),
            'initial renderSnapshot for structured-samples.rmd',
          );

          const initialSnap = panel.webview.postedMessages.find((m) => m && m.type === 'renderSnapshot');
          assert(
            typeof initialSnap.doc?.configKey === 'string' && initialSnap.doc.configKey.startsWith('100::'),
            `Expected doc.configKey to start with "100::", got: ${JSON.stringify(initialSnap.doc?.configKey)}`,
          );
          assert(
            typeof initialSnap.doc?.hostConfigKey === 'string' && initialSnap.doc.hostConfigKey.startsWith('rhm-'),
            `Expected doc.hostConfigKey to start with "rhm-", got: ${JSON.stringify(initialSnap.doc?.hostConfigKey)}`,
          );

          const expectedDigest = localSourceDigest(originalSource);
          const snapDoc = initialSnap.doc;
          const postSub = panel.webview.onDidPostMessage((msg) => {
            if (msg && msg.type === 'requestStateSnapshot') {
              panel.webview.receiveMessage({
                type: 'stateSnapshot',
                requestId: msg.requestId,
                doc: snapDoc,
                state: {
                  parameters: { threshold: 30 },
                  stateFile: {
                    format: 'rhemlet-state/v1',
                    syntax: 'local-draft-4',
                    sourceDigest: expectedDigest,
                    parameters: { threshold: 30 },
                  },
                },
              });
            }
          });

          const outHtmlPath = path.join(exportDir, 'structured-samples-preview.html');
          const midDialogMarker = 'MID_DIALOG_EDIT_MARKER_SHOULD_NOT_APPEAR';
          let midDialogEdited = false;

          mock.state.onQuickPick = (items) =>
            items.find((item) => item && item.value === 'preview') ?? items[0];
          mock.state.onSaveDialog = async () => {
            midDialogEdited = true;
            doc.setText(`${originalSource}\n\n${midDialogMarker}\n`, doc.version + 1);
            mock.state.events.onDidChange.fire({ document: doc });
            await sleep(80);
            return mock.MockUri.file(outHtmlPath);
          };

          try {
            await mock.vscodeApi.commands.executeCommand('rhemlet.exportInteractiveHtml');
          } finally {
            postSub.dispose();
          }

          assert(midDialogEdited, 'Expected showSaveDialog hook to simulate a mid-dialog edit.');
          assert(
            mock.state.errorMessages.length === 0,
            `Unexpected export errors: ${mock.state.errorMessages.join(' | ')}`,
          );
          assert(existsSync(outHtmlPath), `Expected exported HTML file at ${outHtmlPath}`);

          const html = readFileSync(outHtmlPath, 'utf8');
          assert(
            html.includes('Mean: 30'),
            'Expected exported HTML to reflect preview snapshot threshold=30 ("Mean: 30").',
          );
          assert(
            !html.includes(midDialogMarker),
            'Expected exported HTML to use the locked revision source, NOT the mid-dialog edit.',
          );

          panel.dispose();
          return {
            configKey: initialSnap.doc.configKey,
            hostConfigKey: initialSnap.doc.hostConfigKey,
            outputBytes: statSync(outHtmlPath).size,
            midDialogEdited,
          };
        } finally {
          closeDocInHost(mock, doc);
        }
      },
    );

    // E2E-2: P1-1 + P2-4 — V-Project Load from Unpacked VSIX + Immediate Diagnostic & Preview Refresh
    await runScenario(
      scenarios,
      'E2E-2',
      'V-Project loads from unpacked VSIX and refreshes diagnostics and preview immediately',
      async () => {
        resetMessages(mock);
        populateTrustedProjectFixture(projectDir);

        const folder = {
          name: 'e2e-project',
          uri: mock.MockUri.file(projectDir),
          index: 0,
        };
        mock.state.isTrusted = true;
        mock.state.workspaceFolders = [folder];
        mock.state.events.onDidFolders.fire({ added: [folder], removed: [] });

        const docPath = path.join(projectDir, 'quote.rmd');
        const source = [
          '<theme name="sci-fi" />',
          '',
          '# Quote Builder',
          '',
          '<discount-selector bind="rate" label="VIP Discount" state-key="vip" initial="15" />',
          '',
          'Selected rate: {{ rate }}%',
          '',
        ].join('\n');
        writeFileSync(docPath, source, 'utf8');

        const { doc } = openDocInHost(mock, docPath, source);
        const docUriKey = doc.uri.toString();
        const panelStartCount = mock.state.createdPanels.length;

        try {
          await waitFor(
            () => (mock.state.diagnosticsMap.get(docUriKey) ?? []).some((d) => d.code === 'local.component.unknown'),
            'local.component.unknown diagnostic before enabling project extensions',
          );

          await mock.vscodeApi.commands.executeCommand('rhemlet.openPreviewToSide');
          assert(
            mock.state.createdPanels.length === panelStartCount + 1,
            'Expected openPreviewToSide to create a preview panel for E2E-2.',
          );
          const panel = mock.state.createdPanels[mock.state.createdPanels.length - 1];
          panel.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
          await waitFor(
            () => panel.webview.postedMessages.some((m) => m && m.type === 'renderSnapshot'),
            'initial renderSnapshot before enabling project extensions',
          );

          const initialSnap = panel.webview.postedMessages.find((m) => m && m.type === 'renderSnapshot');
          const initialHostConfigKey = initialSnap.doc?.hostConfigKey;
          const messagesBeforeEnable = panel.webview.postedMessages.length;

          // Simulate real VS Code webview reload sending `ready` after `webview.html` is updated.
          panel.webview.autoReadyOnHtmlReload = true;

          await mock.vscodeApi.commands.executeCommand('rhemlet.enableProjectExtensions');

          const allLogs = [
            ...mock.state.errorMessages,
            ...mock.state.warningMessages,
            ...mock.state.outputLines,
          ].join('\n');
          assert(
            !/cannot find package ['"]vite['"]/i.test(allLogs),
            `Unexpected Vite resolution failure:\n${allLogs}`,
          );
          assert(
            mock.state.errorMessages.length === 0,
            `Unexpected errors enabling project extensions: ${mock.state.errorMessages.join(' | ')}`,
          );

          await waitFor(
            () => !(mock.state.diagnosticsMap.get(docUriKey) ?? []).some((d) => d.code === 'local.component.unknown'),
            'local.component.unknown diagnostic to clear immediately without source edit',
            20_000,
          );

          await waitFor(
            () =>
              panel.webview.postedMessages
                .slice(messagesBeforeEnable)
                .some(
                  (m) =>
                    m &&
                    m.type === 'renderSnapshot' &&
                    m.doc?.hostConfigKey &&
                    m.doc.hostConfigKey !== initialHostConfigKey,
                ),
            'refreshed renderSnapshot with new hostConfigKey after enabling project extensions',
            20_000,
          );

          const refreshedSnap = panel.webview.postedMessages
            .slice(messagesBeforeEnable)
            .find(
              (m) =>
                m &&
                m.type === 'renderSnapshot' &&
                m.doc?.hostConfigKey &&
                m.doc.hostConfigKey !== initialHostConfigKey,
            );
          const scriptTagMatch = panel.webview.html.match(
            /<script\s+nonce="[A-Za-z0-9_-]+"\s+src="[^"]*project-host-[^"]*\.js"><\/script>/,
          );
          assert(
            scriptTagMatch !== null,
            `Expected preview webview HTML to contain nonce-gated project-host-*.js script tag. HTML was:\n${panel.webview.html}`,
          );

          await verifyDiscountExport({ extensionDir, exportDir, mock, panel, doc, source });
          panel.dispose();
          return {
            restoredDiscountHistory: true,
            discountFixtureDir: DISCOUNT_FIXTURE_DIR,
            scifiThemeDir: SCIFI_THEME_DIR,
            initialHostConfigKey,
            refreshedHostConfigKey: refreshedSnap.doc.hostConfigKey,
            remainingDiagnostics: (mock.state.diagnosticsMap.get(docUriKey) ?? []).length,
            projectScriptTag: scriptTagMatch[0],
          };
        } finally {
          closeDocInHost(mock, doc);
          mock.state.workspaceFolders = [];
          mock.state.events.onDidFolders.fire({ added: [], removed: [folder] });
        }
      },
    );

    // E2E-3: P1-3 — PDF Probe & Export from Unpacked VSIX
    await runScenario(
      scenarios,
      'E2E-3',
      'PDF probe and export succeeds using bundled playwright-core and detected Chromium',
      async () => {
        resetMessages(mock);
        mock.state.isTrusted = true;
        const docPath = path.join(REPO_ROOT, 'examples', 'slider-formula.rmd');
        const source = readFileSync(docPath, 'utf8');
        const pdfOutPath = path.join(exportDir, 'slider-formula-e2e.pdf');
        const { doc } = openDocInHost(mock, docPath, source);

        try {
          mock.state.onQuickPick = (items) =>
            items.find((item) => item && item.value === 'initial') ?? items[0];
          mock.state.onSaveDialog = () => mock.MockUri.file(pdfOutPath);

          await mock.vscodeApi.commands.executeCommand('rhemlet.exportPdf');

          assert(
            mock.state.errorMessages.length === 0,
            `PDF export reported error(s): ${mock.state.errorMessages.join(' | ')}`,
          );
          assert(existsSync(pdfOutPath), `Expected PDF output file at ${pdfOutPath}`);

          const pdfBytes = readFileSync(pdfOutPath);
          assert(pdfBytes.byteLength > 1000, `Expected PDF > 1000 bytes, got ${pdfBytes.byteLength}`);
          const magic = pdfBytes.subarray(0, 5).toString('ascii');
          assert(magic === '%PDF-', `Expected PDF magic bytes "%PDF-", got ${JSON.stringify(magic)}`);

          return {
            outputBytes: pdfBytes.byteLength,
            magic,
          };
        } finally {
          closeDocInHost(mock, doc);
        }
      },
    );

    // E2E-4: P2-6 — Unified 3-State Preview Consistency
    await runScenario(
      scenarios,
      'E2E-4',
      'Unfinished panels stay visible across edits and reopen with warning diagnostics',
      async () => {
        resetMessages(mock);
        const brokenSource = '<panel title="Broken">\nHello';
        const fixedSource = '<panel title="Broken">\nHello\n</panel>';
        const docPath = path.join(exportDir, 'three-state.rmd');
        writeFileSync(docPath, brokenSource, 'utf8');

        const { doc } = openDocInHost(mock, docPath, brokenSource);
        const panelStartCount = mock.state.createdPanels.length;
        const observed = [];

        try {
          await mock.vscodeApi.commands.executeCommand('rhemlet.openPreviewToSide');
          assert(
            mock.state.createdPanels.length === panelStartCount + 1,
            'Expected openPreviewToSide to create a preview panel for E2E-4.',
          );
          const panel1 = mock.state.createdPanels[mock.state.createdPanels.length - 1];
          panel1.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });

          await waitFor(
            () => panel1.webview.postedMessages.some((m) => m && m.type === 'renderSnapshot'),
            'initial tolerant renderSnapshot',
          );
          const snap1 = panel1.webview.postedMessages.find((m) => m && m.type === 'renderSnapshot');
          observed.push(snap1.renderState);
          assert(
            snap1.renderState === 'normal' && snap1.diagnostics?.some(d => d.code === 'local.recovery.unclosed' && d.severity === 'warning'),
            `Expected a normal preview with an unclosed panel warning, got ${JSON.stringify(snap1.renderState)}`,
          );

          const beforeFix = panel1.webview.postedMessages.length;
          doc.setText(fixedSource, 2);
          mock.state.events.onDidChange.fire({ document: doc });
          await waitFor(
            () =>
              panel1.webview.postedMessages
                .slice(beforeFix)
                .some((m) => m && m.type === 'renderSnapshot' && m.doc?.revision === 2),
            'normal renderSnapshot after closing </panel>',
          );
          const snap2 = panel1.webview.postedMessages
            .slice(beforeFix)
            .find((m) => m && m.type === 'renderSnapshot' && m.doc?.revision === 2);
          observed.push(snap2.renderState);
          assert(
            snap2.renderState === 'normal',
            `Expected fixed preview renderState to be "normal", got ${JSON.stringify(snap2.renderState)}`,
          );

          const beforeBreakAgain = panel1.webview.postedMessages.length;
          doc.setText(brokenSource, 3);
          mock.state.events.onDidChange.fire({ document: doc });
          await waitFor(
            () =>
              panel1.webview.postedMessages
                .slice(beforeBreakAgain)
                .some((m) => m && m.type === 'renderSnapshot' && m.doc?.revision === 3),
            'current renderSnapshot after removing </panel>',
          );
          const snap3 = panel1.webview.postedMessages
            .slice(beforeBreakAgain)
            .find((m) => m && m.type === 'renderSnapshot' && m.doc?.revision === 3);
          observed.push(snap3.renderState);
          assert(
            snap3.renderState === 'normal' && snap3.compiled?.source === brokenSource,
            `Expected the latest unfinished panel in the preview, got ${JSON.stringify(snap3.renderState)}`,
          );

          // Reopen the same unfinished panel.
          const countBeforeReopen = mock.state.createdPanels.length;
          panel1.dispose();
          await mock.vscodeApi.commands.executeCommand('rhemlet.openPreviewToSide');
          assert(
            mock.state.createdPanels.length === countBeforeReopen + 1,
            'Expected reopened preview to create a new panel.',
          );
          const panel2 = mock.state.createdPanels[mock.state.createdPanels.length - 1];
          panel2.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
          await waitFor(
            () => panel2.webview.postedMessages.some((m) => m && m.type === 'renderSnapshot'),
            'normal renderSnapshot after closing and reopening preview',
          );
          const snap4 = panel2.webview.postedMessages.find((m) => m && m.type === 'renderSnapshot');
          observed.push(snap4.renderState);
          assert(
            snap4.renderState === 'normal',
            `Expected reopened preview renderState to be "normal", got ${JSON.stringify(snap4.renderState)}`,
          );

          panel2.dispose();
          return { observed };
        } finally {
          closeDocInHost(mock, doc);
        }
      },
    );

    // E2E-CUSTOM: customEditors contribution + registerCustomEditorProvider live preview & export
    await runScenario(
      scenarios,
      'E2E-CUSTOM',
      'Custom editor renders live preview from unpacked VSIX and exports preview state without active text editor',
      async () => {
        resetMessages(mock);
        const manifest = JSON.parse(
          readFileSync(path.join(extensionDir, 'package.json'), 'utf8'),
        );
        const manifestCustom = manifest.contributes?.customEditors?.find(
          (entry) => entry.viewType === 'rhemlet.editor',
        );
        assert(manifestCustom, 'Unpacked VSIX package.json is missing customEditors entry rhemlet.editor.');
        assert(manifestCustom.priority === 'option', 'customEditors entry must use priority "option".');
        assert(
          manifestCustom.selector?.some((s) => s.filenamePattern === '*.rmd'),
          'customEditors entry must match *.rmd.',
        );

        const registration = mock.state.customEditorProviders.get('rhemlet.editor');
        assert(registration, 'Extension did not register custom editor provider for rhemlet.editor.');

        const docPath = path.join(REPO_ROOT, 'examples', 'structured-samples.rmd');
        const originalSource = readFileSync(docPath, 'utf8');
        const { doc } = openDocInHost(mock, docPath, originalSource);
        mock.state.activeTextEditor = undefined;
        mock.state.visibleTextEditors = [];
        mock.state.activeTabInput = { viewType: 'rhemlet.editor', uri: doc.uri };
        mock.state.events.onDidChangeTabs.fire({});

        const panel = mock.vscodeApi.window.createWebviewPanel(
          'rhemlet.editor',
          'structured-samples.rmd',
          1,
          { enableScripts: true },
        );

        try {
          await registration.provider.resolveCustomTextEditor(doc, panel, {
            isCancellationRequested: false,
          });
          assert(
            panel.webview.html.includes('Content-Security-Policy') &&
              panel.webview.html.includes('preview.js'),
            'Custom editor webview HTML must include strict CSP and preview.js.',
          );

          panel.webview.receiveMessage({ type: 'ready', protocolVersion: 1 });
          await waitFor(
            () => panel.webview.postedMessages.some((m) => m && m.type === 'renderSnapshot'),
            'initial renderSnapshot inside custom editor',
          );
          await waitFor(
            () => mock.state.contextValues.get('rhemlet.customEditorActive') === true,
            'rhemlet.customEditorActive context key to become true',
          );

          const liveSource = `${originalSource}\n`;
          doc.setText(liveSource, doc.version + 1);
          mock.state.events.onDidChange.fire({ document: doc });
          await waitFor(
            () =>
              panel.webview.postedMessages.some(
                (m) => m && m.type === 'renderSnapshot' && m.doc?.revision === doc.version,
              ),
            'custom editor to receive updated renderSnapshot after edit',
          );
          const latestSnap = [...panel.webview.postedMessages]
            .reverse()
            .find((m) => m && m.type === 'renderSnapshot');
          const expectedDigest = localSourceDigest(liveSource);

          const postSub = panel.webview.onDidPostMessage((msg) => {
            if (msg && msg.type === 'requestStateSnapshot') {
              panel.webview.receiveMessage({
                type: 'stateSnapshot',
                requestId: msg.requestId,
                doc: latestSnap.doc,
                state: {
                  parameters: { threshold: 30 },
                  stateFile: {
                    format: 'rhemlet-state/v1',
                    syntax: 'local-draft-4',
                    sourceDigest: expectedDigest,
                    parameters: { threshold: 30 },
                  },
                },
              });
            }
          });

          const outHtmlPath = path.join(exportDir, 'custom-editor-preview.html');
          mock.state.onQuickPick = (items) =>
            items.find((item) => item && item.value === 'preview') ?? items[0];
          mock.state.onSaveDialog = async () => mock.MockUri.file(outHtmlPath);

          try {
            await mock.vscodeApi.commands.executeCommand('rhemlet.exportInteractiveHtml');
          } finally {
            postSub.dispose();
          }

          assert(mock.state.activeTextEditor === undefined, 'Custom editor export must work without activeTextEditor.');
          assert(
            mock.state.errorMessages.length === 0,
            `Unexpected custom editor export errors: ${mock.state.errorMessages.join(' | ')}`,
          );
          const html = readFileSync(outHtmlPath, 'utf8');
          assert(html.includes('Mean: 30'), 'Custom editor export must use preview threshold=30.');

          panel.dispose();
          return { renderRevision: latestSnap.doc.revision, outputBytes: statSync(outHtmlPath).size };
        } finally {
          if (!panel.disposed) panel.dispose();
          mock.state.activeTabInput = undefined;
          mock.state.events.onDidChangeTabs.fire({});
          closeDocInHost(mock, doc);
        }
      },
    );
  } finally {
    // E2E-5: Teardown
    const teardownStart = Date.now();
    let teardownError;
    try {
      if (activated && ext?.deactivate) {
        await ext.deactivate();
      }
    } catch (error) {
      teardownError = error instanceof Error ? error.stack || error.message : String(error);
    } finally {
      Module._load = originalLoad;
      for (const dir of [extractDir, projectDir, exportDir]) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of isolated temp dirs.
        }
      }
    }

    const teardownDurationMs = Date.now() - teardownStart;
    if (teardownError) {
      scenarios.push({
        id: 'E2E-5',
        name: 'Teardown deactivates extension and removes temporary directories',
        status: 'fail',
        durationMs: teardownDurationMs,
        error: teardownError,
      });
      process.stderr.write(`FAIL E2E-5 (${teardownDurationMs}ms): Teardown\n  ${teardownError}\n`);
    } else {
      scenarios.push({
        id: 'E2E-5',
        name: 'Teardown deactivates extension and removes temporary directories',
        status: 'pass',
        durationMs: teardownDurationMs,
        details: { cleanedTempDirs: [extractDir, projectDir, exportDir] },
      });
      process.stdout.write(`PASS E2E-5 (${teardownDurationMs}ms): Teardown\n`);
    }

    const passed = scenarios.length > 0 && scenarios.every((s) => s.status === 'pass');
    const report = {
      vsixPath,
      timestamp: new Date().toISOString(),
      durationMs: Date.now() - runStart,
      passed,
      isolation,
      scenarios,
    };
    mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    process.stdout.write(`Report written to ${REPORT_PATH}\n`);
    process.exitCode = passed ? 0 : 1;
  }
}

main().catch((error) => {
  process.stderr.write(`FATAL: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  process.exitCode = 1;
});
