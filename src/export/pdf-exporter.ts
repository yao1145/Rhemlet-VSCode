/**
 * PDF capability probing and export using `reactive-md/pdf` with Workspace Trust
 * enforcement for custom Chromium executables and atomic output writes.
 *
 * Node-only module.
 */

import {
  checkLocalPdfSupport,
  renderLocalPdf,
  type LocalPdfDiagnostic,
  type LocalPdfOptions,
} from 'reactive-md/pdf';
import { canUseCustomPdfExecutable } from '../core/security';
import {
  exportDocumentToHtml,
  writeFileAtomically,
  type ExportHtmlOptions,
} from './html-exporter';

export interface PdfUnavailableGuidance {
  readonly installPlaywright: string;
  readonly installChromium: string;
  readonly fallbackInstructions: string;
}

export interface PdfCapabilityOptions {
  readonly isTrusted: boolean;
  readonly executablePath?: string;
}

export interface PdfCapabilityResult {
  readonly available: boolean;
  readonly playwrightInstalled: boolean;
  readonly chromiumAvailable: boolean;
  readonly executablePath?: string;
  readonly customExecutableIgnored: boolean;
  readonly customExecutableIgnoredReason?: string;
  readonly reason?: string;
  readonly guidance?: PdfUnavailableGuidance;
}

export class PdfUnavailableError extends Error {
  readonly capability: PdfCapabilityResult;

  constructor(message: string, capability: PdfCapabilityResult) {
    super(message);
    this.name = 'PdfUnavailableError';
    this.capability = capability;
  }
}

export interface ExportPdfOptions extends Omit<ExportHtmlOptions, 'mode' | 'outputPath'> {
  readonly isTrusted: boolean;
  readonly executablePath?: string;
  readonly format?: string;
  readonly landscape?: boolean;
  readonly margin?: LocalPdfOptions['margin'];
  readonly printBackground?: boolean;
  readonly strict?: boolean;
  readonly outputPath?: string;
  readonly onDiagnostic?: (diagnostic: LocalPdfDiagnostic) => void;
}

export interface ExportPdfResult {
  readonly bytes: Uint8Array;
  readonly diagnostics: readonly LocalPdfDiagnostic[];
  readonly html: string;
  readonly capability: PdfCapabilityResult;
  readonly outputPath?: string;
}

const DEFAULT_GUIDANCE: PdfUnavailableGuidance = Object.freeze({
  installPlaywright: 'npm install playwright',
  installChromium: 'npx playwright install chromium',
  fallbackInstructions:
    'Export Static HTML ("ReactiveMD: Export Static HTML") and print the file to PDF from your browser (Ctrl+P / Cmd+P).',
});

/**
 * Check whether Playwright and a Chromium executable are available for PDF
 * export. Custom `executablePath` values are strictly ignored in Restricted Mode.
 */
export async function probePdfCapability(
  options: PdfCapabilityOptions,
): Promise<PdfCapabilityResult> {
  const requested =
    typeof options.executablePath === 'string' && options.executablePath.trim().length > 0
      ? options.executablePath.trim()
      : undefined;

  let effectiveExecutablePath: string | undefined;
  let customExecutableIgnored = false;
  let customExecutableIgnoredReason: string | undefined;

  if (requested !== undefined) {
    if (!canUseCustomPdfExecutable(options.isTrusted)) {
      customExecutableIgnored = true;
      customExecutableIgnoredReason =
        'Custom PDF browser executables are disabled in Restricted Mode. Trust this workspace to use reactiveMd.pdf.executablePath.';
      effectiveExecutablePath = undefined;
    } else {
      effectiveExecutablePath = requested;
    }
  }

  const report = await checkLocalPdfSupport(
    effectiveExecutablePath ? { executablePath: effectiveExecutablePath } : undefined,
  );

  if (report.available) {
    return Object.freeze({
      available: true,
      playwrightInstalled: report.playwrightInstalled,
      chromiumAvailable: report.chromiumAvailable,
      ...(report.executablePath ? { executablePath: report.executablePath } : {}),
      customExecutableIgnored,
      ...(customExecutableIgnoredReason ? { customExecutableIgnoredReason } : {}),
    });
  }

  const reasonParts: string[] = [];
  if (customExecutableIgnoredReason) {
    reasonParts.push(customExecutableIgnoredReason);
  }
  if (report.reason) {
    reasonParts.push(report.reason);
  }

  return Object.freeze({
    available: false,
    playwrightInstalled: report.playwrightInstalled,
    chromiumAvailable: report.chromiumAvailable,
    ...(report.executablePath ? { executablePath: report.executablePath } : {}),
    customExecutableIgnored,
    ...(customExecutableIgnoredReason ? { customExecutableIgnoredReason } : {}),
    reason: reasonParts.join(' ') || 'PDF export runtime is unavailable.',
    guidance: DEFAULT_GUIDANCE,
  });
}

/**
 * Probe PDF availability, generate self-contained Static HTML via
 * `exportDocumentToHtml`, render it to PDF via `renderLocalPdf`, and optionally
 * write the bytes atomically to `options.outputPath`.
 */
export async function exportDocumentToPdf(options: ExportPdfOptions): Promise<ExportPdfResult> {
  const capability = await probePdfCapability({
    isTrusted: options.isTrusted,
    executablePath: options.executablePath,
  });

  if (!capability.available) {
    throw new PdfUnavailableError(
      `${capability.reason ?? 'PDF export is unavailable.'} Fallback: ${DEFAULT_GUIDANCE.fallbackInstructions}`,
      capability,
    );
  }

  const htmlResult = await exportDocumentToHtml({
    ...options,
    mode: 'static',
    outputPath: undefined,
  });

  const diagnostics: LocalPdfDiagnostic[] = [];
  const bytes = await renderLocalPdf(htmlResult.html, {
    format: options.format,
    landscape: options.landscape,
    margin: options.margin,
    printBackground: options.printBackground ?? true,
    ...(capability.executablePath ? { executablePath: capability.executablePath } : {}),
    strict: options.strict,
    onDiagnostic: (diagnostic) => {
      diagnostics.push(diagnostic);
      options.onDiagnostic?.(diagnostic);
    },
  });

  if (options.outputPath) {
    await writeFileAtomically(options.outputPath, bytes);
  }

  return {
    bytes,
    diagnostics: Object.freeze(diagnostics),
    html: htmlResult.html,
    capability,
    ...(options.outputPath ? { outputPath: options.outputPath } : {}),
  };
}
