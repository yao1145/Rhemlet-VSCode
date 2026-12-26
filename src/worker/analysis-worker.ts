/**
 * Node `worker_threads` entry and pure in-process message handler for Rhemlet
 * incremental compilation, authoring analysis, completion, formatting, rename,
 * and dataset import.
 *
 * Keeps one `LocalCompileSession` per `(uri, openInstanceId, configKey, backendKey)`
 * so active documents never share or overwrite each other's incremental cache.
 */

import { parentPort } from 'node:worker_threads';
import {
  analyzeLocalSource,
  completeLocalSource,
  formatLocalSource,
  importLocalDataset,
  localPrepareRenameAt,
  renameLocalBinding,
  type AuthorAnalysis,
  type AuthorCompletionWithFunctions,
  type AuthorRename,
  type Diagnostic,
  type LocalCompileOptions,
  type LocalField,
} from '@rhemlet/engine/authoring';

export type LocalDocument = NonNullable<
  NonNullable<Parameters<typeof analyzeLocalSource>[2]>['document']
>;
import {
  createCompilerV2CompileSession,
  createLocalCompileSession,
  type LocalCompileSession,
} from '@rhemlet/engine/compiler/session';
import { mergeDiagnostics, type UnifiedDiagnostic } from '../core/diagnostics';
import {
  isDocumentIdentity,
  isWorkerRequest,
  type DocumentIdentity,
  type ResolvedCompilerBackend,
  type WorkerAnalyzeRequest,
  type WorkerCancelRequest,
  type WorkerCompleteRequest,
  type WorkerDisposeDocumentRequest,
  type WorkerFormatRequest,
  type WorkerImportDatasetRequest,
  type WorkerRenameRequest,
  type WorkerRequest,
  type WorkerResponse,
  type WorkerRuntimeOptions,
  type WorkerSessionStats,
  type WorkerStatsRequest,
} from '../core/protocol';

/* ------------------------------------------------------------------ */
/* Extended local worker protocol types (superset of core/protocol.ts) */
/* ------------------------------------------------------------------ */

export type LocalConfig = NonNullable<LocalCompileOptions['config']>;

export interface ExtendedWorkerRuntimeOptions extends WorkerRuntimeOptions {
  /** Serialized, JSON-safe SDK configuration (for V-Project plugins/themes). */
  readonly config?: LocalConfig;
  /** Additional JSON-safe `LocalCompileOptions` (e.g. documentExpressions, limits). */
  readonly compileOptions?: LocalCompileOptions;
}

export interface WorkerSetConfigRequest {
  readonly kind: 'setConfig';
  readonly requestId: string;
  readonly configKey: string;
  readonly config?: LocalConfig;
  readonly compileOptions?: LocalCompileOptions;
}

export type ExtendedWorkerRequest =
  | (Omit<WorkerAnalyzeRequest, 'options'> & { readonly options?: ExtendedWorkerRuntimeOptions })
  | (Omit<WorkerCompleteRequest, 'options'> & { readonly options?: ExtendedWorkerRuntimeOptions })
  | (Omit<WorkerFormatRequest, 'options'> & { readonly options?: ExtendedWorkerRuntimeOptions })
  | (Omit<WorkerRenameRequest, 'options'> & { readonly options?: ExtendedWorkerRuntimeOptions })
  | WorkerImportDatasetRequest
  | WorkerDisposeDocumentRequest
  | WorkerStatsRequest
  | WorkerCancelRequest
  | WorkerSetConfigRequest;

export interface WorkerAnalyzeStats extends WorkerSessionStats {
  readonly totalBlocks?: number;
  readonly compiledBlocks?: number;
}

export interface WorkerAnalyzePayload {
  readonly sourceOmitted?: boolean;
  readonly document?: LocalDocument;
  readonly analysis: AuthorAnalysis;
  readonly diagnostics: readonly UnifiedDiagnostic[];
  /** Raw engine diagnostics preserving `params`/`details` for `localQuickFixForDiagnostic`. */
  readonly rawDiagnostics?: readonly Diagnostic[];
  readonly stats: WorkerAnalyzeStats;
  readonly timingMs: number;
}

export interface WorkerCompletePayload {
  readonly items: readonly AuthorCompletionWithFunctions[];
}

export interface WorkerFormatPayload {
  readonly formatted: string;
  readonly changed: boolean;
}

export interface WorkerRenamePayload extends AuthorRename {
  readonly oldName: string;
  readonly newName: string;
}

