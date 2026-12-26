/**
 * Local raster image asset discovery and safe resolution for preview webviews
 * and self-contained HTML/PDF exports.
 *
 * Node-only module. All path traversal, symlink escape, SVG, magic-byte, and
 * size/count budget checks are delegated to `src/core/security.ts`.
 */

import * as fs from 'node:fs';
import type { LocalDocument, LocalNode } from '@rhemlet/engine';
import {
  createAssetBudgetState,
  MAX_ASSET_BYTES,
  MAX_ASSET_COUNT,
  MAX_TOTAL_ASSET_BYTES,
  resolveSafeAssetPath,
  type SafeAssetRejectReason,
  type SupportedRasterMime,
} from '../core/security';

export interface RejectedAsset {
  readonly url: string;
  readonly reason: SafeAssetRejectReason;
  readonly message: string;
}

export interface WebviewAssetResolution {
  readonly resolved: Readonly<Record<string, string>>;
  readonly rejected: readonly RejectedAsset[];
}

export interface InlineExportAssetsResult {
  readonly images: Readonly<Record<string, string>>;
  readonly imageCount: number;
  readonly totalBytes: number;
  readonly rejected: readonly RejectedAsset[];
}

export interface ExportAssetPolicy {
  readonly urlPolicy: (url: string, kind: 'image' | 'link') => boolean;
  readonly imageResolver: (url: string) => string | null;
}

const SKIP_SCHEME_RE = /^(?:https?:|data:|blob:|mailto:|tel:|#)/i;
const DATA_RASTER_RE = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+=*$/i;
const HTML_IMG_SRC_RE = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

const NON_IMAGE_URL_NODE_TYPES = new Set([
  'link',
  'linkReference',
  'definition',
  'footnoteDefinition',
  'a',
]);

function isCandidateLocalAssetRef(raw: string | undefined): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return false;
  // Skip template expressions such as `{{ imageUrl }}`.
  if (trimmed.includes('{{') && trimmed.includes('}}')) return false;
  // Skip explicit remote/inline/fragment URLs; protocol-relative `//host` is
  // intentionally skipped here because it is remote, not a workspace file.
  if (SKIP_SCHEME_RE.test(trimmed) || trimmed.startsWith('//')) return false;
  return true;
}

function recordRef(raw: string | undefined, seen: Set<string>, out: string[]): void {
  if (!isCandidateLocalAssetRef(raw)) return;
  const trimmed = raw.trim();
  if (seen.has(trimmed)) return;
  seen.add(trimmed);
  out.push(trimmed);
}

function walkNodeForAssets(node: LocalNode, seen: Set<string>, out: string[]): void {
  const nodeType = node.type.toLowerCase();

  if (nodeType === 'image' || nodeType === 'img' || nodeType === 'gallery' || nodeType === 'figure') {
    recordRef(node.url, seen, out);
    recordRef(node.attrs?.src, seen, out);
    recordRef(node.attrs?.url, seen, out);
  } else if (!NON_IMAGE_URL_NODE_TYPES.has(node.type)) {
    // Capture custom/host component nodes carrying image `src`/`url` attributes.
    if (node.attrs?.src !== undefined) {
      recordRef(node.attrs.src, seen, out);
    }
    if (node.type !== 'code' && node.type !== 'inlineCode' && node.type !== 'math' && node.type !== 'inlineMath') {
      if (node.attrs?.url !== undefined && /\.(?:png|jpe?g|gif|webp|svgz?)(?:[?#].*)?$/i.test(node.attrs.url)) {
        recordRef(node.attrs.url, seen, out);
      }
      if (typeof node.url === 'string' && node.url.length > 0 && /\.(?:png|jpe?g|gif|webp|svgz?)(?:[?#].*)?$/i.test(node.url)) {
        recordRef(node.url, seen, out);
      }
    }
  }

  // Extract local `<img src="...">` references inside raw HTML blocks.
  if ((nodeType === 'html' || nodeType === 'raw') && typeof node.value === 'string' && node.value.includes('<img')) {
    HTML_IMG_SRC_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = HTML_IMG_SRC_RE.exec(node.value)) !== null) {
      const src = match[1] ?? match[2] ?? match[3];
      recordRef(src, seen, out);
    }
  }

  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      walkNodeForAssets(child, seen, out);
    }
  }
}

