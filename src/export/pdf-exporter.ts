/**
 * PDF capability probing and export using `@rhemlet/engine/pdf` with bundled
 * `playwright-core` resolution, automatic local Chrome / Edge / Chromium
 * detection, Workspace Trust enforcement for custom executables and workspace
 * driver resolution, and atomic output writes.
 *
 * Node-only module.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkLocalPdfSupport,
  renderLocalPdf,
  type LocalPdfDiagnostic,
  type LocalPdfOptions,
  type LocalPlaywrightApi,
  type LocalPlaywrightSource,
} from '@rhemlet/engine/pdf';
import { writeFileAtomically } from '../core/file-io';
import { canUseCustomPdfExecutable } from '../core/security';
import {
  exportDocumentToHtml,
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
  readonly workspaceRoot?: string;
  readonly playwright?: LocalPlaywrightSource;
}

export interface PdfCapabilityResult {
  readonly available: boolean;
  readonly playwrightInstalled: boolean;
  readonly chromiumAvailable: boolean;
  readonly executablePath?: string;
  readonly detectedBrowser?: boolean;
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
  readonly workspaceRoot?: string;
  readonly playwright?: LocalPlaywrightSource;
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
  installPlaywright:
    'Bundled with Rhemlet (playwright-core); no separate Playwright installation is required.',
  installChromium:
    'Install Chrome, Edge, or Chromium locally, run "npx playwright install chromium", or set rhemlet.pdf.executablePath in a trusted workspace.',
  fallbackInstructions:
    'Export Static HTML ("Rhemlet: Export Static HTML") and print the file to PDF from your browser (Ctrl+P / Cmd+P).',
});

function isPlaywrightApi(value: unknown): value is LocalPlaywrightApi {
  if (typeof value !== 'object' || value === null) return false;
  const chromium = (value as { readonly chromium?: unknown }).chromium;
  return (
    typeof chromium === 'object' &&
    chromium !== null &&
    typeof (chromium as { readonly launch?: unknown }).launch === 'function'
  );
}

function extractPlaywrightApi(mod: unknown): LocalPlaywrightApi | undefined {
  if (isPlaywrightApi(mod)) return mod;
  if (mod && typeof mod === 'object' && 'default' in mod) {
    const def = (mod as { readonly default?: unknown }).default;
    if (isPlaywrightApi(def)) return def;
  }
  return undefined;
}

function locateDriverFromWorkspace(workspaceRoot: string): string | undefined {
  let current = path.resolve(workspaceRoot);
  while (true) {
    const req = createRequire(path.join(current, 'package.json'));
    for (const pkg of ['playwright', 'playwright-core'] as const) {
      try {
        return req.resolve(pkg);
      } catch {
        // Continue checking the next package or parent directory.
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/**
 * Resolve a Playwright driver in order:
 * 1. Explicit `options.playwright` injection.
 * 2. Extension-bundled `playwright-core` (works in unpacked VSIX even in Restricted Mode).
 * 3. Runtime `playwright` package.
 * 4. In trusted workspaces, `playwright` or `playwright-core` resolved from `workspaceRoot/package.json`.
 */
export async function resolvePdfDriver(options: {
  readonly isTrusted: boolean;
  readonly workspaceRoot?: string;
  readonly playwright?: LocalPlaywrightSource;
}): Promise<LocalPlaywrightApi | undefined> {
  if (options.playwright !== undefined) {
    return typeof options.playwright === 'function'
      ? await options.playwright()
      : options.playwright;
  }

  try {
    const mod = await import('playwright-core');
    const api = extractPlaywrightApi(mod);
    if (api) return api;
  } catch {
    // Fall back to createRequire relative to the extension module directory.
  }

  try {
    const req = createRequire(
      typeof __filename === 'string' && __filename.length > 0
        ? __filename
        : path.join(process.cwd(), 'package.json'),
    );
    const resolved = req.resolve('playwright-core');
    const mod = await import(pathToFileURL(resolved).href);
    const api = extractPlaywrightApi(mod);
    if (api) return api;
  } catch {
    // Continue to full playwright package.
  }

  try {
    const playwrightSpecifier = 'playwright';
    const mod = await import(playwrightSpecifier);
    const api = extractPlaywrightApi(mod);
    if (api) return api;
  } catch {
    // Continue to trusted workspace resolution.
  }

  if (options.isTrusted && options.workspaceRoot) {
    const resolved = locateDriverFromWorkspace(options.workspaceRoot);
    if (resolved) {
      try {
        const mod = await import(pathToFileURL(resolved).href);
        const api = extractPlaywrightApi(mod);
        if (api) return api;
      } catch {
        return undefined;
      }
    }
  }

  return undefined;
}

function getStandardBrowserCandidates(): string[] {
  switch (process.platform) {
    case 'win32': {
      const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
      const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
      const localAppData = process.env.LocalAppData;
      const candidates = [
        path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ];
      if (localAppData) {
        candidates.push(path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      }
      candidates.push(
        path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      );
      return candidates;
    }
    case 'darwin':
      return [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ];
    case 'linux':
      return [
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/microsoft-edge',
      ];
    default:
      return [];
  }
}

/**
 * Locate a usable Chromium-family binary from the Playwright driver first, then
 * from standard OS installation paths for Chrome, Edge, and Chromium.
 */
export function detectLocalChromiumExecutable(driver?: LocalPlaywrightApi): string | undefined {
  if (typeof driver?.chromium?.executablePath === 'function') {
    try {
      const candidate = driver.chromium.executablePath();
      if (typeof candidate === 'string' && candidate.length > 0 && existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // Fall through to standard OS browser paths.
    }
  }

  for (const candidate of getStandardBrowserCandidates()) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

/**
 * Check whether a Playwright driver and a Chromium-family executable are
 * available for PDF export. Custom `executablePath` values are strictly ignored
 * in Restricted Mode.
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
        'Custom PDF browser executables are disabled in Restricted Mode. Trust this workspace to use rhemlet.pdf.executablePath.';
      effectiveExecutablePath = undefined;
    } else {
      effectiveExecutablePath = requested;
    }
  }

  const driver = await resolvePdfDriver({
    isTrusted: options.isTrusted,
    workspaceRoot: options.workspaceRoot,
    playwright: options.playwright,
  });

  let detectedBrowser = false;
  let resolvedExecutablePath = effectiveExecutablePath;
  if (resolvedExecutablePath === undefined) {
    const detected = detectLocalChromiumExecutable(driver);
    if (detected !== undefined) {
      resolvedExecutablePath = detected;
      detectedBrowser = true;
    }
  }

  const report = await checkLocalPdfSupport({
    ...(driver ? { playwright: driver } : {}),
    ...(resolvedExecutablePath ? { executablePath: resolvedExecutablePath } : {}),
  });

  if (report.available) {
    return Object.freeze({
      available: true,
      playwrightInstalled: report.playwrightInstalled,
      chromiumAvailable: report.chromiumAvailable,
      ...(report.executablePath ? { executablePath: report.executablePath } : {}),
      ...(detectedBrowser ? { detectedBrowser: true } : {}),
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
  const driver = await resolvePdfDriver({
    isTrusted: options.isTrusted,
    workspaceRoot: options.workspaceRoot,
    playwright: options.playwright,
  });

  const capability = await probePdfCapability({
    isTrusted: options.isTrusted,
    executablePath: options.executablePath,
    workspaceRoot: options.workspaceRoot,
    ...(driver ? { playwright: driver } : {}),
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
    ...(driver ? { playwright: driver } : {}),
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
