/**
 * Security primitives for the VS Code extension host: CSP nonce & header
 * generation, Workspace Trust guards, and safe local raster asset resolution.
 *
 * Node-only module (uses `node:crypto`, `node:fs`, `node:path`). Do NOT import
 * from `src/webview/`.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/* ------------------------------------------------------------------ */
/* Webview Content Security Policy                                     */
/* ------------------------------------------------------------------ */

export function createCspNonce(byteLength = 24): string {
  return randomBytes(byteLength).toString('base64url');
}

export interface WebviewCspOptions {
  readonly cspSource: string;
  readonly nonce: string;
}

export function buildWebviewCsp({ cspSource, nonce }: WebviewCspOptions): string {
  if (!cspSource || /[\r\n;]/.test(cspSource)) {
    throw new Error('Invalid webview cspSource.');
  }
  if (!/^[A-Za-z0-9_-]{16,}$/.test(nonce)) {
    throw new Error('Invalid CSP nonce.');
  }
  return [
    "default-src 'none'",
    `img-src ${cspSource} data: blob: https: http:`,
    `font-src ${cspSource} data:`,
    `style-src ${cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    "connect-src 'none'",
  ].join('; ');
}

/* ------------------------------------------------------------------ */
/* Workspace Trust guards                                              */
/* ------------------------------------------------------------------ */

export const RESTRICTED_CONFIGURATION_KEYS: readonly string[] = Object.freeze([
  'reactiveMd.projectExtensions.enabled',
  'reactiveMd.projectExtensions.pluginDir',
  'reactiveMd.projectExtensions.themeDir',
  'reactiveMd.projectExtensions.extensionsEntry',
  'reactiveMd.pdf.executablePath',
]);

export function isRestrictedConfigurationKey(key: string): boolean {
  return RESTRICTED_CONFIGURATION_KEYS.includes(key);
}

export function canUseProjectExtensions(isTrusted: boolean): boolean {
  return isTrusted === true;
}

export function canUseCustomPdfExecutable(isTrusted: boolean): boolean {
  return isTrusted === true;
}

export type TrustedFeature = 'project-extensions' | 'custom-pdf-executable';

export function assertWorkspaceTrusted(isTrusted: boolean, feature: TrustedFeature): void {
  if (isTrusted !== true) {
    throw new Error(
      feature === 'project-extensions'
        ? 'Project extensions are disabled in Restricted Mode. Trust this workspace to enable them.'
        : 'Custom PDF browser executables are disabled in Restricted Mode. Trust this workspace to use one.',
    );
  }
}

/* ------------------------------------------------------------------ */
/* Safe local raster asset resolver                                    */
/* ------------------------------------------------------------------ */

export const MAX_ASSET_BYTES = 8 * 1024 * 1024; // 8 MiB per asset
export const MAX_TOTAL_ASSET_BYTES = 24 * 1024 * 1024; // 24 MiB total
export const MAX_ASSET_COUNT = 64;

export type SupportedRasterMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export type SafeAssetRejectReason =
  | 'empty'
  | 'control-char'
  | 'remote-url'
  | 'backslash'
  | 'absolute-path'
  | 'drive-letter'
  | 'parent-traversal'
  | 'svg-forbidden'
  | 'not-found'
  | 'not-a-file'
  | 'outside-root'
  | 'unsupported-format'
  | 'size-exceeded'
  | 'total-budget-exceeded'
  | 'count-budget-exceeded';

export type SafeAssetResult =
  | {
      readonly ok: true;
      readonly realPath: string;
      readonly mime: SupportedRasterMime;
      readonly sizeBytes: number;
    }
  | {
      readonly ok: false;
      readonly reason: SafeAssetRejectReason;
      readonly message: string;
    };

export interface AssetBudgetState {
  count: number;
  totalBytes: number;
}

export function createAssetBudgetState(): AssetBudgetState {
  return { count: 0, totalBytes: 0 };
}

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const DRIVE_LETTER_RE = /^[a-zA-Z]:/;
const ALLOWED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

/**
 * Sniff raster image format strictly from magic bytes.
 */
export function detectRasterMime(header: Uint8Array): SupportedRasterMime | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF: GIF87a or GIF89a
  if (
    header.length >= 6 &&
    header[0] === 0x47 &&
    header[1] === 0x49 &&
    header[2] === 0x46 &&
    header[3] === 0x38 &&
    (header[4] === 0x37 || header[4] === 0x39) &&
    header[5] === 0x61
  ) {
    return 'image/gif';
  }
  // WebP: RIFF????WEBP
  if (
    header.length >= 12 &&
    header[0] === 0x52 &&
    header[1] === 0x49 &&
    header[2] === 0x46 &&
    header[3] === 0x46 &&
    header[8] === 0x57 &&
    header[9] === 0x45 &&
    header[10] === 0x42 &&
    header[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function isWithinRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function looksLikeSvgContent(buffer: Uint8Array): boolean {
  const prefix = Buffer.from(buffer.subarray(0, 256)).toString('utf8').trimStart().toLowerCase();
  return prefix.startsWith('<svg') || (prefix.startsWith('<?xml') && prefix.includes('<svg'));
}

function reject(reason: SafeAssetRejectReason, message: string): SafeAssetResult {
  return { ok: false, reason, message };
}

export interface ResolveSafeAssetOptions {
  /** Base directory for resolving relative references (typically the document directory). */
  readonly baseDir: string;
  /** Allowed root directories; symlinks must resolve inside at least one root. */
  readonly allowedRoots: readonly string[];
  /** Optional shared budget tracker across all assets in one compile/export. */
  readonly budget?: AssetBudgetState;
  readonly maxAssetBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxCount?: number;
}

/**
 * Validate and resolve a relative local raster image asset path safely.
 */
export function resolveSafeAssetPath(
  rawRef: string,
  options: ResolveSafeAssetOptions,
): SafeAssetResult {
  if (typeof rawRef !== 'string' || rawRef.length === 0) {
    return reject('empty', 'Asset path must be a non-empty string.');
  }
  if (CONTROL_CHAR_RE.test(rawRef)) {
    return reject('control-char', 'Asset path contains control characters.');
  }
  if (rawRef.includes('\\')) {
    return reject('backslash', 'Asset path must use forward slashes only.');
  }
  if (DRIVE_LETTER_RE.test(rawRef)) {
    return reject('drive-letter', 'Drive letters are not allowed in local asset paths.');
  }
  if (SCHEME_RE.test(rawRef) || rawRef.startsWith('//')) {
    return reject('remote-url', 'Remote or scheme-prefixed URLs are not resolved as local assets.');
  }
  // Strip query string / fragment before checking path segments and extension.
  const stripped = rawRef.split(/[?#]/, 1)[0];
  if (stripped.length === 0) {
    return reject('empty', 'Asset path is empty after stripping query/fragment.');
  }
  if (stripped.startsWith('/') || path.isAbsolute(stripped)) {
    return reject('absolute-path', 'Absolute local asset paths are not allowed.');
  }
  const segments = stripped.split('/');
  if (segments.some((seg) => seg === '..')) {
    return reject('parent-traversal', 'Parent directory traversal (..) is not allowed in asset paths.');
  }

  const ext = path.extname(stripped).toLowerCase();
  if (ext === '.svg' || ext === '.svgz') {
    return reject('svg-forbidden', 'SVG local assets are blocked for security; use PNG, JPEG, GIF, or WebP.');
  }
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return reject('unsupported-format', `Unsupported local asset extension "${ext || '(none)'}".`);
  }

  const maxAssetBytes = options.maxAssetBytes ?? MAX_ASSET_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_ASSET_BYTES;
  const maxCount = options.maxCount ?? MAX_ASSET_COUNT;

  if (options.budget && options.budget.count + 1 > maxCount) {
    return reject('count-budget-exceeded', `Exceeded maximum local asset count (${maxCount}).`);
  }

  const realRoots: string[] = [];
  for (const root of options.allowedRoots) {
    try {
      realRoots.push(fs.realpathSync(root));
    } catch {
      // Ignore non-existent roots.
    }
  }
  if (realRoots.length === 0) {
    return reject('outside-root', 'No valid allowed root directory exists for asset resolution.');
  }

  const candidate = path.resolve(options.baseDir, stripped);
  let realPath: string;
  try {
    realPath = fs.realpathSync(candidate);
  } catch {
    return reject('not-found', `Local asset not found: ${stripped}`);
  }

  if (!realRoots.some((rootReal) => isWithinRoot(realPath, rootReal))) {
    return reject('outside-root', 'Resolved asset path escapes the allowed workspace roots.');
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return reject('not-found', `Unable to inspect local asset: ${stripped}`);
  }
  if (!stat.isFile()) {
    return reject('not-a-file', `Local asset path is not a regular file: ${stripped}`);
  }
  if (stat.size > maxAssetBytes) {
    return reject(
      'size-exceeded',
      `Asset "${stripped}" is ${stat.size} bytes, exceeding the ${maxAssetBytes}-byte limit.`,
    );
  }
  if (options.budget && options.budget.totalBytes + stat.size > maxTotalBytes) {
    return reject(
      'total-budget-exceeded',
      `Adding "${stripped}" (${stat.size} bytes) exceeds the ${maxTotalBytes}-byte total asset budget.`,
    );
  }

  let header: Buffer;
  let fd: number | undefined;
  try {
    fd = fs.openSync(realPath, 'r');
    const buf = Buffer.alloc(Math.min(256, Math.max(12, stat.size)));
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    header = buf.subarray(0, read);
  } catch {
    return reject('not-found', `Unable to read local asset header: ${stripped}`);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }

  if (looksLikeSvgContent(header)) {
    return reject('svg-forbidden', 'File content is SVG, which is blocked for local asset embedding.');
  }
  const mime = detectRasterMime(header);
  if (!mime) {
    return reject('unsupported-format', `File "${stripped}" does not match PNG, JPEG, GIF, or WebP magic bytes.`);
  }

  if (options.budget) {
    options.budget.count += 1;
    options.budget.totalBytes += stat.size;
  }

  return {
    ok: true,
    realPath,
    mime,
    sizeBytes: stat.size,
  };
}

/* ------------------------------------------------------------------ */
/* Safe relative local link target resolver                            */
/* ------------------------------------------------------------------ */

export type SafeLinkRejectReason =
  | 'empty'
  | 'control-char'
  | 'remote-url'
  | 'backslash'
  | 'absolute-path'
  | 'drive-letter'
  | 'invalid-encoding'
  | 'not-found'
  | 'not-a-file'
  | 'outside-root';

export type SafeLinkResult =
  | {
      readonly ok: true;
      readonly realPath: string;
      readonly fragment?: string;
    }
  | {
      readonly ok: false;
      readonly reason: SafeLinkRejectReason;
      readonly message: string;
    };

export interface ResolveSafeLinkOptions {
  /** Base directory for resolving relative links (typically the document directory). */
  readonly baseDir: string;
  /** Allowed root directories; resolved paths and symlinks must stay within at least one root. */
  readonly allowedRoots: readonly string[];
}

function rejectLink(reason: SafeLinkRejectReason, message: string): SafeLinkResult {
  return { ok: false, reason, message };
}

/**
 * Validate and resolve a relative local document link safely inside `allowedRoots`.
 */
export function resolveSafeLinkTarget(
  rawHref: string,
  options: ResolveSafeLinkOptions,
): SafeLinkResult {
  if (typeof rawHref !== 'string') {
    return rejectLink('empty', 'Link target must be a non-empty string.');
  }
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) {
    return rejectLink('empty', 'Link target must be a non-empty string.');
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return rejectLink('control-char', 'Link target contains control characters.');
  }
  if (trimmed.includes('\\')) {
    return rejectLink('backslash', 'Link target must use forward slashes only.');
  }
  if (DRIVE_LETTER_RE.test(trimmed)) {
    return rejectLink('drive-letter', 'Drive letters are not allowed in relative links.');
  }
  if (trimmed.startsWith('//') || SCHEME_RE.test(trimmed.replace(/[\u0000- ]+/g, ''))) {
    return rejectLink('remote-url', 'Remote or scheme-prefixed URLs are not resolved as local links.');
  }

  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawFragment = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : undefined;
  const rawPath = beforeHash.split('?', 1)[0];

  if (rawPath.length === 0) {
    return rejectLink('empty', 'Link target path is empty.');
  }
  if (rawPath.startsWith('/') || path.isAbsolute(rawPath)) {
    return rejectLink('absolute-path', 'Absolute local link paths are not allowed.');
  }
  if (rawPath.endsWith('/')) {
    return rejectLink('not-a-file', 'Relative link target must refer to a file, not a directory.');
  }

  const decodedSegments: string[] = [];
  for (const rawSegment of rawPath.split('/')) {
    if (rawSegment === '') continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return rejectLink('invalid-encoding', 'Relative link path contains malformed percent-encoding.');
    }
    if (CONTROL_CHAR_RE.test(decoded) || decoded.includes('/') || decoded.includes('\\')) {
      return rejectLink('invalid-encoding', 'Relative link path contains invalid decoded characters.');
    }
    decodedSegments.push(decoded);
  }

  const lastSegment = decodedSegments[decodedSegments.length - 1];
  if (!lastSegment || lastSegment === '.' || lastSegment === '..') {
    return rejectLink('not-a-file', 'Relative link target must refer to a file.');
  }

  const realRoots: string[] = [];
  for (const root of options.allowedRoots) {
    try {
      realRoots.push(fs.realpathSync(root));
    } catch {
      // Ignore non-existent roots.
    }
  }
  if (realRoots.length === 0) {
    return rejectLink('outside-root', 'No valid allowed root directory exists for link resolution.');
  }

  const candidate = path.resolve(options.baseDir, decodedSegments.join('/'));
  let realPath: string;
  try {
    realPath = fs.realpathSync(candidate);
  } catch {
    return rejectLink('not-found', `Linked file not found: ${rawPath}`);
  }

  if (!realRoots.some((rootReal) => isWithinRoot(realPath, rootReal))) {
    return rejectLink('outside-root', 'Resolved link target escapes the allowed workspace roots.');
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realPath);
  } catch {
    return rejectLink('not-found', `Unable to inspect linked file: ${rawPath}`);
  }
  if (!stat.isFile()) {
    return rejectLink('not-a-file', `Linked path is not a regular file: ${rawPath}`);
  }

  let fragment: string | undefined;
  if (rawFragment && rawFragment.length > 0) {
    try {
      const decodedFragment = decodeURIComponent(rawFragment);
      if (!CONTROL_CHAR_RE.test(decodedFragment)) {
        fragment = decodedFragment;
      }
    } catch {
      fragment = rawFragment;
    }
  }

  return {
    ok: true,
    realPath,
    ...(fragment ? { fragment } : {}),
  };
}
