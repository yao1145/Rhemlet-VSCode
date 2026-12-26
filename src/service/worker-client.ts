/**
 * Client wrapper around the Node `worker_threads` analysis worker.
 *
 * Provides request/response correlation, per-document analyze coalescing (the
 * pending queue keeps only the latest revision per `(uri, openInstanceId)`),
 * superseding cancellation, config replay after crash recovery, and clean
 * termination.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { LocalCompileOptions } from '@rhemlet/engine/authoring';
import {
  isWorkerResponse,
  type DatasetImportFormat,
  type DocumentIdentity,
  type WorkerResponse,
} from '../core/protocol';
import type {
  ExtendedWorkerRequest,
  ExtendedWorkerRuntimeOptions,
  LocalConfig,
  WorkerAnalyzePayload,
  WorkerAnalyzeStats,
  WorkerCompletePayload,
  WorkerDisposeDocumentPayload,
  WorkerFormatPayload,
  WorkerImportDatasetPayload,
  WorkerMessageHandler,
  WorkerRenamePayload,
  WorkerSetConfigPayload,
} from '../worker/analysis-worker';

export interface WorkerClientOptions {
  /** Absolute path or file URL to the compiled `analysis-worker.mjs` bundle. */
  readonly workerScript?: string | URL;
  /** Optional Node `execArgv` forwarded to `new Worker(...)`. */
  readonly workerExecArgv?: readonly string[];
  /** Maximum consecutive crash restarts before failing requests. Defaults to 5. */
  readonly maxRestarts?: number;
}

export interface AnalyzeRequestParams {
  readonly doc: DocumentIdentity;
  readonly source: string;
  readonly options?: ExtendedWorkerRuntimeOptions;
  readonly strict?: boolean;
}

export interface CompleteRequestParams {
  readonly doc: DocumentIdentity;
  readonly source: string;
  readonly cursorOffset: number;
  readonly includeFunctions?: boolean;
  readonly options?: ExtendedWorkerRuntimeOptions;
}

export interface FormatRequestParams {
  readonly doc: DocumentIdentity;
  readonly source: string;
  readonly options?: ExtendedWorkerRuntimeOptions;
}

export interface RenameRequestParams {
  readonly doc: DocumentIdentity;
  readonly source: string;
  readonly offset: number;
  readonly newName: string;
  readonly options?: ExtendedWorkerRuntimeOptions;
}

export interface ImportDatasetRequestParams {
  readonly input: string;
  readonly format: DatasetImportFormat;
  readonly name?: string;
  readonly key?: string;
  readonly types?: string;
}

/**
 * Transport interface implemented by both `WorkerClient` (real worker thread)
 * and `createInProcessTransport` (direct handler for unit tests or hosts).
 */
export interface AnalysisTransport {
  analyze(params: AnalyzeRequestParams): Promise<WorkerResponse<WorkerAnalyzePayload>>;
  complete(params: CompleteRequestParams): Promise<WorkerResponse<WorkerCompletePayload>>;
  format(params: FormatRequestParams): Promise<WorkerResponse<WorkerFormatPayload>>;
  rename(params: RenameRequestParams): Promise<WorkerResponse<WorkerRenamePayload>>;
  importDataset(params: ImportDatasetRequestParams): Promise<WorkerResponse<WorkerImportDatasetPayload>>;
  setConfig(
    configKey: string,
    config?: LocalConfig,
    compileOptions?: LocalCompileOptions,
  ): Promise<WorkerResponse<WorkerSetConfigPayload>>;
  disposeDocument(uri: string, openInstanceId?: string): Promise<WorkerResponse<WorkerDisposeDocumentPayload>>;
  getStats(doc?: DocumentIdentity): Promise<WorkerResponse<WorkerAnalyzeStats>>;
  cancelDocument(uri: string, openInstanceId?: string): void;
  terminate(): Promise<void>;
}

interface PendingEntry {
  readonly requestId: string;
  readonly request: ExtendedWorkerRequest;
  readonly docKey?: string;
  readonly resolve: (response: WorkerResponse) => void;
}

