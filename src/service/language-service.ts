/**
 * Editor-agnostic Rhemlet language service.
 *
 * Contains zero `vscode` or Node runtime imports so the same service can power
 * the VS Code extension host, standalone tests, or a future LSP server.
 */

import {
  createLocalAuthoringLookup,
  localDefinitionAt,
  localDocumentSymbols,
  localPrepareRenameAt,
  localQuickFixForDiagnostic,
  localReferencesAt,
  localSignatureAt,
  type AuthorAnalysis,
  type AuthorCompletionWithFunctions,
  type AuthorQuickFix,
  type AuthorSignatureHelp,
  type Diagnostic,
  type LocalCompileOptions,
  type LocalDocumentSymbol,
  type LocalSymbolLocation,
  type LocalSymbolReference,
} from '@rhemlet/engine/authoring';

export type LocalDocument = NonNullable<Parameters<typeof localDocumentSymbols>[1]>;
import { localCompileOptionsKey } from '@rhemlet/engine/compiler/session';
import { defaultPreset } from '@rhemlet/engine/presets/default';
import { createLocalConfig } from '@rhemlet/engine/sdk';
import { DEFAULT_COMPILE_OPTIONS } from '../core/compile-options';
import type { UnifiedDiagnostic } from '../core/diagnostics';

export const DEFAULT_HOST_CONFIG_KEY: string = createLocalConfig({ presets: [defaultPreset] }).key;
import { buildLineIndex, positionAt, type SourceRange } from '../core/position';
import {
  isCurrentOrNewerRevision,
  type DatasetImportFormat,
  type DocumentIdentity,
  type PreviewLocale,
  type ProtocolError,
  type WorkerRuntimeOptions,
} from '../core/protocol';
import type {
  ExtendedWorkerRuntimeOptions,
  LocalConfig,
  WorkerAnalyzeStats,
  WorkerImportDatasetPayload,
  WorkerRenamePayload,
} from '../worker/analysis-worker';
import type { AnalysisTransport } from './worker-client';

export type NormalizedDiagnostic = UnifiedDiagnostic;

export interface RhemletLanguageServiceOptions {
  readonly transport: AnalysisTransport;
  readonly defaultRuntimeOptions?: WorkerRuntimeOptions;
  readonly defaultLocale?: PreviewLocale;
}

export interface DocumentAnalysisOutcome {
  readonly accepted: boolean;
  readonly stale?: boolean;
  readonly cancelled?: boolean;
  readonly error?: ProtocolError;
  readonly doc: DocumentIdentity;
  readonly document?: LocalDocument;
  readonly analysis?: AuthorAnalysis;
  readonly diagnostics: readonly NormalizedDiagnostic[];
  readonly stats?: WorkerAnalyzeStats;
  readonly timingMs?: number;
}

export interface HoverResult {
  readonly kind: 'tag' | 'attribute' | 'binding' | 'macro' | 'function';
  readonly name: string;
  readonly title?: string;
  readonly contents: string;
  readonly detail?: string;
  readonly range: SourceRange;
}

export interface QuickFixEntry {
  readonly title: string;
  readonly diagnostic: NormalizedDiagnostic;
  readonly fix: AuthorQuickFix;
}

export interface DatasetImportOptions {
  readonly name?: string;
  readonly key?: string;
  readonly types?: string;
}

export interface OpenDocumentSnapshot {
  readonly doc: DocumentIdentity;
  readonly workspaceRoot?: string;
  readonly source: string;
  readonly document?: LocalDocument;
  readonly analysis?: AuthorAnalysis;
  readonly diagnostics: readonly NormalizedDiagnostic[];
  readonly stats?: WorkerAnalyzeStats;
}

interface WorkspaceConfigEntry {
  readonly root: string;
  readonly config?: LocalConfig;
  readonly compileOptions: LocalCompileOptions;
  readonly configKey: string;
  readonly hostConfigKey: string;
}

interface OpenDocumentState {
  readonly uri: string;
  readonly openInstanceId: string;
  revision: number;
  workspaceRoot?: string;
  configKey: string;
  hostConfigKey: string;
  source: string;
  document?: LocalDocument;
  analysis?: AuthorAnalysis;
  diagnostics: readonly NormalizedDiagnostic[];
  rawDiagnostics: readonly Diagnostic[];
  stats?: WorkerAnalyzeStats;
  runtimeOptions?: WorkerRuntimeOptions;
}