export interface WorkerImportDatasetPayload {
  readonly source: string;
  readonly diagnostics: readonly UnifiedDiagnostic[];
}

export interface WorkerDisposeDocumentPayload {
  readonly disposedCount: number;
  readonly activeSessions: number;
}

export interface WorkerSetConfigPayload {
  readonly configKey: string;
  readonly cleared: boolean;
  readonly activeConfigKeys: number;
  readonly disposedSessions: number;
}

export interface WorkerMessageHandler {
  handle(raw: unknown): WorkerResponse;
  dispose(): void;
  getActiveSessionCount(): number;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

type BackendKey = 'auto' | 'wasm' | 'js' | 'js-sim';

interface SessionEntry {
  readonly key: string;
  readonly uri: string;
  readonly openInstanceId: string;
  readonly configKey: string;
  readonly backendKey: BackendKey;
  readonly simulatedWasmUnavailable: boolean;
  readonly session: LocalCompileSession;
  tolerantSession?: LocalCompileSession;
  compileCount: number;
  lastCompileMs?: number;
  lastAccessSeq: number;
  lastSource?: string;
  lastAnalysis?: AuthorAnalysis;
  lastCompileOptions?: LocalCompileOptions;
}

interface StoredConfig {
  readonly config?: LocalConfig;
  readonly compileOptions?: LocalCompileOptions;
}

const VALID_FIELD_TYPES = new Set<LocalField['type']>(['string', 'number', 'boolean']);
const MAX_CANCELLED_IDS = 2048;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSetConfigRequest(value: unknown): value is WorkerSetConfigRequest {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'setConfig') return false;
  if (typeof value.requestId !== 'string' || value.requestId.length === 0) return false;
  if (typeof value.configKey !== 'string') return false;
  if (value.config !== undefined && !isPlainObject(value.config)) return false;
  if (value.compileOptions !== undefined && !isPlainObject(value.compileOptions)) return false;
  return true;
}

function parseRequest(raw: unknown): ExtendedWorkerRequest | undefined {
  if (isSetConfigRequest(raw)) {
    return raw;
  }
  if (isWorkerRequest(raw)) {
    return raw as ExtendedWorkerRequest;
  }
  return undefined;
}

function resolveBackendKey(options?: ExtendedWorkerRuntimeOptions): BackendKey {
  if (options?.simulateWasmUnavailable === true) return 'js-sim';
  if (options?.backend === 'js') return 'js';
  if (options?.backend === 'wasm') return 'wasm';
  return 'auto';
}

function sessionMapKey(doc: DocumentIdentity, backendKey: BackendKey): string {
  return `${doc.uri}\0${doc.openInstanceId}\0${doc.configKey}\0${backendKey}`;
}

function createBackendSession(options?: ExtendedWorkerRuntimeOptions): LocalCompileSession {
  if (options?.backend === 'js' || options?.simulateWasmUnavailable === true) {
    return createCompilerV2CompileSession();
  }
  if (options?.backend === 'wasm') {
    return createLocalCompileSession({ backend: 'v3' });
  }
  return createLocalCompileSession({ backend: 'auto' });
}

function mapResolvedBackend(rawBackend: string | undefined): ResolvedCompilerBackend | 'unknown' {
  if (rawBackend === 'v3') return 'wasm';
  if (rawBackend === 'v2') return 'js';
  return 'unknown';
}

function parseDatasetTypes(rawTypes: string | undefined): { ok: true; types?: LocalField['type'][] } | { ok: false; message: string } {
  if (rawTypes === undefined) return { ok: true };
  const tokens = rawTypes
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (tokens.length === 0) return { ok: true };
  const parsed: LocalField['type'][] = [];
  for (const token of tokens) {
    if (!VALID_FIELD_TYPES.has(token as LocalField['type'])) {
      return {
        ok: false,
        message: `Invalid dataset column type "${token}". Expected one of: string, number, boolean.`,
      };
    }
    parsed.push(token as LocalField['type']);
  }
  return { ok: true, types: parsed };
}

function makeErrorResponse(
  requestId: string,
  requestKind: WorkerRequest['kind'],
  code: string,
  message: string,
  options?: { doc?: DocumentIdentity; recoverable?: boolean },
): WorkerResponse {
  return {
    kind: 'response',
    requestId,
    ok: false,
    requestKind,
    ...(options?.doc ? { doc: options.doc } : {}),
    error: {
      code,
      message,
      recoverable: options?.recoverable ?? true,
    },
  };
}

