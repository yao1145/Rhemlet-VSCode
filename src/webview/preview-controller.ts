/**
 * Testable runtime & state controller for the Rhemlet VS Code preview webview.
 *
 * Pure TypeScript with zero React or `vscode` dependencies so it can be unit
 * tested directly in Vitest while driving `<LocalDocumentView>` in `main.tsx`.
 */

import {
  captureLocalMacroState,
  createLocalRuntime,
  exportLocalState,
  notifyLocalRuntime,
  updateLocalRuntime,
  type LocalDocument,
  type LocalRuntime,
} from '@rhemlet/engine';
import type { LocalImageResolver, LocalUrlPolicy } from '@rhemlet/engine/react';
import { buildLineIndex, positionAt, type SourceRange } from '../core/position';
import {
  sameDocumentSession,
  type DocumentIdentity,
  type PreviewColorScheme,
  type PreviewLocale,
  type PreviewRenderState,
  type ProtocolError,
  type RenderSnapshotMessage,
  type RequestStateSnapshotMessage,
  type StateSnapshotMessage,
} from '../core/protocol';

export interface PreviewDiagnosticItem {
  readonly code: string;
  readonly message: string;
  readonly severity: 'error' | 'warning';
  readonly range?: SourceRange;
}

export interface PreviewState {
  readonly doc: DocumentIdentity | null;
  readonly document: LocalDocument | null;
  readonly runtime: LocalRuntime | null;
  readonly source: string;
  readonly colorScheme: PreviewColorScheme;
  readonly locale: PreviewLocale;
  readonly renderState: PreviewRenderState;
  readonly stale: boolean;
  readonly diagnostics: readonly PreviewDiagnosticItem[];
  readonly hostError: ProtocolError | null;
  readonly assetUris: Readonly<Record<string, string>>;
  readonly maxParentDepth: number;
  readonly backend?: 'wasm' | 'js';
  readonly timingMs?: number;
  readonly runtimeGeneration: number;
}

export interface AssetResolvers {
  readonly urlPolicy: LocalUrlPolicy;
  readonly imageResolver: LocalImageResolver;
}

export interface AssetResolverOptions {
  /** Maximum upward `..` directory levels permitted for relative links (within workspace root). */
  readonly maxParentDepth?: number;
}

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const DRIVE_LETTER_RE = /^[a-zA-Z]:/;
const ALLOWED_RASTER_DATA_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i;
const ALLOWED_REMOTE_IMAGE_SCHEME_RE = /^https?:/i;
const ALLOWED_LINK_SCHEME_RE = /^(?:https?|mailto|tel):/i;
const SVG_EXT_RE = /\.svgz?$/i;

export function isAllowedLinkScheme(url: string): boolean {
  return typeof url === 'string' && ALLOWED_LINK_SCHEME_RE.test(url.trim());
}

/**
 * Validate a relative document link (e.g. `local-guide-ch.md`, `./guide.md`,
 * `sub/doc.md#section`, or `../reference/doc.md` when within `maxParentDepth`).
 */