function normalizeRoot(input: string): string {
  let value = input.replace(/\\/g, '/');
  while (value.length > 1 && value.endsWith('/')) {
    value = value.slice(0, -1);
  }
  return value;
}

function normalizeUriForMatch(uri: string): string {
  let value = uri.replace(/\\/g, '/');
  if (value.startsWith('file:///')) {
    try {
      value = decodeURIComponent(value.slice('file:///'.length));
    } catch {
      value = value.slice('file:///'.length);
    }
  } else if (value.startsWith('file://')) {
    try {
      value = decodeURIComponent(value.slice('file://'.length));
    } catch {
      value = value.slice('file://'.length);
    }
  }
  return value;
}

function isWithinRoot(uri: string, normalizedRoot: string): boolean {
  const normalizedUri = normalizeUriForMatch(uri);
  const candidate =
    /^[a-zA-Z]:\//.test(normalizedRoot) && /^[a-zA-Z]:\//.test(normalizedUri)
      ? { u: normalizedUri.toLowerCase(), r: normalizedRoot.toLowerCase() }
      : { u: normalizedUri, r: normalizedRoot };

  return candidate.u === candidate.r || candidate.u.startsWith(`${candidate.r}/`);
}

function offsetInRange(offset: number, range: SourceRange): boolean {
  return offset >= range.start && offset <= range.end;
}

function rangesOverlap(a: SourceRange, bStart: number, bEnd: number): boolean {
  const start = Math.min(bStart, bEnd);
  const end = Math.max(bStart, bEnd);
  if (start === end) {
    return start >= a.start && start <= a.end;
  }
  return a.start <= end && a.end >= start;
}

function quickFixTitle(kind: AuthorQuickFix['kind'], text: string): string {
  switch (kind) {
    case 'rename-attribute':
      return `Rename attribute to "${text}"`;
    case 'insert-argument':
      return `Insert argument "${text}"`;
    case 'remove-argument':
      return 'Remove extra argument';
    case 'unquote-number':
      return `Unquote number (${text})`;
  }
}

function computeConfigKey(config: LocalConfig | undefined, compileOptions: LocalCompileOptions): string {
  const merged: LocalCompileOptions = {
    ...compileOptions,
    ...(config !== undefined ? { config, hostComponents: undefined } : {}),
  };
  try {
    return localCompileOptionsKey(merged);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `invalid-config:${message}`;
  }
}

function toEngineDiagnostic(diag: NormalizedDiagnostic, source: string): Diagnostic {
  const lineIndex = buildLineIndex(source);
  const pos = positionAt(lineIndex, diag.range.start);
  return {
    code: diag.code,
    message: diag.message,
    severity: diag.severity,
    range: diag.range,
    line: pos.line + 1,
    column: pos.character + 1,
    ...(diag.relatedInformation.length > 0
      ? {
          relatedRanges: diag.relatedInformation.map((item) => ({
            role: item.role,
            range: item.range,
          })),
        }
      : {}),
    ...(diag.phase ? { phase: diag.phase as Diagnostic['phase'] } : {}),
    ...(diag.recoverable === undefined ? {} : { recoverable: diag.recoverable }),
    ...(diag.messageKey ? { messageKey: diag.messageKey } : {}),
  };
}

export class RhemletLanguageService {
  private readonly transport: AnalysisTransport;
  private defaultRuntimeOptions: WorkerRuntimeOptions;
  private readonly defaultLocale: PreviewLocale;

  private readonly documents = new Map<string, OpenDocumentState>();
  private readonly workspaceConfigs = new Map<string, WorkspaceConfigEntry>();
  private readonly defaultConfigKey: string;
  private openSeq = 0;

  constructor(options: RhemletLanguageServiceOptions) {
    this.transport = options.transport;
    this.defaultRuntimeOptions = { ...(options.defaultRuntimeOptions ?? {}) };
    this.defaultLocale = options.defaultLocale ?? 'en';
    this.defaultConfigKey = computeConfigKey(undefined, DEFAULT_COMPILE_OPTIONS);
  }

  setDefaultRuntimeOptions(options: WorkerRuntimeOptions): void {
    this.defaultRuntimeOptions = { ...options };
  }

  private nextOpenInstanceId(): string {
    this.openSeq += 1;
    return `open-${this.openSeq}`;
  }