function makeCancelledResponse(
  requestId: string,
  requestKind: WorkerRequest['kind'],
  doc?: DocumentIdentity,
): WorkerResponse {
  return {
    kind: 'response',
    requestId,
    ok: false,
    cancelled: true,
    requestKind,
    ...(doc ? { doc } : {}),
  };
}

function buildStats(entry: SessionEntry | undefined, activeSessions: number): WorkerAnalyzeStats {
  if (!entry) {
    return {
      backend: 'unknown',
      activeSessions,
    };
  }
  const rawStats = entry.session.stats;
  const backend = mapResolvedBackend(rawStats.backend);
  const fallbackReason =
    rawStats.fallbackReason ??
    (entry.simulatedWasmUnavailable ? 'wasm-unavailable-simulated' : undefined);
  return {
    backend,
    ...(rawStats.route === undefined ? {} : { route: rawStats.route }),
    ...(fallbackReason === undefined ? {} : { fallbackReason }),
    activeSessions,
    compileCount: entry.compileCount,
    ...(rawStats.reusedBlocks === undefined ? {} : { reusedBlocks: rawStats.reusedBlocks }),
    ...(rawStats.totalBlocks === undefined ? {} : { totalBlocks: rawStats.totalBlocks }),
    ...(rawStats.compiledBlocks === undefined ? {} : { compiledBlocks: rawStats.compiledBlocks }),
    ...(entry.lastCompileMs === undefined ? {} : { lastCompileMs: entry.lastCompileMs }),
  };
}

function disposeEntry(entry: SessionEntry): void {
  try {
    entry.session.dispose?.();
  } catch {
    // Best-effort cleanup.
  }
  try {
    entry.tolerantSession?.dispose?.();
  } catch {
    // Best-effort cleanup.
  }
  entry.tolerantSession = undefined;
}

/* ------------------------------------------------------------------ */
/* Pure worker message handler                                         */
/* ------------------------------------------------------------------ */

