/**
 * Diagnostic normalization, merging, deduplication, and macro related-range
 * mapping shared by the host and worker. Zero `vscode` or Node dependencies.
 */

import type { SourceRange } from './position';
import { normalizeSourceRange } from './position';

export type DiagnosticSource = 'authoring' | 'compiler' | 'host';
export type DiagnosticSeverity = 'error' | 'warning';
export type DiagnosticRelatedRole = 'definition' | 'use';

export interface EngineDiagnosticRelatedRange {
  readonly role: DiagnosticRelatedRole;
  readonly range: SourceRange;
}

/**
 * Structural match for `Diagnostic` exported by `@rhemlet/engine/authoring` and
 * `@rhemlet/engine/compiler/session`.
 */
export interface EngineDiagnosticLike {
  readonly code: string;
  readonly message: string;
  readonly severity: DiagnosticSeverity;
  readonly range: SourceRange;
  readonly relatedRanges?: readonly EngineDiagnosticRelatedRange[];
  readonly line?: number;
  readonly column?: number;
  readonly messageKey?: string;
  readonly phase?: string;
  readonly recoverable?: boolean;
}

export interface DiagnosticRelatedInfo {
  readonly role: DiagnosticRelatedRole;
  readonly range: SourceRange;
  readonly message: string;
}

export interface UnifiedDiagnostic {
  readonly source: DiagnosticSource;
  readonly code: string;
  readonly message: string;
  readonly severity: DiagnosticSeverity;
  readonly range: SourceRange;
  readonly relatedInformation: readonly DiagnosticRelatedInfo[];
  readonly phase?: string;
  readonly recoverable?: boolean;
  readonly messageKey?: string;
}

function relatedMessageForRole(role: DiagnosticRelatedRole, code: string): string {
  if (role === 'definition') {
    return `Macro definition referenced by ${code}`;
  }
  return `Macro call site (<use>) referenced by ${code}`;
}

export function normalizeDiagnostic(
  raw: EngineDiagnosticLike,
  source: DiagnosticSource,
  textLength?: number,
): UnifiedDiagnostic {
  const clamp = (r: SourceRange): SourceRange =>
    textLength === undefined
      ? {
          start: Math.max(0, Math.trunc(r.start)),
          end: Math.max(Math.max(0, Math.trunc(r.start)), Math.trunc(r.end)),
        }
      : normalizeSourceRange(r, textLength);

  const relatedInformation: DiagnosticRelatedInfo[] = (raw.relatedRanges ?? []).map((item) => ({
    role: item.role,
    range: clamp(item.range),
    message: relatedMessageForRole(item.role, raw.code),
  }));

  return {
    source,
    code: raw.code,
    message: raw.message,
    severity: raw.severity,
    range: clamp(raw.range),
    relatedInformation,
    ...(raw.phase === undefined ? {} : { phase: raw.phase }),
    ...(raw.recoverable === undefined ? {} : { recoverable: raw.recoverable }),
    ...(raw.messageKey === undefined ? {} : { messageKey: raw.messageKey }),
  };
}

function diagnosticDedupKey(diag: UnifiedDiagnostic): string {
  return `${diag.source}\0${diag.code}\0${diag.range.start}\0${diag.range.end}\0${diag.message}`;
}

function compareDiagnostics(a: UnifiedDiagnostic, b: UnifiedDiagnostic): number {
  if (a.range.start !== b.range.start) return a.range.start - b.range.start;
  if (a.range.end !== b.range.end) return a.range.end - b.range.end;
  if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1;
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  if (a.message !== b.message) return a.message < b.message ? -1 : 1;
  return a.source < b.source ? -1 : a.source > b.source ? 1 : 0;
}

export interface MergeDiagnosticsInput {
  readonly authoring?: readonly EngineDiagnosticLike[];
  readonly compiler?: readonly EngineDiagnosticLike[];
  readonly host?: readonly EngineDiagnosticLike[];
  readonly textLength?: number;
}

/**
 * Merge authoring, compiler, and host diagnostics; deduplicate by
 * `(source, code, range, message)`; convert `relatedRanges` into structured
 * related info; and sort deterministically by source location and severity.
 */
export function mergeDiagnostics(input: MergeDiagnosticsInput): UnifiedDiagnostic[] {
  const seen = new Set<string>();
  const merged: UnifiedDiagnostic[] = [];

  const pushAll = (items: readonly EngineDiagnosticLike[] | undefined, source: DiagnosticSource) => {
    if (!items) return;
    for (const item of items) {
      const normalized = normalizeDiagnostic(item, source, input.textLength);
      const key = diagnosticDedupKey(normalized);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(normalized);
    }
  };

  pushAll(input.authoring, 'authoring');
  pushAll(input.compiler, 'compiler');
  pushAll(input.host, 'host');

  merged.sort(compareDiagnostics);
  return merged;
}