  private resolveWorkspaceConfig(
    uri: string,
    explicitRoot?: string,
  ): WorkspaceConfigEntry | undefined {
    if (explicitRoot !== undefined) {
      const normalized = normalizeRoot(explicitRoot);
      return this.workspaceConfigs.get(normalized);
    }

    let best: WorkspaceConfigEntry | undefined;
    for (const entry of this.workspaceConfigs.values()) {
      if (isWithinRoot(uri, entry.root)) {
        if (!best || entry.root.length > best.root.length) {
          best = entry;
        }
      }
    }
    return best;
  }

  private resolveConfigKey(uri: string, explicitRoot?: string): string {
    return this.resolveWorkspaceConfig(uri, explicitRoot)?.configKey ?? this.defaultConfigKey;
  }

  private resolveHostConfigKey(uri: string, explicitRoot?: string): string {
    return this.resolveWorkspaceConfig(uri, explicitRoot)?.hostConfigKey ?? DEFAULT_HOST_CONFIG_KEY;
  }

  private buildRuntimeOptions(
    uri: string,
    explicitRoot?: string,
    override?: WorkerRuntimeOptions,
  ): ExtendedWorkerRuntimeOptions {
    const ws = this.resolveWorkspaceConfig(uri, explicitRoot);
    return {
      ...this.defaultRuntimeOptions,
      ...(override ?? {}),
      ...(ws?.config !== undefined ? { config: ws.config } : {}),
      compileOptions: ws?.compileOptions ?? DEFAULT_COMPILE_OPTIONS,
    };
  }

  private toIdentity(state: OpenDocumentState): DocumentIdentity {
    return {
      uri: state.uri,
      openInstanceId: state.openInstanceId,
      revision: state.revision,
      configKey: state.configKey,
      hostConfigKey: state.hostConfigKey,
    };
  }

  private async runAnalysis(
    state: OpenDocumentState,
    options?: WorkerRuntimeOptions,
  ): Promise<DocumentAnalysisOutcome> {
    const doc = this.toIdentity(state);
    const runtimeOptions = this.buildRuntimeOptions(
      state.uri,
      state.workspaceRoot,
      options ?? state.runtimeOptions,
    );
    const response = await this.transport.analyze({
      doc,
      source: state.source,
      options: runtimeOptions,
      strict: false,
    });

    const current = this.documents.get(state.uri);
    if (!current || !isCurrentOrNewerRevision(this.toIdentity(current), doc)) {
      return {
        accepted: false,
        stale: true,
        doc,
        diagnostics: current?.diagnostics ?? [],
      };
    }

    if (!response.ok) {
      if (response.cancelled) {
        return {
          accepted: false,
          cancelled: true,
          doc,
          diagnostics: current.diagnostics,
        };
      }
      return {
        accepted: false,
        error: response.error,
        doc,
        diagnostics: current.diagnostics,
      };
    }

    const responseDoc = response.doc ?? doc;
    if (!isCurrentOrNewerRevision(this.toIdentity(current), responseDoc)) {
      return {
        accepted: false,
        stale: true,
        doc: responseDoc,
        diagnostics: current.diagnostics,
      };
    }

    current.document = response.payload.document;
    current.analysis = response.payload.analysis;
    current.diagnostics = response.payload.diagnostics;
    current.rawDiagnostics = response.payload.rawDiagnostics ?? [];
    current.stats = response.payload.stats;

    return {
      accepted: true,
      doc: responseDoc,
      document: response.payload.document,
      analysis: response.payload.analysis,
      diagnostics: response.payload.diagnostics,
      stats: response.payload.stats,
      timingMs: response.payload.timingMs,
    };
  }

  async openDocument(
    uri: string,
    source: string,
    revision: number,
    workspaceRoot?: string,
    options?: WorkerRuntimeOptions,
  ): Promise<DocumentAnalysisOutcome> {
    const previous = this.documents.get(uri);
    if (previous) {
      this.transport.cancelDocument(previous.uri, previous.openInstanceId);
      void this.transport.disposeDocument(previous.uri, previous.openInstanceId);
    }

    const normalizedRoot = workspaceRoot === undefined ? undefined : normalizeRoot(workspaceRoot);
    const state: OpenDocumentState = {
      uri,
      openInstanceId: this.nextOpenInstanceId(),
      revision,
      workspaceRoot: normalizedRoot,
      configKey: this.resolveConfigKey(uri, normalizedRoot),
      hostConfigKey: this.resolveHostConfigKey(uri, normalizedRoot),
      source,
      diagnostics: [],
      rawDiagnostics: [],
      runtimeOptions: options,
    };
    this.documents.set(uri, state);
    return this.runAnalysis(state, options);
  }