export function isSafeRelativeLink(rawUrl: string, maxParentDepth = 0): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) return false;
  if (trimmed.includes('\\') || DRIVE_LETTER_RE.test(trimmed)) return false;
  if (trimmed.startsWith('//') || SCHEME_RE.test(trimmed.replace(/[\u0000- ]+/g, ''))) {
    return false;
  }
  const pathPart = trimmed.split(/[?#]/, 1)[0];
  if (pathPart.length === 0 || pathPart.startsWith('/') || pathPart.endsWith('/')) {
    return false;
  }

  const safeMaxParentDepth =
    Number.isSafeInteger(maxParentDepth) && maxParentDepth > 0 ? maxParentDepth : 0;
  let depth = 0;
  let lastSegment = '';
  for (const rawSegment of pathPart.split('/')) {
    if (rawSegment === '') continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return false;
    }
    if (CONTROL_CHAR_RE.test(decoded) || decoded.includes('/') || decoded.includes('\\')) {
      return false;
    }
    lastSegment = decoded;
    if (decoded === '.') continue;
    if (decoded === '..') {
      depth -= 1;
      if (depth < -safeMaxParentDepth) return false;
    } else {
      depth += 1;
    }
  }
  return lastSegment.length > 0 && lastSegment !== '.' && lastSegment !== '..';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isCompiledLocalDocument(value: unknown): value is LocalDocument {
  if (!isPlainRecord(value)) return false;
  return (
    value.syntax === 'local' &&
    typeof value.source === 'string' &&
    Array.isArray(value.nodes) &&
    isPlainRecord(value.initialState) &&
    isPlainRecord(value.bindings)
  );
}

export function normalizePreviewDiagnostics(
  raw: readonly unknown[] | undefined,
): PreviewDiagnosticItem[] {
  if (!Array.isArray(raw)) return [];
  const items: PreviewDiagnosticItem[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    const code = typeof entry.code === 'string' ? entry.code : 'diagnostic';
    const message = typeof entry.message === 'string' ? entry.message : '';
    const severity = entry.severity === 'warning' ? 'warning' : 'error';
    let range: SourceRange | undefined;
    if (isPlainRecord(entry.range)) {
      const start = entry.range.start;
      const end = entry.range.end;
      if (
        typeof start === 'number' &&
        typeof end === 'number' &&
        Number.isSafeInteger(start) &&
        Number.isSafeInteger(end) &&
        start >= 0 &&
        end >= start
      ) {
        range = { start, end };
      }
    }
    if (message.length > 0 || code.length > 0) {
      items.push({ code, message, severity, ...(range ? { range } : {}) });
    }
  }
  return items;
}

function normalizeAssetUriMap(input: unknown): Record<string, string> {
  if (!isPlainRecord(input)) return {};
  const map: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string' && value.length > 0 && !CONTROL_CHAR_RE.test(key) && !CONTROL_CHAR_RE.test(value)) {
      map[key] = value;
    }
  }
  return map;
}

export function extractAssetUris(message: RenderSnapshotMessage): Record<string, string> {
  const fromMessage = (message as { readonly assetUris?: unknown }).assetUris;
  if (isPlainRecord(fromMessage)) {
    return normalizeAssetUriMap(fromMessage);
  }
  if (isPlainRecord(message.compiled)) {
    const fromCompiled = (message.compiled as { readonly assetUris?: unknown }).assetUris;
    if (isPlainRecord(fromCompiled)) {
      return normalizeAssetUriMap(fromCompiled);
    }
  }
  return {};
}

function stripLeadingDotSlash(ref: string): string {
  return ref.startsWith('./') ? ref.slice(2) : ref;
}