interface StoredConfigEntry {
  readonly config?: LocalConfig;
  readonly compileOptions?: LocalCompileOptions;
}

function makeDocKey(uri: string, openInstanceId: string): string {
  return `${uri}\0${openInstanceId}`;
}

function resolveDefaultWorkerScript(): string {
  const candidates: string[] = [];
  if (typeof __dirname === 'string') {
    candidates.push(
      path.resolve(__dirname, 'worker', 'analysis-worker.mjs'),
      path.resolve(__dirname, '..', 'worker', 'analysis-worker.mjs'),
      path.resolve(__dirname, '..', '..', 'dist', 'worker', 'analysis-worker.mjs'),
    );
  }
  candidates.push(path.resolve(process.cwd(), 'dist', 'worker', 'analysis-worker.mjs'));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

function normalizeWorkerScript(input: string | URL | undefined): string | URL {
  if (input === undefined) return resolveDefaultWorkerScript();
  if (input instanceof URL) return input;
  if (input.startsWith('file://')) return new URL(input);
  return input;
}

function makeLocalCancelled(req: ExtendedWorkerRequest): WorkerResponse {
  const requestKind = req.kind === 'setConfig' ? 'stats' : req.kind;
  const doc = 'doc' in req ? req.doc : undefined;
  return {
    kind: 'response',
    requestId: req.requestId,
    ok: false,
    cancelled: true,
    requestKind,
    ...(doc ? { doc } : {}),
  };
}

function makeLocalError(req: ExtendedWorkerRequest, code: string, message: string, recoverable = true): WorkerResponse {
  const requestKind = req.kind === 'setConfig' ? 'stats' : req.kind;
  const doc = 'doc' in req ? req.doc : undefined;
  return {
    kind: 'response',
    requestId: req.requestId,
    ok: false,
    requestKind,
    ...(doc ? { doc } : {}),
    error: { code, message, recoverable },
  };
}

function isExtendedResponse(value: unknown): value is WorkerResponse {
  return isWorkerResponse(value);
}

export class WorkerClient implements AnalysisTransport {
  private readonly workerScript: string | URL;
  private readonly workerExecArgv?: readonly string[];
  private readonly maxRestarts: number;

  private worker: Worker | null = null;
  private terminated = false;
  private restartCount = 0;
  private requestSeq = 0;

  private readonly inFlight = new Map<string, PendingEntry>();
  /** At most one in-flight `analyze` per `(uri, openInstanceId)`. */
  private readonly inFlightAnalyzeByDoc = new Map<string, string>();
  /** At most one queued (latest) `analyze` per `(uri, openInstanceId)`. */
  private readonly queuedAnalyzeByDoc = new Map<string, PendingEntry>();
  /** Stored configs replayed cleanly after worker crash recovery. */
  private readonly storedConfigs = new Map<string, StoredConfigEntry>();

  constructor(options: WorkerClientOptions = {}) {
    this.workerScript = normalizeWorkerScript(options.workerScript);
    this.workerExecArgv = options.workerExecArgv;
    this.maxRestarts = options.maxRestarts ?? 5;
  }

  getRestartCount(): number {
    return this.restartCount;
  }

  getQueuedAnalyzeCount(): number {
    return this.queuedAnalyzeByDoc.size;
  }

  getInFlightCount(): number {
    return this.inFlight.size;
  }

  private nextRequestId(): string {
    this.requestSeq += 1;
    return `rhm-${this.requestSeq}`;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    if (this.terminated) {
      throw new Error('WorkerClient has been terminated.');
    }

    const scriptArg =
      this.workerScript instanceof URL
        ? this.workerScript
        : path.extname(this.workerScript) === '.mjs'
          ? pathToFileURL(path.resolve(this.workerScript))
          : path.resolve(this.workerScript);

    const worker = new Worker(scriptArg, {
      ...(this.workerExecArgv ? { execArgv: [...this.workerExecArgv] } : {}),
    });

    worker.on('message', (raw: unknown) => this.handleMessage(raw));
    worker.on('error', (error: Error) => this.handleWorkerCrash(worker, error.message));
    worker.on('exit', (code: number) => {
      if (this.worker === worker && !this.terminated) {
        this.handleWorkerCrash(worker, `Analysis worker exited unexpectedly with code ${code}.`);
      }
    });

    this.worker = worker;

    // Replay stored workspace configs immediately so rebuilt sessions stay aligned.
    for (const [configKey, entry] of this.storedConfigs.entries()) {
      const replayReq: ExtendedWorkerRequest = {
        kind: 'setConfig',
        requestId: this.nextRequestId(),
        configKey,
        ...(entry.config !== undefined ? { config: entry.config } : {}),
        ...(entry.compileOptions !== undefined ? { compileOptions: entry.compileOptions } : {}),
      };
      worker.postMessage(replayReq);
    }

    return worker;
  }

  private handleMessage(raw: unknown): void {
    if (!isExtendedResponse(raw)) return;
    const pending = this.inFlight.get(raw.requestId);
    if (!pending) return;

    this.inFlight.delete(raw.requestId);
    const wasAnalyzeDocKey =
      pending.docKey && this.inFlightAnalyzeByDoc.get(pending.docKey) === raw.requestId
        ? pending.docKey
        : undefined;
    if (wasAnalyzeDocKey) {
      this.inFlightAnalyzeByDoc.delete(wasAnalyzeDocKey);
    }

    let response = raw;
    if (raw.ok && raw.requestKind === 'analyze' && pending.request.kind === 'analyze') {
      const payload = raw.payload as WorkerAnalyzePayload;
      if (payload?.sourceOmitted && payload.document) {
        const document = { ...payload.document, source: pending.request.source };
        response = { ...raw, payload: { ...payload, document } };
      }
    }
    pending.resolve(response);

    if (wasAnalyzeDocKey) {
      this.flushQueuedAnalyze(wasAnalyzeDocKey);
    }
  }

  private handleWorkerCrash(worker: Worker, reason: string): void {
    if (this.worker !== worker) return;
    this.worker = null;

    const failed = [...this.inFlight.values()];
    this.inFlight.clear();
    this.inFlightAnalyzeByDoc.clear();

    for (const entry of failed) {
      entry.resolve(makeLocalError(entry.request, 'worker-crashed', reason, true));
    }

    if (this.terminated) {
      return;
    }

    this.restartCount += 1;
    if (this.restartCount > this.maxRestarts) {
      const queued = [...this.queuedAnalyzeByDoc.values()];
      this.queuedAnalyzeByDoc.clear();
      for (const entry of queued) {
        entry.resolve(
          makeLocalError(
            entry.request,
            'worker-restart-limit',
            `Analysis worker crashed too many times (${this.restartCount}): ${reason}`,
            false,
          ),
        );
      }
      return;
    }

    // Resume any latest-queued analyze jobs on a freshly spawned worker.
    const docKeys = [...this.queuedAnalyzeByDoc.keys()];
    for (const docKey of docKeys) {
      this.flushQueuedAnalyze(docKey);
    }
  }

  private flushQueuedAnalyze(docKey: string): void {
    if (this.terminated) return;
    if (this.inFlightAnalyzeByDoc.has(docKey)) return;
    const next = this.queuedAnalyzeByDoc.get(docKey);
    if (!next) return;
    this.queuedAnalyzeByDoc.delete(docKey);
    this.postRequest(next, true);
  }

  private postRequest(entry: PendingEntry, isAnalyze: boolean): void {
    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch (error) {
      entry.resolve(
        makeLocalError(
          entry.request,
          'worker-unavailable',
          error instanceof Error ? error.message : String(error),
          false,
        ),
      );
      return;
    }

    this.inFlight.set(entry.requestId, entry);
    if (isAnalyze && entry.docKey) {
      this.inFlightAnalyzeByDoc.set(entry.docKey, entry.requestId);
    }

    try {
      worker.postMessage(entry.request);
    } catch (error) {
      this.inFlight.delete(entry.requestId);
      if (isAnalyze && entry.docKey && this.inFlightAnalyzeByDoc.get(entry.docKey) === entry.requestId) {
        this.inFlightAnalyzeByDoc.delete(entry.docKey);
      }
      entry.resolve(
        makeLocalError(
          entry.request,
          'worker-post-failed',
          error instanceof Error ? error.message : String(error),
          true,
        ),
      );
    }
  }

  private sendCancel(targetRequestId: string): void {
    if (!this.worker || this.terminated) return;
    try {
      this.worker.postMessage({
        kind: 'cancel',
        requestId: this.nextRequestId(),
        targetRequestId,
      });
    } catch {
      // Best-effort cancellation.
    }
  }

  private send<TPayload>(request: ExtendedWorkerRequest): Promise<WorkerResponse<TPayload>> {
    if (this.terminated) {
      return Promise.resolve(
        makeLocalError(request, 'worker-terminated', 'WorkerClient has been terminated.', false) as WorkerResponse<TPayload>,
      );
    }

    return new Promise<WorkerResponse<TPayload>>((resolve) => {
      const docKey =
        'doc' in request && request.doc
          ? makeDocKey(request.doc.uri, request.doc.openInstanceId)
          : undefined;
      const entry: PendingEntry = {
        requestId: request.requestId,
        request,
        docKey,
        resolve: resolve as (response: WorkerResponse) => void,
      };

      if (request.kind === 'analyze' && docKey) {
        // Supersede any already-queued analyze for this document so only the
        // latest pending revision is retained.
        const previousQueued = this.queuedAnalyzeByDoc.get(docKey);
        if (previousQueued) {
          this.queuedAnalyzeByDoc.delete(docKey);
          previousQueued.resolve(makeLocalCancelled(previousQueued.request));
        }

        const existingInFlightId = this.inFlightAnalyzeByDoc.get(docKey);
        if (existingInFlightId) {
          this.sendCancel(existingInFlightId);
          this.queuedAnalyzeByDoc.set(docKey, entry);
          return;
        }
      }

      this.postRequest(entry, request.kind === 'analyze');
    });
  }

  analyze(params: AnalyzeRequestParams): Promise<WorkerResponse<WorkerAnalyzePayload>> {
    return this.send<WorkerAnalyzePayload>({
      kind: 'analyze',
      reuseSource: params.source.length > 100_000,
      requestId: this.nextRequestId(),
      doc: params.doc,
      source: params.source,
      ...(params.options ? { options: params.options } : {}),
      ...(params.strict === undefined ? {} : { strict: params.strict }),
    });
  }

  complete(params: CompleteRequestParams): Promise<WorkerResponse<WorkerCompletePayload>> {
    return this.send<WorkerCompletePayload>({
      kind: 'complete',
      requestId: this.nextRequestId(),
      doc: params.doc,
      source: params.source,
      cursorOffset: params.cursorOffset,
      ...(params.includeFunctions === undefined ? {} : { includeFunctions: params.includeFunctions }),
      ...(params.options ? { options: params.options } : {}),
    });
  }

  format(params: FormatRequestParams): Promise<WorkerResponse<WorkerFormatPayload>> {
    return this.send<WorkerFormatPayload>({
      kind: 'format',
      requestId: this.nextRequestId(),
      doc: params.doc,
      source: params.source,
      ...(params.options ? { options: params.options } : {}),
    });
  }

  rename(params: RenameRequestParams): Promise<WorkerResponse<WorkerRenamePayload>> {
    return this.send<WorkerRenamePayload>({
      kind: 'rename',
      requestId: this.nextRequestId(),
      doc: params.doc,
      source: params.source,
      offset: params.offset,
      newName: params.newName,
      ...(params.options ? { options: params.options } : {}),
    });
  }

  importDataset(params: ImportDatasetRequestParams): Promise<WorkerResponse<WorkerImportDatasetPayload>> {
    return this.send<WorkerImportDatasetPayload>({
      kind: 'importDataset',
      requestId: this.nextRequestId(),
      input: params.input,
      format: params.format,
      ...(params.name !== undefined ? { name: params.name } : {}),
      ...(params.key !== undefined ? { key: params.key } : {}),
      ...(params.types !== undefined ? { types: params.types } : {}),
    });
  }

  setConfig(
    configKey: string,
    config?: LocalConfig,
    compileOptions?: LocalCompileOptions,
  ): Promise<WorkerResponse<WorkerSetConfigPayload>> {
    if (config === undefined && compileOptions === undefined) {
      this.storedConfigs.delete(configKey);
    } else {
      this.storedConfigs.set(configKey, { config, compileOptions });
    }
    if (!this.worker) {
      return Promise.resolve({
        kind: 'response',
        requestId: this.nextRequestId(),
        ok: true,
        requestKind: 'stats',
        payload: {
          configKey,
          cleared: config === undefined && compileOptions === undefined,
          activeConfigKeys: this.storedConfigs.size,
          disposedSessions: 0,
        },
      });
    }
    return this.send<WorkerSetConfigPayload>({
      kind: 'setConfig',
      requestId: this.nextRequestId(),
      configKey,
      ...(config !== undefined ? { config } : {}),
      ...(compileOptions !== undefined ? { compileOptions } : {}),
    });
  }

  cancel(targetRequestId: string): void {
    for (const [docKey, queued] of this.queuedAnalyzeByDoc.entries()) {
      if (queued.requestId === targetRequestId) {
        this.queuedAnalyzeByDoc.delete(docKey);
        queued.resolve(makeLocalCancelled(queued.request));
        return;
      }
    }
    this.sendCancel(targetRequestId);
  }

  cancelDocument(uri: string, openInstanceId?: string): void {
    const matches = (entry: PendingEntry): boolean => {
      if (!('doc' in entry.request) || !entry.request.doc) return false;
      return (
        entry.request.doc.uri === uri &&
        (openInstanceId === undefined || entry.request.doc.openInstanceId === openInstanceId)
      );
    };

    for (const [docKey, queued] of this.queuedAnalyzeByDoc.entries()) {
      if (matches(queued)) {
        this.queuedAnalyzeByDoc.delete(docKey);
        queued.resolve(makeLocalCancelled(queued.request));
      }
    }

    for (const entry of this.inFlight.values()) {
      if (matches(entry)) {
        this.sendCancel(entry.requestId);
      }
    }
  }

  disposeDocument(uri: string, openInstanceId?: string): Promise<WorkerResponse<WorkerDisposeDocumentPayload>> {
    this.cancelDocument(uri, openInstanceId);
    if (!this.worker) {
      return Promise.resolve({
        kind: 'response',
        requestId: this.nextRequestId(),
        ok: true,
        requestKind: 'disposeDocument',
        payload: {
          disposedCount: 0,
          activeSessions: 0,
        },
      });
    }
    return this.send<WorkerDisposeDocumentPayload>({
      kind: 'disposeDocument',
      requestId: this.nextRequestId(),
      uri,
      ...(openInstanceId !== undefined ? { openInstanceId } : {}),
    });
  }

  getStats(doc?: DocumentIdentity): Promise<WorkerResponse<WorkerAnalyzeStats>> {
    if (!this.worker) {
      return Promise.resolve({
        kind: 'response',
        requestId: this.nextRequestId(),
        ok: true,
        requestKind: 'stats',
        ...(doc ? { doc } : {}),
        payload: {
          backend: 'unknown',
          activeSessions: 0,
        },
      });
    }
    return this.send<WorkerAnalyzeStats>({
      kind: 'stats',
      requestId: this.nextRequestId(),
      ...(doc ? { doc } : {}),
    });
  }

  async terminate(): Promise<void> {
    if (this.terminated) return;
    this.terminated = true;

    const queued = [...this.queuedAnalyzeByDoc.values()];
    this.queuedAnalyzeByDoc.clear();
    for (const entry of queued) {
      entry.resolve(makeLocalCancelled(entry.request));
    }

    const inFlight = [...this.inFlight.values()];
    this.inFlight.clear();
    this.inFlightAnalyzeByDoc.clear();
    for (const entry of inFlight) {
      entry.resolve(makeLocalCancelled(entry.request));
    }

    const worker = this.worker;
    this.worker = null;
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        // Ignore termination races on already-closed workers.
      }
    }
  }
}