  async updateDocument(
    uri: string,
    source: string,
    revision: number,
    workspaceRoot?: string,
    options?: WorkerRuntimeOptions,
  ): Promise<DocumentAnalysisOutcome> {
    const existing = this.documents.get(uri);
    if (!existing) {
      return this.openDocument(uri, source, revision, workspaceRoot, options);
    }

    if (revision < existing.revision) {
      return {
        accepted: false,
        stale: true,
        doc: this.toIdentity(existing),
        diagnostics: existing.diagnostics,
      };
    }

    if (workspaceRoot !== undefined) {
      existing.workspaceRoot = normalizeRoot(workspaceRoot);
    }
    const nextConfigKey = this.resolveConfigKey(uri, existing.workspaceRoot);
    const nextHostConfigKey = this.resolveHostConfigKey(uri, existing.workspaceRoot);
    existing.configKey = nextConfigKey;
    existing.hostConfigKey = nextHostConfigKey;
    existing.revision = revision;
    existing.source = source;
    if (options !== undefined) {
      existing.runtimeOptions = options;
    }

    return this.runAnalysis(existing, options);
  }

  async closeDocument(uri: string): Promise<void> {
    const existing = this.documents.get(uri);
    if (!existing) return;
    this.documents.delete(uri);
    this.transport.cancelDocument(existing.uri, existing.openInstanceId);
    await this.transport.disposeDocument(existing.uri, existing.openInstanceId);
  }

  async setWorkspaceConfig(
    workspaceRoot: string,
    config: LocalConfig | undefined,
    compileOptions?: LocalCompileOptions,
  ): Promise<DocumentAnalysisOutcome[]> {
    const root = normalizeRoot(workspaceRoot);
    const previous = this.workspaceConfigs.get(root);

    if (config === undefined && compileOptions === undefined) {
      this.workspaceConfigs.delete(root);
      if (previous) {
        await this.transport.setConfig(previous.configKey, undefined, undefined);
      }
    } else {
      const effectiveOptions = { ...DEFAULT_COMPILE_OPTIONS, ...compileOptions };
      const configKey = computeConfigKey(config, effectiveOptions);
      const hostConfigKey = config !== undefined ? config.key : DEFAULT_HOST_CONFIG_KEY;
      if (previous && previous.configKey !== configKey) {
        await this.transport.setConfig(previous.configKey, undefined, undefined);
      }
      this.workspaceConfigs.set(root, {
        root,
        config,
        compileOptions: effectiveOptions,
        configKey,
        hostConfigKey,
      });
      await this.transport.setConfig(configKey, config, effectiveOptions);
    }

    const affected: OpenDocumentState[] = [];
    for (const state of this.documents.values()) {
      const matchesRoot =
        state.workspaceRoot !== undefined
          ? state.workspaceRoot === root
          : isWithinRoot(state.uri, root);
      if (!matchesRoot) continue;
      const nextConfigKey = this.resolveConfigKey(state.uri, state.workspaceRoot);
      const nextHostConfigKey = this.resolveHostConfigKey(state.uri, state.workspaceRoot);
      if (state.configKey !== nextConfigKey || state.hostConfigKey !== nextHostConfigKey) {
        this.transport.cancelDocument(state.uri, state.openInstanceId);
        await this.transport.disposeDocument(state.uri, state.openInstanceId);
        state.configKey = nextConfigKey;
        state.hostConfigKey = nextHostConfigKey;
        state.analysis = undefined;
        state.document = undefined;
        affected.push(state);
      }
    }

    return Promise.all(affected.map((state) => this.runAnalysis(state)));
  }

  getDocument(uri: string): OpenDocumentSnapshot | undefined {
    const state = this.documents.get(uri);
    if (!state) return undefined;
    return {
      doc: this.toIdentity(state),
      ...(state.workspaceRoot === undefined ? {} : { workspaceRoot: state.workspaceRoot }),
      source: state.source,
      ...(state.document === undefined ? {} : { document: state.document }),
      ...(state.analysis === undefined ? {} : { analysis: state.analysis }),
      diagnostics: state.diagnostics,
      ...(state.stats === undefined ? {} : { stats: state.stats }),
    };
  }