export function createWorkerMessageHandler(): WorkerMessageHandler {
  const sessions = new Map<string, SessionEntry>();
  const configByKey = new Map<string, StoredConfig>();
  const cancelledIds = new Set<string>();
  let accessSeq = 0;

  const markCancelled = (requestId: string): void => {
    if (cancelledIds.size >= MAX_CANCELLED_IDS) {
      const oldest = cancelledIds.values().next().value;
      if (oldest !== undefined) cancelledIds.delete(oldest);
    }
    cancelledIds.add(requestId);
  };

  const consumeCancelled = (requestId: string): boolean => {
    if (!cancelledIds.has(requestId)) return false;
    cancelledIds.delete(requestId);
    return true;
  };

  const buildCompileOptions = (
    doc: DocumentIdentity,
    options?: ExtendedWorkerRuntimeOptions,
  ): LocalCompileOptions => {
    const stored = configByKey.get(doc.configKey);
    const merged: LocalCompileOptions = {
      ...(stored?.compileOptions ?? {}),
      ...(options?.compileOptions ?? {}),
    };
    const config = options?.config ?? stored?.config ?? merged.config;
    const withConfig: LocalCompileOptions =
      config !== undefined
        ? { ...merged, config, hostComponents: undefined }
        : merged;
    return withConfig;
  };

  const getOrCreateSession = (
    doc: DocumentIdentity,
    options?: ExtendedWorkerRuntimeOptions,
  ): SessionEntry => {
    const backendKey = resolveBackendKey(options);
    const key = sessionMapKey(doc, backendKey);
    const existing = sessions.get(key);
    if (existing) {
      existing.lastAccessSeq = ++accessSeq;
      return existing;
    }
    const entry: SessionEntry = {
      key,
      uri: doc.uri,
      openInstanceId: doc.openInstanceId,
      configKey: doc.configKey,
      backendKey,
      simulatedWasmUnavailable: options?.simulateWasmUnavailable === true,
      session: createBackendSession(options),
      compileCount: 0,
      lastAccessSeq: ++accessSeq,
    };
    sessions.set(key, entry);
    return entry;
  };

  const findSessionForDoc = (doc?: DocumentIdentity): SessionEntry | undefined => {
    if (doc) {
      const prefix = `${doc.uri}\0${doc.openInstanceId}\0${doc.configKey}\0`;
      let best: SessionEntry | undefined;
      for (const entry of sessions.values()) {
        if (entry.key.startsWith(prefix)) {
          if (!best || entry.lastAccessSeq > best.lastAccessSeq) {
            best = entry;
          }
        }
      }
      return best;
    }
    let latest: SessionEntry | undefined;
    for (const entry of sessions.values()) {
      if (!latest || entry.lastAccessSeq > latest.lastAccessSeq) {
        latest = entry;
      }
    }
    return latest;
  };

  const disposeMatchingSessions = (predicate: (entry: SessionEntry) => boolean): number => {
    let disposedCount = 0;
    for (const [key, entry] of sessions.entries()) {
      if (predicate(entry)) {
        sessions.delete(key);
        disposeEntry(entry);
        disposedCount += 1;
      }
    }
    return disposedCount;
  };

  const handleAnalyze = (
    req: Omit<WorkerAnalyzeRequest, 'options'> & { readonly options?: ExtendedWorkerRuntimeOptions },
  ): WorkerResponse<WorkerAnalyzePayload> => {
    const start = performance.now();
    const entry = getOrCreateSession(req.doc, req.options);
    const options = buildCompileOptions(req.doc, req.options);
    // Both host function protocols require strict final compilation.
    const requiresStrict = Boolean(options.documentExpressions || options.documentExpressionsV2);
    const compileOptions = { ...options, strict: requiresStrict || req.strict === true };

    const primaryResult = entry.session.compile(req.source, compileOptions);
    entry.compileCount += 1;

    let document: LocalDocument | undefined;
    const exhausted = !primaryResult.ok && primaryResult.diagnostics.some(d => d.code.startsWith('local.budget'));

    if (primaryResult.ok) {
      document = primaryResult.document;
    } else if (compileOptions.strict && !requiresStrict && !exhausted) {
      // Keep the strict incremental session clean while still attempting a
      // best-effort tolerant document for outline/symbols/preview recovery.
      if (!entry.tolerantSession) {
        entry.tolerantSession = createBackendSession(req.options);
      }
      const tolerantOptions = { ...options, strict: false };
      const tolerantResult = entry.tolerantSession.compile(req.source, tolerantOptions);
      if (tolerantResult.ok) {
        document = tolerantResult.document;
      }
    }

    const analysis: AuthorAnalysis = exhausted
      ? { tokens: [], bindings: [], diagnostics: [] }
      : analyzeLocalSource(req.source, compileOptions, { document, diagnostics: false });

    const diagnostics = mergeDiagnostics({
      authoring: analysis.diagnostics,
      compiler: primaryResult.diagnostics,
      textLength: req.source.length,
    });
    const rawDiagnostics: Diagnostic[] = [...analysis.diagnostics, ...primaryResult.diagnostics];

    const timingMs = Math.max(0, performance.now() - start);
    entry.lastCompileMs = timingMs;
    entry.lastSource = req.source;
    entry.lastAnalysis = analysis;
    entry.lastCompileOptions = compileOptions;

    const stats = buildStats(entry, sessions.size);
    const reuseSource = req.reuseSource && document?.source === req.source;

    return {
      kind: 'response',
      requestId: req.requestId,
      ok: true,
      requestKind: 'analyze',
      doc: req.doc,
      timingMs,
      payload: {
        ...(document === undefined ? {} : { document: reuseSource ? { ...document, source: '' } : document }),
        ...(reuseSource ? { sourceOmitted: true } : {}),
        analysis,
        diagnostics,
        rawDiagnostics,
        stats,
        timingMs,
      },
    };
  };

  const handleComplete = (
    req: Omit<WorkerCompleteRequest, 'options'> & { readonly options?: ExtendedWorkerRuntimeOptions },
  ): WorkerResponse<WorkerCompletePayload> => {
    const start = performance.now();
    const compileOptions = buildCompileOptions(req.doc, req.options);
    const includeFunctions = req.includeFunctions ?? true;
    const items = includeFunctions
      ? completeLocalSource(req.source, req.cursorOffset, compileOptions, { includeFunctions: true })
      : completeLocalSource(req.source, req.cursorOffset, compileOptions);

    return {
      kind: 'response',
      requestId: req.requestId,
      ok: true,
      requestKind: 'complete',
      doc: req.doc,
      timingMs: Math.max(0, performance.now() - start),
      payload: { items },
    };
  };

  const handleFormat = (
    req: Omit<WorkerFormatRequest, 'options'> & { readonly options?: ExtendedWorkerRuntimeOptions },
  ): WorkerResponse<WorkerFormatPayload> => {
    const start = performance.now();
    const compileOptions = buildCompileOptions(req.doc, req.options);
    const formatted = formatLocalSource(req.source, compileOptions);
    return {
      kind: 'response',
      requestId: req.requestId,
      ok: true,
      requestKind: 'format',
      doc: req.doc,
      timingMs: Math.max(0, performance.now() - start),
      payload: {
        formatted,
        changed: formatted !== req.source,
      },
    };
  };

  const handleRename = (
    req: Omit<WorkerRenameRequest, 'options'> & { readonly options?: ExtendedWorkerRuntimeOptions },
  ): WorkerResponse<WorkerRenamePayload> => {
    const start = performance.now();
    const compileOptions = buildCompileOptions(req.doc, req.options);
    const cached = findSessionForDoc(req.doc);
    const analysis =
      cached && cached.lastSource === req.source && cached.lastAnalysis && cached.lastCompileOptions
        ? cached.lastAnalysis
        : analyzeLocalSource(req.source, compileOptions, { diagnostics: false });

    const prepared = localPrepareRenameAt(analysis, req.offset);
    if (!prepared) {
      return makeErrorResponse(
        req.requestId,
        'rename',
        'rename-unavailable',
        'No uniquely declared binding at cursor offset.',
        { doc: req.doc, recoverable: true },
      ) as WorkerResponse<WorkerRenamePayload>;
    }

    try {
      const renamed = renameLocalBinding(req.source, prepared.name, req.newName, compileOptions);
      return {
        kind: 'response',
        requestId: req.requestId,
        ok: true,
        requestKind: 'rename',
        doc: req.doc,
        timingMs: Math.max(0, performance.now() - start),
        payload: {
          edits: renamed.edits,
          source: renamed.source,
          oldName: prepared.name,
          newName: req.newName,
        },
      };
    } catch (error) {
      return makeErrorResponse(
        req.requestId,
        'rename',
        'rename-failed',
        error instanceof Error ? error.message : String(error),
        { doc: req.doc, recoverable: true },
      ) as WorkerResponse<WorkerRenamePayload>;
    }
  };

  const handleImportDataset = (
    req: WorkerImportDatasetRequest,
  ): WorkerResponse<WorkerImportDatasetPayload> => {
    const start = performance.now();
    const parsedTypes = parseDatasetTypes(req.types);
    if (!parsedTypes.ok) {
      return makeErrorResponse(
        req.requestId,
        'importDataset',
        'invalid-dataset-types',
        parsedTypes.message,
        { recoverable: true },
      ) as WorkerResponse<WorkerImportDatasetPayload>;
    }

    let source: string;
    try {
      source = importLocalDataset(req.input, {
        format: req.format,
        ...(req.name !== undefined && req.name.length > 0 ? { name: req.name } : {}),
        ...(req.key !== undefined && req.key.length > 0 ? { key: req.key } : {}),
        ...(parsedTypes.types ? { types: parsedTypes.types } : {}),
      });
    } catch (error) {
      return makeErrorResponse(
        req.requestId,
        'importDataset',
        'dataset-import-failed',
        error instanceof Error ? error.message : String(error),
        { recoverable: true },
      ) as WorkerResponse<WorkerImportDatasetPayload>;
    }

    const tempSession = createLocalCompileSession({ backend: 'auto' });
    try {
      const checkResult = tempSession.compile(source, { strict: true });
      const diagnostics = mergeDiagnostics({
        compiler: checkResult.diagnostics,
        textLength: source.length,
      });
      return {
        kind: 'response',
        requestId: req.requestId,
        ok: true,
        requestKind: 'importDataset',
        timingMs: Math.max(0, performance.now() - start),
        payload: { source, diagnostics },
      };
    } finally {
      tempSession.dispose();
    }
  };

  const handleDisposeDocument = (
    req: WorkerDisposeDocumentRequest,
  ): WorkerResponse<WorkerDisposeDocumentPayload> => {
    const disposedCount = disposeMatchingSessions(
      (entry) =>
        entry.uri === req.uri &&
        (req.openInstanceId === undefined || entry.openInstanceId === req.openInstanceId),
    );
    return {
      kind: 'response',
      requestId: req.requestId,
      ok: true,
      requestKind: 'disposeDocument',
      payload: {
        disposedCount,
        activeSessions: sessions.size,
      },
    };
  };

  const handleStats = (req: WorkerStatsRequest): WorkerResponse<WorkerAnalyzeStats> => {
    const entry = findSessionForDoc(req.doc);
    return {
      kind: 'response',
      requestId: req.requestId,
      ok: true,
      requestKind: 'stats',
      ...(req.doc ? { doc: req.doc } : {}),
      payload: buildStats(entry, sessions.size),
    };
  };

  const handleSetConfig = (req: WorkerSetConfigRequest): WorkerResponse<WorkerSetConfigPayload> => {
    const cleared = req.config === undefined && req.compileOptions === undefined;
    if (cleared) {
      configByKey.delete(req.configKey);
    } else {
      configByKey.set(req.configKey, {
        ...(req.config !== undefined ? { config: req.config } : {}),
        ...(req.compileOptions !== undefined ? { compileOptions: req.compileOptions } : {}),
      });
    }
    const disposedSessions = disposeMatchingSessions((entry) => entry.configKey === req.configKey);
    return {
      kind: 'response',
      requestId: req.requestId,
      ok: true,
      requestKind: 'stats' as WorkerRequest['kind'],
      payload: {
        configKey: req.configKey,
        cleared,
        activeConfigKeys: configByKey.size,
        disposedSessions,
      },
    };
  };

  const handle = (raw: unknown): WorkerResponse => {
    const req = parseRequest(raw);
    if (!req) {
      const requestId =
        isPlainObject(raw) && typeof raw.requestId === 'string' && raw.requestId.length > 0
          ? raw.requestId
          : 'invalid';
      const doc = isPlainObject(raw) && isDocumentIdentity(raw.doc) ? raw.doc : undefined;
      return makeErrorResponse(
        requestId,
        'stats',
        'malformed-request',
        'Invalid worker request payload.',
        { doc, recoverable: true },
      );
    }

    if (req.kind === 'cancel') {
      markCancelled(req.targetRequestId);
      return {
        kind: 'response',
        requestId: req.requestId,
        ok: true,
        requestKind: 'cancel',
        payload: { cancelled: req.targetRequestId },
      };
    }

    if (req.kind === 'setConfig') {
      if (consumeCancelled(req.requestId)) {
        return makeCancelledResponse(req.requestId, 'stats');
      }
      try {
        return handleSetConfig(req);
      } catch (error) {
        return makeErrorResponse(
          req.requestId,
          'stats',
          'set-config-failed',
          error instanceof Error ? error.message : String(error),
          { recoverable: true },
        );
      }
    }

    const doc = 'doc' in req ? req.doc : undefined;
    if (consumeCancelled(req.requestId)) {
      return makeCancelledResponse(req.requestId, req.kind, doc);
    }

    try {
      switch (req.kind) {
        case 'analyze':
          return handleAnalyze(req);
        case 'complete':
          return handleComplete(req);
        case 'format':
          return handleFormat(req);
        case 'rename':
          return handleRename(req);
        case 'importDataset':
          return handleImportDataset(req);
        case 'disposeDocument':
          return handleDisposeDocument(req);
        case 'stats':
          return handleStats(req);
      }
    } catch (error) {
      return makeErrorResponse(
        req.requestId,
        req.kind,
        'worker-internal-error',
        error instanceof Error ? error.message : String(error),
        { doc, recoverable: true },
      );
    }
  };

  const dispose = (): void => {
    for (const entry of sessions.values()) {
      disposeEntry(entry);
    }
    sessions.clear();
    configByKey.clear();
    cancelledIds.clear();
  };

  return {
    handle,
    dispose,
    getActiveSessionCount: () => sessions.size,
  };
}

/* ------------------------------------------------------------------ */
/* Worker thread bootstrap                                             */
/* ------------------------------------------------------------------ */

if (parentPort) {
  const port = parentPort;
  const handler = createWorkerMessageHandler();
  port.on('message', (message: unknown) => {
    try {
      const response = handler.handle(message);
      port.postMessage(response);
    } catch (error) {
      const requestId =
        isPlainObject(message) && typeof message.requestId === 'string' && message.requestId.length > 0
          ? message.requestId
          : 'unknown';
      port.postMessage(
        makeErrorResponse(
          requestId,
          'stats',
          'worker-unhandled-error',
          error instanceof Error ? error.message : String(error),
          { recoverable: true },
        ),
      );
    }
  });
  port.on('close', () => {
    handler.dispose();
  });
}