/**
 * Recursively walk a compiled `LocalDocument` and return every unique local
 * image asset reference in first-seen order. Suspicious local paths (such as
 * `../escape.png` or `icon.svg`) are preserved so callers can validate and
 * reject them explicitly through `resolveSafeAssetPath`.
 */
export function collectDocumentAssetRefs(document: LocalDocument): readonly string[] {
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const node of document.nodes) {
    walkNodeForAssets(node, seen, refs);
  }
  return Object.freeze(refs);
}

/**
 * Resolve all local image references in `document` to verified real filesystem
 * paths suitable for conversion with `webview.asWebviewUri(...)`.
 */
export function resolveWebviewAssetPaths(
  document: LocalDocument,
  baseDir: string,
  allowedRoots: readonly string[],
): WebviewAssetResolution {
  const refs = collectDocumentAssetRefs(document);
  const budget = createAssetBudgetState();
  const resolved: Record<string, string> = {};
  const rejected: RejectedAsset[] = [];

  for (const url of refs) {
    const result = resolveSafeAssetPath(url, {
      baseDir,
      allowedRoots,
      budget,
      maxAssetBytes: MAX_ASSET_BYTES,
      maxTotalBytes: MAX_TOTAL_ASSET_BYTES,
      maxCount: MAX_ASSET_COUNT,
    });
    if (result.ok) {
      resolved[url] = result.realPath;
    } else {
      rejected.push({
        url,
        reason: result.reason,
        message: result.message,
      });
    }
  }

  return {
    resolved: Object.freeze(resolved),
    rejected: Object.freeze(rejected),
  };
}

/**
 * Validate and inline all local raster image references (PNG/JPEG/GIF/WebP) as
 * base64 `data:` URLs while enforcing the shared 8 MiB/asset, 24 MiB total, and
 * 64-asset count budgets.
 */
export function collectInlineExportAssets(
  document: LocalDocument,
  baseDir: string,
  allowedRoots: readonly string[],
): InlineExportAssetsResult {
  const refs = collectDocumentAssetRefs(document);
  const budget = createAssetBudgetState();
  const images: Record<string, string> = {};
  const rejected: RejectedAsset[] = [];
  let imageCount = 0;
  let totalBytes = 0;

  for (const url of refs) {
    const result = resolveSafeAssetPath(url, {
      baseDir,
      allowedRoots,
      budget,
      maxAssetBytes: MAX_ASSET_BYTES,
      maxTotalBytes: MAX_TOTAL_ASSET_BYTES,
      maxCount: MAX_ASSET_COUNT,
    });
    if (!result.ok) {
      rejected.push({
        url,
        reason: result.reason,
        message: result.message,
      });
      continue;
    }

    try {
      const data = fs.readFileSync(result.realPath);
      const mime: SupportedRasterMime = result.mime;
      images[url] = `data:${mime};base64,${data.toString('base64')}`;
      imageCount += 1;
      totalBytes += data.byteLength;
    } catch (error) {
      // Roll back budget reservation on unexpected read failure.
      budget.count = Math.max(0, budget.count - 1);
      budget.totalBytes = Math.max(0, budget.totalBytes - result.sizeBytes);
      rejected.push({
        url,
        reason: 'not-found',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    images: Object.freeze(images),
    imageCount,
    totalBytes,
    rejected: Object.freeze(rejected),
  };
}

/**
 * Build `urlPolicy` and `imageResolver` callbacks for `renderLocalStaticDocument`
 * backed strictly by the verified inline raster data URL map.
 */
export function createExportAssetPolicy(
  images: Readonly<Record<string, string>>,
): ExportAssetPolicy {
  return {
    urlPolicy(url: string, kind: 'image' | 'link'): boolean {
      if (kind === 'link') return true;
      return Object.hasOwn(images, url) || DATA_RASTER_RE.test(url);
    },
    imageResolver(url: string): string | null {
      if (Object.hasOwn(images, url)) return images[url];
      if (DATA_RASTER_RE.test(url)) return url;
      return null;
    },
  };
}