  async getCompletions(
    uri: string,
    source: string,
    revision: number,
    offset: number,
    workspaceRoot?: string,
    options?: WorkerRuntimeOptions,
  ): Promise<readonly AuthorCompletionWithFunctions[]> {
    const existing = this.documents.get(uri);
    const normalizedRoot =
      workspaceRoot !== undefined ? normalizeRoot(workspaceRoot) : existing?.workspaceRoot;
    const doc: DocumentIdentity = existing
      ? {
          uri: existing.uri,
          openInstanceId: existing.openInstanceId,
          revision,
          configKey: this.resolveConfigKey(uri, normalizedRoot),
          hostConfigKey: this.resolveHostConfigKey(uri, normalizedRoot),
        }
      : {
          uri,
          openInstanceId: `transient-${++this.openSeq}`,
          revision,
          configKey: this.resolveConfigKey(uri, normalizedRoot),
          hostConfigKey: this.resolveHostConfigKey(uri, normalizedRoot),
        };

    const runtimeOptions = this.buildRuntimeOptions(uri, normalizedRoot, options ?? existing?.runtimeOptions);
    const response = await this.transport.complete({
      doc,
      source,
      cursorOffset: Math.max(0, Math.min(offset, source.length)),
      includeFunctions: true,
      options: runtimeOptions,
    });
    if (!response.ok) return [];
    return response.payload.items;
  }

  getHover(uri: string, offset: number, locale?: PreviewLocale): HoverResult | undefined {
    const state = this.documents.get(uri);
    if (!state?.analysis) return undefined;
    const analysis = state.analysis;
    const effectiveLocale = locale ?? state.runtimeOptions?.locale ?? this.defaultLocale;

    // 1. Host-declared function call hover.
    for (const fn of analysis.functions ?? []) {
      for (const call of fn.calls) {
        if (offsetInRange(offset, call.nameRange)) {
          return {
            kind: 'function',
            name: fn.name,
            contents: fn.signature,
            detail: `Host function (v${fn.version})`,
            range: call.nameRange,
          };
        }
      }
    }

    // 2. Macro definition / call hover.
    for (const macro of analysis.macros ?? []) {
      if (macro.nameRange && offsetInRange(offset, macro.nameRange)) {
        const params = macro.params.length > 0 ? `(${macro.params.join(', ')})` : '()';
        const outputs = macro.outputs.length > 0 ? ` -> ${macro.outputs.join(', ')}` : '';
        return {
          kind: 'macro',
          name: macro.name,
          contents: `macro ${macro.name}${params}${outputs}`,
          range: macro.nameRange,
        };
      }
      for (const useRange of macro.uses ?? []) {
        if (offsetInRange(offset, useRange)) {
          const params = macro.params.length > 0 ? `(${macro.params.join(', ')})` : '()';
          return {
            kind: 'macro',
            name: macro.name,
            contents: `macro ${macro.name}${params}`,
            range: useRange,
          };
        }
      }
    }

    // 3. Binding declaration / reference hover.
    for (const binding of analysis.bindings) {
      const hitRange =
        binding.declarations.find((r) => offsetInRange(offset, r)) ??
        binding.references.find((r) => offsetInRange(offset, r));
      if (hitRange) {
        const kindLabel = binding.declaredKind ? `: ${binding.declaredKind}` : '';
        return {
          kind: 'binding',
          name: binding.name,
          contents: `${binding.name}${kindLabel}`,
          detail: `${binding.declarations.length} declaration(s), ${binding.references.length} reference(s)`,
          range: hitRange,
        };
      }
    }

    // 4. Component tag / attribute hover from manifest-derived authoring lookup.
    const ws = this.resolveWorkspaceConfig(uri, state.workspaceRoot);
    const compileOptions = ws?.config
      ? { ...ws.compileOptions, config: ws.config, hostComponents: undefined }
      : ws?.compileOptions ?? DEFAULT_COMPILE_OPTIONS;

    const tokenIndex = analysis.tokens.findIndex((token) => offsetInRange(offset, token.range));
    if (tokenIndex === -1) return undefined;

    const token = analysis.tokens[tokenIndex];
    const tokenText = state.source.slice(token.range.start, token.range.end);
    const lookup = createLocalAuthoringLookup(compileOptions, effectiveLocale, analysis.theme);

    if (token.kind === 'tag') {
      const tag = lookup.tag(tokenText);
      if (!tag) return undefined;
      return {
        kind: 'tag',
        name: tag.name,
        title: tag.title,
        contents: tag.description,
        detail: `${tag.categoryLabel} (${tag.form})`,
        range: token.range,
      };
    }

    if (token.kind === 'attribute') {
      let tagName: string | undefined;
      for (let i = tokenIndex - 1; i >= 0; i -= 1) {
        if (analysis.tokens[i].kind === 'tag') {
          tagName = state.source.slice(analysis.tokens[i].range.start, analysis.tokens[i].range.end);
          break;
        }
      }
      if (!tagName) return undefined;
      const attr = lookup.attribute(tagName, tokenText);
      if (!attr) return undefined;
      const detailParts: string[] = [attr.kind];
      if (attr.required) detailParts.push('required');
      if (attr.dynamic) detailParts.push('dynamic');
      if (attr.values && attr.values.length > 0) detailParts.push(`values: ${attr.values.join(' | ')}`);
      return {
        kind: 'attribute',
        name: attr.name,
        contents: attr.description ?? `Attribute \`${attr.name}\` on \`<${tagName}>\``,
        detail: detailParts.join(', '),
        range: token.range,
      };
    }

    return undefined;
  }