/**
 * Wrap a pure `WorkerMessageHandler` as an async `AnalysisTransport` for
 * in-process tests or hosts without `worker_threads`.
 */
export function createInProcessTransport(handler: WorkerMessageHandler): AnalysisTransport {
  let seq = 0;
  const nextId = () => `inproc-${++seq}`;
  const cancelledDocs = new Map<string, number>();

  const run = <TPayload>(req: ExtendedWorkerRequest): Promise<WorkerResponse<TPayload>> => {
    const response = handler.handle(req) as WorkerResponse<TPayload>;
    return Promise.resolve(response);
  };

  return {
    analyze(params) {
      const req: ExtendedWorkerRequest = {
        kind: 'analyze',
        requestId: nextId(),
        doc: params.doc,
        source: params.source,
        ...(params.options ? { options: params.options } : {}),
        ...(params.strict === undefined ? {} : { strict: params.strict }),
      };
      const key = makeDocKey(params.doc.uri, params.doc.openInstanceId);
      const minRev = cancelledDocs.get(key);
      if (minRev !== undefined && params.doc.revision <= minRev) {
        return Promise.resolve(makeLocalCancelled(req) as WorkerResponse<WorkerAnalyzePayload>);
      }
      return run<WorkerAnalyzePayload>(req);
    },
    complete(params) {
      return run<WorkerCompletePayload>({
        kind: 'complete',
        requestId: nextId(),
        doc: params.doc,
        source: params.source,
        cursorOffset: params.cursorOffset,
        ...(params.includeFunctions === undefined ? {} : { includeFunctions: params.includeFunctions }),
        ...(params.options ? { options: params.options } : {}),
      });
    },
    format(params) {
      return run<WorkerFormatPayload>({
        kind: 'format',
        requestId: nextId(),
        doc: params.doc,
        source: params.source,
        ...(params.options ? { options: params.options } : {}),
      });
    },
    rename(params) {
      return run<WorkerRenamePayload>({
        kind: 'rename',
        requestId: nextId(),
        doc: params.doc,
        source: params.source,
        offset: params.offset,
        newName: params.newName,
        ...(params.options ? { options: params.options } : {}),
      });
    },
    importDataset(params) {
      return run<WorkerImportDatasetPayload>({
        kind: 'importDataset',
        requestId: nextId(),
        input: params.input,
        format: params.format,
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.key !== undefined ? { key: params.key } : {}),
        ...(params.types !== undefined ? { types: params.types } : {}),
      });
    },
    setConfig(configKey, config, compileOptions) {
      return run<WorkerSetConfigPayload>({
        kind: 'setConfig',
        requestId: nextId(),
        configKey,
        ...(config !== undefined ? { config } : {}),
        ...(compileOptions !== undefined ? { compileOptions } : {}),
      });
    },
    disposeDocument(uri, openInstanceId) {
      return run<WorkerDisposeDocumentPayload>({
        kind: 'disposeDocument',
        requestId: nextId(),
        uri,
        ...(openInstanceId !== undefined ? { openInstanceId } : {}),
      });
    },
    getStats(doc) {
      return run<WorkerAnalyzeStats>({
        kind: 'stats',
        requestId: nextId(),
        ...(doc ? { doc } : {}),
      });
    },
    cancelDocument(uri, openInstanceId) {
      if (openInstanceId) {
        cancelledDocs.set(makeDocKey(uri, openInstanceId), Number.MAX_SAFE_INTEGER);
      }
    },
    async terminate() {
      handler.dispose();
    },
  };
}