function isSafeRelativeRef(rawRef: string): boolean {
  if (rawRef.length === 0 || CONTROL_CHAR_RE.test(rawRef)) return false;
  if (rawRef.includes('\\') || DRIVE_LETTER_RE.test(rawRef)) return false;
  if (rawRef.startsWith('//') || SCHEME_RE.test(rawRef)) return false;
  const stripped = rawRef.split(/[?#]/, 1)[0];
  if (stripped.length === 0 || stripped.startsWith('/')) return false;
  const segments = stripped.split('/');
  if (segments.some((seg) => seg === '..')) return false;
  if (SVG_EXT_RE.test(stripped)) return false;
  return true;
}

function lookupAssetUri(
  rawUrl: string,
  assetUris: Readonly<Record<string, string>>,
): string | null {
  if (!isSafeRelativeRef(rawUrl)) return null;
  if (Object.hasOwn(assetUris, rawUrl)) {
    return assetUris[rawUrl] ?? null;
  }
  const withoutDot = stripLeadingDotSlash(rawUrl);
  if (Object.hasOwn(assetUris, withoutDot)) {
    return assetUris[withoutDot] ?? null;
  }
  const withDot = `./${withoutDot}`;
  if (Object.hasOwn(assetUris, withDot)) {
    return assetUris[withDot] ?? null;
  }
  const stripped = rawUrl.split(/[?#]/, 1)[0];
  if (Object.hasOwn(assetUris, stripped)) {
    return assetUris[stripped] ?? null;
  }
  const strippedWithoutDot = stripLeadingDotSlash(stripped);
  if (Object.hasOwn(assetUris, strippedWithoutDot)) {
    return assetUris[strippedWithoutDot] ?? null;
  }
  const strippedWithDot = `./${strippedWithoutDot}`;
  if (Object.hasOwn(assetUris, strippedWithDot)) {
    return assetUris[strippedWithDot] ?? null;
  }
  return null;
}

/**
 * Build `urlPolicy` and `imageResolver` for `<LocalDocumentView>` so mapped
 * relative images resolve to VS Code `asWebviewUri` strings and safe relative
 * document links remain navigable while unauthorized schemes, escaping
 * traversal paths, SVG files, and unmapped local images are rejected.
 */
export function createAssetResolvers(
  assetUris: Readonly<Record<string, string>>,
  options?: AssetResolverOptions,
): AssetResolvers {
  const maxParentDepth =
    options?.maxParentDepth !== undefined &&
    Number.isSafeInteger(options.maxParentDepth) &&
    options.maxParentDepth > 0
      ? options.maxParentDepth
      : 0;

  const urlPolicy: LocalUrlPolicy = (url, kind) => {
    if (typeof url !== 'string' || url.length === 0 || CONTROL_CHAR_RE.test(url)) {
      return false;
    }
    if (kind === 'link') {
      if (url.startsWith('#')) return true;
      if (ALLOWED_LINK_SCHEME_RE.test(url)) return true;
      return isSafeRelativeLink(url, maxParentDepth);
    }
    // kind === 'image'
    if (ALLOWED_RASTER_DATA_RE.test(url)) return true;
    if (lookupAssetUri(url, assetUris) !== null) {
      return true;
    }
    if (ALLOWED_REMOTE_IMAGE_SCHEME_RE.test(url)) {
      return true;
    }
    return false;
  };

  const imageResolver: LocalImageResolver = (url) => {
    if (typeof url !== 'string' || url.length === 0 || CONTROL_CHAR_RE.test(url)) {
      return null;
    }
    if (ALLOWED_RASTER_DATA_RE.test(url)) return url;
    const mapped = lookupAssetUri(url, assetUris);
    if (mapped !== null) {
      return mapped;
    }
    if (ALLOWED_REMOTE_IMAGE_SCHEME_RE.test(url)) {
      return url;
    }
    return null;
  };

  return { urlPolicy, imageResolver };
}

function createInitialState(): PreviewState {
  return {
    doc: null,
    document: null,
    runtime: null,
    source: '',
    colorScheme: 'light',
    locale: 'en',
    renderState: 'normal',
    stale: false,
    diagnostics: [],
    hostError: null,
    assetUris: {},
    maxParentDepth: 0,
    runtimeGeneration: 0,
  };
}

export class PreviewController {
  private state: PreviewState = createInitialState();
  private readonly listeners = new Set<() => void>();
  private runtimeDisposed = false;

  getState(): PreviewState {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private disposeRuntime(): void {
    const rt = this.state.runtime;
    if (rt && !this.runtimeDisposed) {
      this.runtimeDisposed = true;
      try {
        rt.dispose();
      } catch {
        // Ignore disposal errors from already-torn-down runtimes.
      }
    }
  }

  private createFreshRuntime(doc: DocumentIdentity, compiled: LocalDocument): LocalRuntime {
    this.runtimeDisposed = false;
    return createLocalRuntime(compiled, {
      configKey: doc.hostConfigKey,
    });
  }

  private applyCompiledSnapshot(
    prev: PreviewState,
    isSameSession: boolean,
    message: RenderSnapshotMessage,
    nextCompiled: LocalDocument,
    renderState: 'normal' | 'recovered',
    diagnostics: readonly PreviewDiagnosticItem[],
    assetUris: Readonly<Record<string, string>>,
    maxParentDepth: number,
  ): PreviewState {
    if (isSameSession && prev.runtime) {
      const update = updateLocalRuntime(prev.runtime, nextCompiled, { notify: false });
      if (update.ok) {
        notifyLocalRuntime(prev.runtime);
        this.state = {
          doc: message.doc,
          document: nextCompiled,
          runtime: prev.runtime,
          source: message.source,
          colorScheme: message.colorScheme,
          locale: message.locale,
          renderState,
          stale: false,
          diagnostics,
          hostError: null,
          assetUris,
          maxParentDepth,
          backend: message.backend,
          timingMs: message.timingMs,
          runtimeGeneration: prev.runtimeGeneration,
        };
        this.emit();
        return this.state;
      }
    }

    this.disposeRuntime();
    const freshRuntime = this.createFreshRuntime(message.doc, nextCompiled);
    this.state = {
      doc: message.doc,
      document: nextCompiled,
      runtime: freshRuntime,
      source: message.source,
      colorScheme: message.colorScheme,
      locale: message.locale,
      renderState,
      stale: false,
      diagnostics,
      hostError: null,
      assetUris,
      maxParentDepth,
      backend: message.backend,
      timingMs: message.timingMs,
      runtimeGeneration: prev.runtimeGeneration + 1,
    };
    this.emit();
    return this.state;
  }

  /**
   * Apply a `renderSnapshot` message from the extension host.
   *
   * - `normal`: update/create `LocalRuntime` from `compiled`, clear stale/recovery error state.
   * - `recovered`: update/create `LocalRuntime` from tolerant `compiled` and surface diagnostics.
   * - `stale-previous`: keep last-known-good `LocalDocument` + `LocalRuntime` alive when present
   *   for the same session; fall back to `recovered` when no previous preview exists and a valid
   *   tolerant document is supplied; otherwise render the error state.
   * - Changing `uri`, `openInstanceId`, `configKey`, or `hostConfigKey` disposes the old runtime
   *   and mounts a fresh one.
   */
  applyRenderSnapshot(message: RenderSnapshotMessage): PreviewState {
    const prev = this.state;
    const isSameSession = prev.doc !== null && sameDocumentSession(prev.doc, message.doc);

    // Drop strictly older revisions from the same session.
    if (isSameSession && prev.doc !== null && message.doc.revision < prev.doc.revision) {
      return this.state;
    }

    const diagnostics = normalizePreviewDiagnostics(message.diagnostics);
    const assetUris = extractAssetUris(message);
    const maxParentDepth =
      typeof message.maxParentDepth === 'number' &&
      Number.isSafeInteger(message.maxParentDepth) &&
      message.maxParentDepth >= 0
        ? message.maxParentDepth
        : isSameSession
          ? prev.maxParentDepth
          : 0;
    let nextCompiled = isCompiledLocalDocument(message.compiled) ? message.compiled : null;
    if (nextCompiled && message.compiledSourceOmitted) {
      nextCompiled = { ...nextCompiled, source: message.source };
    }
    const effectiveState: PreviewRenderState =
      message.renderState ?? (message.stale === true ? 'stale-previous' : 'normal');

    if (effectiveState === 'stale-previous') {
      if (isSameSession && prev.runtime && prev.document) {
        this.state = {
          ...prev,
          doc: message.doc,
          source: message.source,
          colorScheme: message.colorScheme,
          locale: message.locale,
          renderState: 'stale-previous',
          stale: true,
          diagnostics,
          hostError: null,
          maxParentDepth,
          ...(message.backend !== undefined ? { backend: message.backend } : {}),
          ...(message.timingMs !== undefined ? { timingMs: message.timingMs } : {}),
        };
        this.emit();
        return this.state;
      }

      // No previous valid preview for this session: render tolerant AST as recovered if available.
      if (nextCompiled) {
        return this.applyCompiledSnapshot(
          prev,
          isSameSession,
          message,
          nextCompiled,
          'recovered',
          diagnostics,
          assetUris,
          maxParentDepth,
        );
      }

      if (!isSameSession) {
        this.disposeRuntime();
      }
      this.state = {
        doc: message.doc,
        document: null,
        runtime: null,
        source: message.source,
        colorScheme: message.colorScheme,
        locale: message.locale,
        renderState: 'stale-previous',
        stale: true,
        diagnostics,
        hostError: null,
        assetUris,
        maxParentDepth,
        backend: message.backend,
        timingMs: message.timingMs,
        runtimeGeneration: prev.runtimeGeneration + (prev.runtime ? 1 : 0),
      };
      this.emit();
      return this.state;
    }

    if (!nextCompiled) {
      // Malformed/empty compiled payload for normal/recovered: preserve any existing session runtime.
      if (isSameSession && prev.runtime && prev.document) {
        this.state = {
          ...prev,
          doc: message.doc,
          colorScheme: message.colorScheme,
          locale: message.locale,
          renderState: 'stale-previous',
          stale: true,
          diagnostics,
          maxParentDepth,
          hostError: {
            code: 'preview.invalid-document',
            message: 'Received an invalid compiled Rhemlet document snapshot.',
            recoverable: true,
          },
        };
        this.emit();
        return this.state;
      }
      if (!isSameSession) {
        this.disposeRuntime();
      }
      this.state = {
        doc: message.doc,
        document: null,
        runtime: null,
        source: message.source,
        colorScheme: message.colorScheme,
        locale: message.locale,
        renderState: 'normal',
        stale: false,
        diagnostics,
        hostError: {
          code: 'preview.invalid-document',
          message: 'Received an invalid compiled Rhemlet document snapshot.',
          recoverable: true,
        },
        assetUris,
        maxParentDepth,
        backend: message.backend,
        timingMs: message.timingMs,
        runtimeGeneration: prev.runtimeGeneration + (prev.runtime ? 1 : 0),
      };
      this.emit();
      return this.state;
    }

    return this.applyCompiledSnapshot(
      prev,
      isSameSession,
      message,
      nextCompiled,
      effectiveState,
      diagnostics,
      assetUris,
      maxParentDepth,
    );
  }

  setColorScheme(colorScheme: PreviewColorScheme): void {
    if (this.state.colorScheme === colorScheme) return;
    this.state = { ...this.state, colorScheme };
    this.emit();
  }

  setHostError(error: ProtocolError, doc?: DocumentIdentity): void {
    if (doc && this.state.doc && !sameDocumentSession(this.state.doc, doc)) {
      return;
    }
    this.state = { ...this.state, hostError: error };
    this.emit();
  }

  /**
   * Flush pending component state and capture a complete state snapshot tagged
   * with the exact current `DocumentIdentity`. Returns `null` if no matching
   * live runtime is active or the request targets a different session/revision.
   */
  captureStateSnapshot(request: RequestStateSnapshotMessage): StateSnapshotMessage | null {
    const { doc, runtime } = this.state;
    if (!doc || !runtime) return null;
    if (!sameDocumentSession(doc, request.doc)) return null;
    if (request.doc.revision < doc.revision) return null;

    try {
      runtime.services?.state?.flush();
    } catch {
      // Best-effort flush.
    }

    const parameters = runtime.getParameters();
    const snapshot: Record<string, unknown> = { parameters };

    try {
      snapshot.stateFile = exportLocalState(runtime);
    } catch {
      // Keep parameters even if state file export fails.
    }

    try {
      const macroState = captureLocalMacroState(runtime);
      if (macroState !== undefined) {
        snapshot.macroState = macroState;
      }
    } catch {
      // Macro state is optional; omit gracefully when unavailable.
    }

    try {
      const registry = runtime.services?.state;
      if (registry) {
        // Incremental edits retain the registry created for the first source digest.
        snapshot.documentId = registry.documentId;
        snapshot.componentState = registry.snapshot();
      }
    } catch {
      // Component state is optional; omit gracefully when unavailable.
    }

    return {
      type: 'stateSnapshot',
      requestId: request.requestId,
      doc: request.doc,
      state: snapshot,
    };
  }

  dispose(): void {
    this.disposeRuntime();
    this.listeners.clear();
  }
}

/* ------------------------------------------------------------------ */
/* Source -> Preview element lookup & highlight helper                 */
/* ------------------------------------------------------------------ */

const HIGHLIGHT_CLASS = 'rhm-source-reveal-highlight';
const HIGHLIGHT_DURATION_MS = 1400;

interface ParsedSourceCandidate {
  readonly element: HTMLElement;
  readonly start: number;
  readonly end: number;
  readonly span: number;
  readonly strictContains: boolean;
}

function parseSourceRangeElement(element: Element): { start: number; end: number } | null {
  const rawStart = element.getAttribute('data-rhm-source-start');
  const rawEnd = element.getAttribute('data-rhm-source-end');
  if (rawStart === null || rawEnd === null || rawStart === '' || rawEnd === '') return null;
  const start = Number(rawStart);
  const end = Number(rawEnd);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
    return null;
  }
  return { start, end };
}

/**
 * Find the narrowest `[data-rhm-source-start][data-rhm-source-end]` DOM element
 * containing `range.start`, falling back to the closest preceding block (or
 * closest following block when the cursor precedes all blocks).
 */
export function findBestSourceElement(
  container: ParentNode,
  range: SourceRange,
): HTMLElement | null {
  const nodes = container.querySelectorAll('[data-rhm-source-start][data-rhm-source-end]');
  const target = range.start;

  let bestContaining: ParsedSourceCandidate | null = null;
  let bestPreceding: ParsedSourceCandidate | null = null;
  let bestFollowing: ParsedSourceCandidate | null = null;

  for (const node of nodes) {
    if (!(node instanceof HTMLElement)) continue;
    const parsed = parseSourceRangeElement(node);
    if (!parsed) continue;
    const span = parsed.end - parsed.start;

    if (parsed.start <= target && target <= parsed.end) {
      const strictContains = target < parsed.end;
      const candidate: ParsedSourceCandidate = {
        element: node,
        start: parsed.start,
        end: parsed.end,
        span,
        strictContains,
      };
      if (!bestContaining) {
        bestContaining = candidate;
      } else if (candidate.span < bestContaining.span) {
        bestContaining = candidate;
      } else if (candidate.span === bestContaining.span) {
        if (candidate.strictContains && !bestContaining.strictContains) {
          bestContaining = candidate;
        } else if (
          candidate.strictContains === bestContaining.strictContains &&
          bestContaining.element.contains(candidate.element)
        ) {
          bestContaining = candidate;
        }
      }
      continue;
    }

    if (parsed.end <= target) {
      const candidate: ParsedSourceCandidate = {
        element: node,
        start: parsed.start,
        end: parsed.end,
        span,
        strictContains: false,
      };
      if (
        !bestPreceding ||
        candidate.end > bestPreceding.end ||
        (candidate.end === bestPreceding.end && candidate.span < bestPreceding.span)
      ) {
        bestPreceding = candidate;
      }
      continue;
    }

    const candidate: ParsedSourceCandidate = {
      element: node,
      start: parsed.start,
      end: parsed.end,
      span,
      strictContains: false,
    };
    if (
      !bestFollowing ||
      candidate.start < bestFollowing.start ||
      (candidate.start === bestFollowing.start && candidate.span < bestFollowing.span)
    ) {
      bestFollowing = candidate;
    }
  }

  return bestContaining?.element ?? bestPreceding?.element ?? bestFollowing?.element ?? null;
}

// A Markdown paragraph can span many authored lines. Resolve just the paragraph
// being navigated, using explicit breaks so visual wrapping never changes a jump.
function proseLines(paragraph: HTMLElement, source: string) {
  if (!paragraph.matches('p[data-rhm-source-type="paragraph"]')) return null;
  const range = parseSourceRangeElement(paragraph);
  if (!range || range.end > source.length) return null;
  const breaks = paragraph.querySelectorAll<HTMLBRElement>(':scope > br');
  if (!breaks.length) return null;
  const index = buildLineIndex(source.slice(range.start, range.end));
  // Multiline inline syntax can consume newlines without rendering a break.
  if (index.lineStarts.length !== breaks.length + 1) return null;
  return { range, breaks, index };
}

export function clickedProseRange(event: MouseEvent, source: string): SourceRange | undefined {
  const origin = event.target;
  if (!(origin instanceof Element)) return;
  const paragraph = origin.closest('p');
  const lines = paragraph && proseLines(paragraph, source);
  if (!lines) return;

  const { range, breaks, index } = lines;
  let line = 0;
  for (const br of breaks) {
    // Clicks in the empty space after a short line land on the paragraph itself.
    const beforeClick = origin === paragraph
      ? br.getBoundingClientRect().bottom < event.clientY
      : Boolean(br.compareDocumentPosition(origin) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (!beforeClick) break;
    line++;
  }
  const next = index.lineStarts[line + 1] ?? index.textLength;
  return {
    start: range.start + index.lineStarts[line],
    end: range.start + next - index.lineBreakLengths[line],
  };
}

function proseLineElements(block: HTMLElement, source: string, offset: number): HTMLElement[] {
  const lines = proseLines(block, source);
  if (!lines) return [block];
  const { range, breaks, index } = lines;
  const { line } = positionAt(index, offset - range.start);
  const elements: HTMLElement[] = [];
  let child = line === 0 ? block.firstElementChild : breaks[line - 1].nextElementSibling;
  while (child && child !== breaks[line]) {
    if (child instanceof HTMLElement) elements.push(child);
    child = child.nextElementSibling;
  }
  return elements.length ? elements : [block];
}

let activeHighlights: HTMLElement[] = [];
let activeHighlightTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Scroll the best matching DOM element for `range` into view and apply
 * a brief highlight animation class.
 */
export function revealSourceRange(
  container: ParentNode | null,
  range: SourceRange,
  source = '',
): HTMLElement | null {
  if (!container) return null;
  const block = findBestSourceElement(container, range);
  if (!block) return null;
  const elements = proseLineElements(block, source, range.start);
  const target = elements[0];

  if (activeHighlightTimer !== null) {
    globalThis.clearTimeout(activeHighlightTimer);
    activeHighlightTimer = null;
  }
  for (const element of activeHighlights) element.classList.remove(HIGHLIGHT_CLASS);

  if (typeof target.scrollIntoView === 'function') {
    // Deferred paragraphs change height during a long animated scroll.
    const behavior = target.closest('[data-rhm-long-prose]') ? 'instant' : 'smooth';
    target.scrollIntoView({ behavior, block: 'center' });
  }

  // Restart CSS animation if re-triggered on the same element.
  void target.offsetWidth;
  for (const element of elements) element.classList.add(HIGHLIGHT_CLASS);
  activeHighlights = elements;

  activeHighlightTimer = globalThis.setTimeout(() => {
    for (const element of activeHighlights) element.classList.remove(HIGHLIGHT_CLASS);
    activeHighlights = [];
    activeHighlightTimer = null;
  }, HIGHLIGHT_DURATION_MS);

  return target;
}