  getSignatureHelp(uri: string, offset: number): AuthorSignatureHelp | undefined {
    const analysis = this.documents.get(uri)?.analysis;
    if (!analysis) return undefined;
    return localSignatureAt(analysis, offset);
  }

  getDefinition(uri: string, offset: number): LocalSymbolLocation | undefined {
    const analysis = this.documents.get(uri)?.analysis;
    if (!analysis) return undefined;
    return localDefinitionAt(analysis, offset);
  }

  getReferences(
    uri: string,
    offset: number,
    includeDeclaration = true,
  ): readonly LocalSymbolReference[] {
    const analysis = this.documents.get(uri)?.analysis;
    if (!analysis) return [];
    return localReferencesAt(analysis, offset, { includeDeclaration });
  }

  prepareRename(
    uri: string,
    offset: number,
  ): { readonly name: string; readonly range: SourceRange } | undefined {
    const analysis = this.documents.get(uri)?.analysis;
    if (!analysis) return undefined;
    return localPrepareRenameAt(analysis, offset);
  }

  async rename(
    uri: string,
    source: string,
    revision: number,
    offset: number,
    newName: string,
    workspaceRoot?: string,
    options?: WorkerRuntimeOptions,
  ): Promise<{ ok: true; payload: WorkerRenamePayload } | { ok: false; error: ProtocolError }> {
    const existing = this.documents.get(uri);
    const normalizedRoot =
      workspaceRoot !== undefined ? normalizeRoot(workspaceRoot) : existing?.workspaceRoot;
    const doc: DocumentIdentity = existing
      ? {
          uri: existing.uri,
          openInstanceId: existing.openInstanceId,
          revision,
          configKey: this.resolveConfigKey(uri, normalizedRoot),
          hostConfigKey: this.resolveHostConfigKey(uri, normalizedRoot),
        }
      : {
          uri,
          openInstanceId: `transient-${++this.openSeq}`,
          revision,
          configKey: this.resolveConfigKey(uri, normalizedRoot),
          hostConfigKey: this.resolveHostConfigKey(uri, normalizedRoot),
        };

    const runtimeOptions = this.buildRuntimeOptions(uri, normalizedRoot, options ?? existing?.runtimeOptions);
    const response = await this.transport.rename({
      doc,
      source,
      offset,
      newName,
      options: runtimeOptions,
    });
    if (!response.ok) {
      return {
        ok: false,
        error: response.cancelled
          ? { code: 'cancelled', message: 'Rename request was cancelled.', recoverable: true }
          : response.error,
      };
    }
    return { ok: true, payload: response.payload };
  }

