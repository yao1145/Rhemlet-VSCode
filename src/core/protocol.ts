/**
 * Typed message contracts and strict runtime validators shared by the extension
 * host, analysis worker thread, and preview webview. Zero `vscode` or Node
 * dependencies so the webview bundle can import these guards directly.
 */

import type { SourceRange } from './position';

/* ------------------------------------------------------------------ */
/* Document identity & common helpers                                  */
/* ------------------------------------------------------------------ */

export interface DocumentIdentity {
  readonly uri: string;
  readonly openInstanceId: string;
  readonly revision: number;
  readonly configKey: string;
  readonly hostConfigKey?: string;
}

export type PreviewRenderState = 'normal' | 'recovered' | 'stale-previous';

export type CompilerBackendPreference = 'auto' | 'wasm' | 'js';
export type ResolvedCompilerBackend = 'wasm' | 'js';
export type PreviewColorScheme = 'light' | 'dark';
export type PreviewLocale = 'en' | 'zh';
export type DatasetImportFormat = 'csv' | 'json';

export interface ProtocolError {
  readonly code: string;
  readonly message: string;
  readonly recoverable?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isSourceRange(value: unknown): value is SourceRange {
  if (!isPlainObject(value)) return false;
  return (
    isNonNegativeSafeInt(value.start) &&
    isNonNegativeSafeInt(value.end) &&
    value.end >= value.start
  );
}

export function isDocumentIdentity(value: unknown): value is DocumentIdentity {
  if (!isPlainObject(value)) return false;
  return (
    isNonEmptyString(value.uri) &&
    isNonEmptyString(value.openInstanceId) &&
    isNonNegativeSafeInt(value.revision) &&
    typeof value.configKey === 'string' &&
    (value.hostConfigKey === undefined || typeof value.hostConfigKey === 'string')
  );
}

export function isProtocolError(value: unknown): value is ProtocolError {
  if (!isPlainObject(value)) return false;
  return (
    isNonEmptyString(value.code) &&
    typeof value.message === 'string' &&
    (value.recoverable === undefined || typeof value.recoverable === 'boolean')
  );
}

export function sameDocumentSession(a: DocumentIdentity, b: DocumentIdentity): boolean {
  return (
    a.uri === b.uri &&
    a.openInstanceId === b.openInstanceId &&
    a.configKey === b.configKey &&
    (a.hostConfigKey ?? '') === (b.hostConfigKey ?? '')
  );
}

export function isExactRevisionMatch(expected: DocumentIdentity, actual: DocumentIdentity): boolean {
  return sameDocumentSession(expected, actual) && expected.revision === actual.revision;
}

/**
 * Return true if `candidate` belongs to the same open document session and is
 * at least as fresh as `current` (rejecting stale revisions).
 */
export function isCurrentOrNewerRevision(current: DocumentIdentity, candidate: DocumentIdentity): boolean {
  return sameDocumentSession(current, candidate) && candidate.revision >= current.revision;
}

/* ------------------------------------------------------------------ */
/* Analysis worker request / response protocol                         */
/* ------------------------------------------------------------------ */

export interface WorkerRuntimeOptions {
  readonly backend?: CompilerBackendPreference;
  readonly locale?: PreviewLocale;
  /** Test hook: force the worker to behave as if Wasm V3 is unavailable. */
  readonly simulateWasmUnavailable?: boolean;
  readonly preset?: 'default' | 'minimal';
}

export interface WorkerAnalyzeRequest {
  readonly reuseSource?: boolean;
  readonly kind: 'analyze';
  readonly requestId: string;
  readonly doc: DocumentIdentity;
  readonly source: string;
  readonly options?: WorkerRuntimeOptions;
  readonly strict?: boolean;
}

export interface WorkerCompleteRequest {
  readonly kind: 'complete';
  readonly requestId: string;
  readonly doc: DocumentIdentity;
  readonly source: string;
  readonly cursorOffset: number;
  readonly includeFunctions?: boolean;
  readonly options?: WorkerRuntimeOptions;
}

export interface WorkerFormatRequest {
  readonly kind: 'format';
  readonly requestId: string;
  readonly doc: DocumentIdentity;
  readonly source: string;
  readonly options?: WorkerRuntimeOptions;
}

export interface WorkerRenameRequest {
  readonly kind: 'rename';
  readonly requestId: string;
  readonly doc: DocumentIdentity;
  readonly source: string;
  readonly offset: number;
  readonly newName: string;
  readonly options?: WorkerRuntimeOptions;
}

export interface WorkerImportDatasetRequest {
  readonly kind: 'importDataset';
  readonly requestId: string;
  readonly input: string;
  readonly format: DatasetImportFormat;
  readonly name?: string;
  readonly key?: string;
  readonly types?: string;
}

export interface WorkerDisposeDocumentRequest {
  readonly kind: 'disposeDocument';
  readonly requestId: string;
  readonly uri: string;
  readonly openInstanceId?: string;
}

export interface WorkerStatsRequest {
  readonly kind: 'stats';
  readonly requestId: string;
  readonly doc?: DocumentIdentity;
}

export interface WorkerCancelRequest {
  readonly kind: 'cancel';
  readonly requestId: string;
  readonly targetRequestId: string;
}

export type WorkerRequest =
  | WorkerAnalyzeRequest
  | WorkerCompleteRequest
  | WorkerFormatRequest
  | WorkerRenameRequest
  | WorkerImportDatasetRequest
  | WorkerDisposeDocumentRequest
  | WorkerStatsRequest
  | WorkerCancelRequest;

export interface WorkerSessionStats {
  readonly backend: ResolvedCompilerBackend | 'unknown';
  readonly route?: string;
  readonly fallbackReason?: string;
  readonly activeSessions: number;
  readonly compileCount?: number;
  readonly reusedBlocks?: number;
  readonly lastCompileMs?: number;
}

export interface WorkerSuccessResponse<TPayload = unknown> {
  readonly kind: 'response';
  readonly requestId: string;
  readonly ok: true;
  readonly requestKind: WorkerRequest['kind'];
  readonly doc?: DocumentIdentity;
  readonly payload: TPayload;
  readonly timingMs?: number;
}

export interface WorkerCancelledResponse {
  readonly kind: 'response';
  readonly requestId: string;
  readonly ok: false;
  readonly cancelled: true;
  readonly requestKind: WorkerRequest['kind'];
  readonly doc?: DocumentIdentity;
}

export interface WorkerErrorResponse {
  readonly kind: 'response';
  readonly requestId: string;
  readonly ok: false;
  readonly cancelled?: false;
  readonly requestKind: WorkerRequest['kind'];
  readonly doc?: DocumentIdentity;
  readonly error: ProtocolError;
}

export type WorkerResponse<TPayload = unknown> =
  | WorkerSuccessResponse<TPayload>
  | WorkerCancelledResponse
  | WorkerErrorResponse;

const WORKER_REQUEST_KINDS = new Set<string>([
  'analyze',
  'complete',
  'format',
  'rename',
  'importDataset',
  'disposeDocument',
  'stats',
  'cancel',
]);

function isValidWorkerOptions(value: unknown): value is WorkerRuntimeOptions {
  if (value === undefined) return true;
  if (!isPlainObject(value)) return false;
  if (value.backend !== undefined && value.backend !== 'auto' && value.backend !== 'wasm' && value.backend !== 'js') {
    return false;
  }
  if (value.locale !== undefined && value.locale !== 'en' && value.locale !== 'zh') {
    return false;
  }
  if (value.simulateWasmUnavailable !== undefined && typeof value.simulateWasmUnavailable !== 'boolean') {
    return false;
  }
  if (value.preset !== undefined && value.preset !== 'default' && value.preset !== 'minimal') {
    return false;
  }
  return true;
}

export function isWorkerRequest(value: unknown): value is WorkerRequest {
  if (!isPlainObject(value)) return false;
  if (!isNonEmptyString(value.requestId)) return false;
  if (typeof value.kind !== 'string' || !WORKER_REQUEST_KINDS.has(value.kind)) return false;

  switch (value.kind) {
    case 'analyze':
      return (
        isDocumentIdentity(value.doc) &&
        typeof value.source === 'string' &&
        isValidWorkerOptions(value.options) &&
        (value.reuseSource === undefined || typeof value.reuseSource === 'boolean') &&
        (value.strict === undefined || typeof value.strict === 'boolean')
      );
    case 'complete':
      return (
        isDocumentIdentity(value.doc) &&
        typeof value.source === 'string' &&
        isNonNegativeSafeInt(value.cursorOffset) &&
        (value.includeFunctions === undefined || typeof value.includeFunctions === 'boolean') &&
        isValidWorkerOptions(value.options)
      );
    case 'format':
      return (
        isDocumentIdentity(value.doc) &&
        typeof value.source === 'string' &&
        isValidWorkerOptions(value.options)
      );
    case 'rename':
      return (
        isDocumentIdentity(value.doc) &&
        typeof value.source === 'string' &&
        isNonNegativeSafeInt(value.offset) &&
        isNonEmptyString(value.newName) &&
        isValidWorkerOptions(value.options)
      );
    case 'importDataset':
      return (
        typeof value.input === 'string' &&
        (value.format === 'csv' || value.format === 'json') &&
        (value.name === undefined || typeof value.name === 'string') &&
        (value.key === undefined || typeof value.key === 'string') &&
        (value.types === undefined || typeof value.types === 'string')
      );
    case 'disposeDocument':
      return (
        isNonEmptyString(value.uri) &&
        (value.openInstanceId === undefined || isNonEmptyString(value.openInstanceId))
      );
    case 'stats':
      return value.doc === undefined || isDocumentIdentity(value.doc);
    case 'cancel':
      return isNonEmptyString(value.targetRequestId);
    default:
      return false;
  }
}

export function isWorkerResponse(value: unknown): value is WorkerResponse {
  if (!isPlainObject(value)) return false;
  if (value.kind !== 'response') return false;
  if (!isNonEmptyString(value.requestId)) return false;
  if (typeof value.requestKind !== 'string' || !WORKER_REQUEST_KINDS.has(value.requestKind)) return false;
  if (typeof value.ok !== 'boolean') return false;
  if (value.doc !== undefined && !isDocumentIdentity(value.doc)) return false;

  if (value.ok) {
    return value.timingMs === undefined || isFiniteNumber(value.timingMs);
  }
  if (value.cancelled === true) return true;
  return isProtocolError(value.error);
}

/* ------------------------------------------------------------------ */
/* Host <-> Webview preview message protocol                           */
/* ------------------------------------------------------------------ */

export interface RenderSnapshotMessage {
  readonly type: 'renderSnapshot';
  readonly doc: DocumentIdentity;
  readonly compiled: unknown;
  readonly compiledSourceOmitted?: boolean;
  readonly source: string;
  readonly colorScheme: PreviewColorScheme;
  readonly locale: PreviewLocale;
  readonly stale?: boolean;
  readonly renderState?: PreviewRenderState;
  readonly diagnostics?: readonly unknown[];
  readonly backend?: ResolvedCompilerBackend;
  readonly timingMs?: number;
  readonly maxParentDepth?: number;
}

export interface ApplyDocumentPatchMessage {
  readonly type: 'applyDocumentPatch';
  readonly doc: DocumentIdentity;
  readonly patch: unknown;
  readonly preserveInputs?: boolean;
}

export interface RequestStateSnapshotMessage {
  readonly type: 'requestStateSnapshot';
  readonly requestId: string;
  readonly doc: DocumentIdentity;
}

export interface RevealSourceRangeMessage {
  readonly type: 'revealSourceRange';
  readonly doc: DocumentIdentity;
  readonly range: SourceRange;
}

export interface ThemeChangedMessage {
  readonly type: 'themeChanged';
  readonly colorScheme: PreviewColorScheme;
}

export interface ProjectHostScriptMessage {
  readonly type: 'projectHostScript';
  readonly doc: DocumentIdentity;
  readonly scriptId: string;
  readonly code?: string;
  readonly styles?: string;
}

export interface HostErrorMessage {
  readonly type: 'error';
  readonly doc?: DocumentIdentity;
  readonly error: ProtocolError;
}

export type HostToWebviewMessage =
  | RenderSnapshotMessage
  | ApplyDocumentPatchMessage
  | RequestStateSnapshotMessage
  | RevealSourceRangeMessage
  | ThemeChangedMessage
  | ProjectHostScriptMessage
  | HostErrorMessage;

export interface WebviewReadyMessage {
  readonly type: 'ready';
  readonly protocolVersion: 1;
}

export interface StateSnapshotMessage {
  readonly type: 'stateSnapshot';
  readonly requestId: string;
  readonly doc: DocumentIdentity;
  readonly state: Readonly<Record<string, unknown>>;
}

export interface SourceNavigateMessage {
  readonly type: 'sourceNavigate';
  readonly doc: DocumentIdentity;
  readonly range: SourceRange;
}

export interface OpenRelativeLinkMessage {
  readonly type: 'openRelativeLink';
  readonly doc: DocumentIdentity;
  readonly href: string;
}

export interface WebviewErrorMessage {
  readonly type: 'error';
  readonly doc?: DocumentIdentity;
  readonly error: ProtocolError;
}

export type WebviewToHostMessage =
  | WebviewReadyMessage
  | StateSnapshotMessage
  | SourceNavigateMessage
  | OpenRelativeLinkMessage
  | WebviewErrorMessage;

export function isHostToWebviewMessage(value: unknown): value is HostToWebviewMessage {
  if (!isPlainObject(value) || typeof value.type !== 'string') return false;

  switch (value.type) {
    case 'renderSnapshot':
      return (
        isDocumentIdentity(value.doc) &&
        typeof value.source === 'string' &&
        (value.colorScheme === 'light' || value.colorScheme === 'dark') &&
        (value.locale === 'en' || value.locale === 'zh') &&
        (value.stale === undefined || typeof value.stale === 'boolean') &&
        (value.renderState === undefined ||
          value.renderState === 'normal' ||
          value.renderState === 'recovered' ||
          value.renderState === 'stale-previous') &&
        (value.diagnostics === undefined || Array.isArray(value.diagnostics)) &&
        (value.backend === undefined || value.backend === 'wasm' || value.backend === 'js') &&
        (value.timingMs === undefined || isFiniteNumber(value.timingMs)) &&
        (value.maxParentDepth === undefined || isNonNegativeSafeInt(value.maxParentDepth)) &&
        'compiled' in value
      );
    case 'applyDocumentPatch':
      return (
        isDocumentIdentity(value.doc) &&
        'patch' in value &&
        (value.preserveInputs === undefined || typeof value.preserveInputs === 'boolean')
      );
    case 'requestStateSnapshot':
      return isNonEmptyString(value.requestId) && isDocumentIdentity(value.doc);
    case 'revealSourceRange':
      return isDocumentIdentity(value.doc) && isSourceRange(value.range);
    case 'themeChanged':
      return value.colorScheme === 'light' || value.colorScheme === 'dark';
    case 'projectHostScript':
      return (
        isDocumentIdentity(value.doc) &&
        isNonEmptyString(value.scriptId) &&
        (value.code === undefined || typeof value.code === 'string') &&
        (value.styles === undefined || typeof value.styles === 'string')
      );
    case 'error':
      return (value.doc === undefined || isDocumentIdentity(value.doc)) && isProtocolError(value.error);
    default:
      return false;
  }
}

export function isWebviewToHostMessage(value: unknown): value is WebviewToHostMessage {
  if (!isPlainObject(value) || typeof value.type !== 'string') return false;

  switch (value.type) {
    case 'ready':
      return value.protocolVersion === 1;
    case 'stateSnapshot':
      return (
        isNonEmptyString(value.requestId) &&
        isDocumentIdentity(value.doc) &&
        isPlainObject(value.state)
      );
    case 'sourceNavigate':
      return isDocumentIdentity(value.doc) && isSourceRange(value.range);
    case 'openRelativeLink':
      return isDocumentIdentity(value.doc) && isNonEmptyString(value.href);
    case 'error':
      return (value.doc === undefined || isDocumentIdentity(value.doc)) && isProtocolError(value.error);
    default:
      return false;
  }
}

export type MessageValidationResult<T> =
  | { readonly ok: true; readonly message: T }
  | { readonly ok: false; readonly reason: 'malformed' | 'stale-revision' | 'wrong-document' };

/**
 * Validate an incoming webview message for both shape and active document identity.
 * Rejects spoofed, malformed, cross-document, and stale-revision payloads.
 */
export function validateWebviewMessageForIdentity(
  raw: unknown,
  activeDoc: DocumentIdentity,
): MessageValidationResult<WebviewToHostMessage> {
  if (!isWebviewToHostMessage(raw)) {
    return { ok: false, reason: 'malformed' };
  }
  if (raw.type === 'ready') {
    return { ok: true, message: raw };
  }
  if (raw.doc === undefined) {
    return { ok: true, message: raw };
  }
  if (!sameDocumentSession(activeDoc, raw.doc)) {
    return { ok: false, reason: 'wrong-document' };
  }
  if (raw.doc.revision !== activeDoc.revision) {
    return { ok: false, reason: 'stale-revision' };
  }
  return { ok: true, message: raw };
}