  getQuickFixes(uri: string, rangeStart: number, rangeEnd: number): readonly QuickFixEntry[] {
    const state = this.documents.get(uri);
    if (!state?.analysis) return [];

    const results: QuickFixEntry[] = [];
    const seen = new Set<string>();
    const rawPool = state.rawDiagnostics;

    for (const rawDiag of rawPool) {
      if (!rangesOverlap(rawDiag.range, rangeStart, rangeEnd)) continue;
      const fix = localQuickFixForDiagnostic(state.source, state.analysis, rawDiag);
      if (!fix) continue;
      const dedupKey = `${fix.kind}\0${fix.range.start}\0${fix.range.end}\0${fix.text}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      const matchedNormalized =
        state.diagnostics.find(
          (d) =>
            d.code === rawDiag.code &&
            d.range.start === rawDiag.range.start &&
            d.range.end === rawDiag.range.end &&
            d.message === rawDiag.message,
        ) ?? {
          source: 'compiler' as const,
          code: rawDiag.code,
          message: rawDiag.message,
          severity: rawDiag.severity,
          range: rawDiag.range,
          relatedInformation: [],
          ...(rawDiag.phase ? { phase: rawDiag.phase } : {}),
          ...(rawDiag.recoverable === undefined ? {} : { recoverable: rawDiag.recoverable }),
          ...(rawDiag.messageKey ? { messageKey: rawDiag.messageKey } : {}),
        };
      results.push({
        title: quickFixTitle(fix.kind, fix.text),
        diagnostic: matchedNormalized,
        fix,
      });
    }

    if (results.length === 0 && rawPool.length === 0) {
      for (const diag of state.diagnostics) {
        if (!rangesOverlap(diag.range, rangeStart, rangeEnd)) continue;
        const engineDiag = toEngineDiagnostic(diag, state.source);
        const fix = localQuickFixForDiagnostic(state.source, state.analysis, engineDiag);
        if (fix) {
          results.push({
            title: quickFixTitle(fix.kind, fix.text),
            diagnostic: diag,
            fix,
          });
        }
      }
    }

    return results;
  }

  async formatDocument(
    uri: string,
    source: string,
    revision: number,
    workspaceRoot?: string,
    options?: WorkerRuntimeOptions,
  ): Promise<{ ok: true; formatted: string; changed: boolean } | { ok: false; error: ProtocolError }> {
    const existing = this.documents.get(uri);
    const normalizedRoot =
      workspaceRoot !== undefined ? normalizeRoot(workspaceRoot) : existing?.workspaceRoot;
    const doc: DocumentIdentity = existing
      ? {
          uri: existing.uri,
          openInstanceId: existing.openInstanceId,
          revision,
          configKey: this.resolveConfigKey(uri, normalizedRoot),
          hostConfigKey: this.resolveHostConfigKey(uri, normalizedRoot),
        }
      : {
          uri,
          openInstanceId: `transient-${++this.openSeq}`,
          revision,
          configKey: this.resolveConfigKey(uri, normalizedRoot),
          hostConfigKey: this.resolveHostConfigKey(uri, normalizedRoot),
        };

    const runtimeOptions = this.buildRuntimeOptions(uri, normalizedRoot, options ?? existing?.runtimeOptions);
    const response = await this.transport.format({
      doc,
      source,
      options: runtimeOptions,
    });
    if (!response.ok) {
      return {
        ok: false,
        error: response.cancelled
          ? { code: 'cancelled', message: 'Format request was cancelled.', recoverable: true }
          : response.error,
      };
    }
    return { ok: true, ...response.payload };
  }

  getDocumentSymbols(uri: string): readonly LocalDocumentSymbol[] {
    const state = this.documents.get(uri);
    if (!state?.analysis) return [];
    return localDocumentSymbols(state.analysis, state.document);
  }

  async importDataset(
    input: string,
    format: DatasetImportFormat,
    options?: DatasetImportOptions,
  ): Promise<{ ok: true; payload: WorkerImportDatasetPayload } | { ok: false; error: ProtocolError }> {
    const response = await this.transport.importDataset({
      input,
      format,
      ...(options?.name !== undefined ? { name: options.name } : {}),
      ...(options?.key !== undefined ? { key: options.key } : {}),
      ...(options?.types !== undefined ? { types: options.types } : {}),
    });
    if (!response.ok) {
      return {
        ok: false,
        error: response.cancelled
          ? { code: 'cancelled', message: 'Dataset import was cancelled.', recoverable: true }
          : response.error,
      };
    }
    return { ok: true, payload: response.payload };
  }

  async getStats(uri?: string): Promise<WorkerAnalyzeStats> {
    const doc = uri ? this.documents.get(uri) : undefined;
    const response = await this.transport.getStats(doc ? this.toIdentity(doc) : undefined);
    if (!response.ok) {
      return {
        backend: 'unknown',
        activeSessions: 0,
      };
    }
    return response.payload;
  }

  async dispose(): Promise<void> {
    this.documents.clear();
    this.workspaceConfigs.clear();
    await this.transport.terminate();
  }
}
