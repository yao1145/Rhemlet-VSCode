import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { compileLocal } from '@rhemlet/engine';
import { completeLocalSource } from '@rhemlet/engine/authoring';
import {
  buildLineIndex,
  clampOffset,
  lineCharacterToOffset,
  lineCharactersToRange,
  normalizeSourceRange,
  offsetAt,
  offsetToLineCharacter,
  positionAt,
  rangeToLineCharacters,
} from '../src/core/position';
import {
  isCurrentOrNewerRevision,
  isExactRevisionMatch,
  isHostToWebviewMessage,
  isWebviewToHostMessage,
  isWorkerRequest,
  isWorkerResponse,
  sameDocumentSession,
  validateWebviewMessageForIdentity,
  type DocumentIdentity,
} from '../src/core/protocol';
import {
  RESTRICTED_CONFIGURATION_KEYS,
  assertWorkspaceTrusted,
  buildWebviewCsp,
  canUseCustomPdfExecutable,
  canUseProjectExtensions,
  createAssetBudgetState,
  createCspNonce,
  detectRasterMime,
  isRestrictedConfigurationKey,
  resolveSafeAssetPath,
  resolveSafeLinkTarget,
} from '../src/core/security';
import { mergeDiagnostics, normalizeDiagnostic } from '../src/core/diagnostics';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const VALID_GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
const VALID_WEBP = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

function createTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('core/position', () => {
  it('round-trips LF, CRLF, CR, CJK characters, and emoji surrogate pairs', () => {
    const sample = 'alpha\n你好😀世界\r\nline3\r末行🚀!';
    const index = buildLineIndex(sample);

    expect(index.lineStarts.length).toBe(4);
    expect(index.lineBreakLengths).toEqual([1, 2, 1, 0]);

    // Every valid UTF-16 offset maps cleanly to line/character and back.
    // Note: offsets strictly between \r and \n in CRLF clamp to the end of the CRLF line.
    const crlfIndex = sample.indexOf('\r\n');
    for (let offset = 0; offset <= sample.length; offset += 1) {
      const pos = positionAt(index, offset);
      const roundTripped = offsetAt(index, pos);
      if (offset === crlfIndex + 1) {
        expect(roundTripped).toBe(crlfIndex);
      } else {
        expect(roundTripped).toBe(offset);
      }
    }

    // Emoji 😀 occupies 2 UTF-16 code units right after "你好" (2 units).
    const emojiStart = sample.indexOf('😀');
    expect(offsetToLineCharacter(sample, emojiStart)).toEqual({ line: 1, character: 2 });
    expect(offsetToLineCharacter(sample, emojiStart + 2)).toEqual({ line: 1, character: 4 });
    expect(lineCharacterToOffset(sample, { line: 1, character: 4 })).toBe(emojiStart + 2);

    // Line after CRLF starts immediately after \r\n.
    const line3Start = sample.indexOf('line3');
    expect(offsetToLineCharacter(sample, line3Start)).toEqual({ line: 2, character: 0 });

    // Standalone CR starts a new line.
    const lastLineStart = sample.indexOf('末行');
    expect(offsetToLineCharacter(sample, lastLineStart)).toEqual({ line: 3, character: 0 });
  });

  it('clamps out-of-bounds offsets, positions, and reversed ranges safely', () => {
    const sample = 'ab\r\ncd';
    const index = buildLineIndex(sample);

    expect(clampOffset(-5, sample.length)).toBe(0);
    expect(clampOffset(Number.NaN, sample.length)).toBe(0);
    expect(clampOffset(999, sample.length)).toBe(sample.length);

    expect(normalizeSourceRange({ start: 5, end: 2 }, sample.length)).toEqual({ start: 5, end: 5 });
    expect(normalizeSourceRange({ start: -10, end: 100 }, sample.length)).toEqual({
      start: 0,
      end: sample.length,
    });

    // Character past end of CRLF line clamps before \r\n.
    expect(offsetAt(index, { line: 0, character: 50 })).toBe(2);
    expect(offsetAt(index, { line: -2, character: -3 })).toBe(0);
    expect(offsetAt(index, { line: 99, character: 99 })).toBe(sample.length);

    const range = rangeToLineCharacters(index, { start: 0, end: sample.length });
    expect(range).toEqual({
      start: { line: 0, character: 0 },
      end: { line: 1, character: 2 },
    });
    expect(
      lineCharactersToRange(index, {
        start: { line: 1, character: 2 },
        end: { line: 0, character: 0 },
      }),
    ).toEqual({ start: 0, end: sample.length });
  });
});

describe('core/protocol', () => {
  const docA: DocumentIdentity = {
    uri: 'file:///workspace/demo.rmd',
    openInstanceId: 'inst-1',
    revision: 3,
    configKey: 'preset=default;locale=en',
  };

  it('validates worker requests and responses', () => {
    expect(
      isWorkerRequest({
        kind: 'analyze',
        requestId: 'req-1',
        doc: docA,
        source: '# Hello',
        options: { backend: 'auto', locale: 'en', preset: 'default' },
        strict: true,
      }),
    ).toBe(true);
    expect(
      isWorkerRequest({
        kind: 'complete',
        requestId: 'req-2',
        doc: docA,
        source: '{{ ',
        cursorOffset: 3,
        includeFunctions: true,
      }),
    ).toBe(true);
    expect(
      isWorkerRequest({
        kind: 'importDataset',
        requestId: 'req-3',
        input: 'id,value\nA,1\n',
        format: 'csv',
      }),
    ).toBe(true);
    expect(isWorkerRequest({ kind: 'cancel', requestId: 'req-4', targetRequestId: 'req-1' })).toBe(true);

    // Invalid requests
    expect(isWorkerRequest(null)).toBe(false);
    expect(isWorkerRequest({ kind: 'analyze', requestId: '', doc: docA, source: '' })).toBe(false);
    expect(
      isWorkerRequest({
        kind: 'analyze',
        requestId: 'bad-opt',
        doc: docA,
        source: '',
        options: { backend: 'turbo' },
      }),
    ).toBe(false);
    expect(
      isWorkerRequest({
        kind: 'importDataset',
        requestId: 'bad-fmt',
        input: 'a',
        format: 'xml',
      }),
    ).toBe(false);
    expect(
      isWorkerRequest({
        kind: 'complete',
        requestId: 'bad-cursor',
        doc: docA,
        source: 'abc',
        cursorOffset: -1,
      }),
    ).toBe(false);

    // Responses
    expect(
      isWorkerResponse({
        kind: 'response',
        requestId: 'req-1',
        requestKind: 'analyze',
        ok: true,
        doc: docA,
        payload: { diagnostics: [] },
        timingMs: 12.5,
      }),
    ).toBe(true);
    expect(
      isWorkerResponse({
        kind: 'response',
        requestId: 'req-1',
        requestKind: 'analyze',
        ok: false,
        cancelled: true,
        doc: docA,
      }),
    ).toBe(true);
    expect(
      isWorkerResponse({
        kind: 'response',
        requestId: 'req-1',
        requestKind: 'analyze',
        ok: false,
        error: { code: 'E_FAIL', message: 'boom', recoverable: true },
      }),
    ).toBe(true);
    expect(
      isWorkerResponse({
        kind: 'response',
        requestId: 'req-1',
        requestKind: 'analyze',
        ok: false,
      }),
    ).toBe(false);
  });

  it('validates host and webview messages', () => {
    expect(
      isHostToWebviewMessage({
        type: 'renderSnapshot',
        doc: docA,
        compiled: { ok: true },
        source: '# Demo',
        colorScheme: 'dark',
        locale: 'zh',
        backend: 'wasm',
      }),
    ).toBe(true);
    for (const renderState of ['normal', 'recovered', 'stale-previous'] as const) {
      expect(
        isHostToWebviewMessage({
          type: 'renderSnapshot',
          doc: docA,
          compiled: { ok: true },
          source: '# Demo',
          colorScheme: 'light',
          locale: 'en',
          renderState,
        }),
      ).toBe(true);
    }
    expect(
      isHostToWebviewMessage({
        type: 'renderSnapshot',
        doc: docA,
        compiled: { ok: true },
        source: '# Demo',
        colorScheme: 'light',
        locale: 'en',
        renderState: 'invalid-state',
      }),
    ).toBe(false);
    expect(isHostToWebviewMessage({ type: 'themeChanged', colorScheme: 'light' })).toBe(true);
    expect(
      isHostToWebviewMessage({
        type: 'renderSnapshot',
        doc: docA,
        source: '# Missing compiled field',
        colorScheme: 'light',
        locale: 'en',
      }),
    ).toBe(false);

    expect(isWebviewToHostMessage({ type: 'ready', protocolVersion: 1 })).toBe(true);
    expect(isWebviewToHostMessage({ type: 'ready', protocolVersion: 2 })).toBe(false);
    expect(
      isWebviewToHostMessage({
        type: 'stateSnapshot',
        requestId: 'snap-1',
        doc: docA,
        state: { units: 10 },
      }),
    ).toBe(true);
    expect(
      isWebviewToHostMessage({
        type: 'sourceNavigate',
        doc: docA,
        range: { start: 0, end: 10 },
      }),
    ).toBe(true);
    expect(
      isWebviewToHostMessage({
        type: 'sourceNavigate',
        doc: docA,
        range: { start: 10, end: 5 },
      }),
    ).toBe(false);
  });

  it('checks document session identity and rejects spoofed, cross-document, and stale messages', () => {
    const newerDoc: DocumentIdentity = { ...docA, revision: 4 };
    const otherUri: DocumentIdentity = { ...docA, uri: 'file:///workspace/other.rmd' };
    const otherInstance: DocumentIdentity = { ...docA, openInstanceId: 'inst-2' };
    const otherConfig: DocumentIdentity = { ...docA, configKey: 'preset=minimal;locale=zh' };
    const otherHostConfig: DocumentIdentity = { ...docA, hostConfigKey: 'rhm-custom-host' };

    expect(sameDocumentSession(docA, newerDoc)).toBe(true);
    expect(sameDocumentSession(docA, { ...docA, hostConfigKey: '' })).toBe(true);
    expect(sameDocumentSession(docA, otherHostConfig)).toBe(false);
    expect(sameDocumentSession(docA, otherUri)).toBe(false);
    expect(isExactRevisionMatch(docA, docA)).toBe(true);
    expect(isExactRevisionMatch(docA, newerDoc)).toBe(false);
    expect(isCurrentOrNewerRevision(docA, newerDoc)).toBe(true);
    expect(isCurrentOrNewerRevision(newerDoc, docA)).toBe(false);

    // Valid hostConfigKey shapes vs invalid ones
    expect(isWorkerRequest({ kind: 'stats', requestId: 'hc-1', doc: otherHostConfig })).toBe(true);
    expect(
      isWorkerRequest({
        kind: 'stats',
        requestId: 'hc-bad',
        doc: { ...docA, hostConfigKey: 123 },
      }),
    ).toBe(false);

    // Valid matching message
    expect(
      validateWebviewMessageForIdentity(
        { type: 'sourceNavigate', doc: docA, range: { start: 2, end: 6 } },
        docA,
      ).ok,
    ).toBe(true);

    // Ready handshake does not carry a document identity
    expect(validateWebviewMessageForIdentity({ type: 'ready', protocolVersion: 1 }, docA).ok).toBe(true);

    // Spoofed/malformed payload
    expect(validateWebviewMessageForIdentity({ type: 'eval', code: 'alert(1)' }, docA)).toEqual({
      ok: false,
      reason: 'malformed',
    });

    // Wrong URI, wrong openInstanceId, wrong configKey, wrong hostConfigKey
    for (const badDoc of [otherUri, otherInstance, otherConfig, otherHostConfig]) {
      expect(
        validateWebviewMessageForIdentity(
          { type: 'stateSnapshot', requestId: 'r1', doc: badDoc, state: {} },
          docA,
        ),
      ).toEqual({ ok: false, reason: 'wrong-document' });
    }

    // Stale revision
    expect(
      validateWebviewMessageForIdentity(
        { type: 'stateSnapshot', requestId: 'r1', doc: { ...docA, revision: 2 }, state: {} },
        docA,
      ),
    ).toEqual({ ok: false, reason: 'stale-revision' });
  });
});

describe('core/security', () => {
  it('generates valid CSP nonces and strict CSP headers', () => {
    const nonce = createCspNonce();
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(createCspNonce()).not.toBe(nonce);

    const csp = buildWebviewCsp({
      cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
      nonce,
    });
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain(`script-src 'nonce-${nonce}'`);

    expect(() => buildWebviewCsp({ cspSource: '', nonce })).toThrow();
    expect(() => buildWebviewCsp({ cspSource: 'https://ok;script-src *', nonce })).toThrow();
    expect(() => buildWebviewCsp({ cspSource: 'https://ok', nonce: 'short' })).toThrow();
    expect(() => buildWebviewCsp({ cspSource: 'https://ok', nonce: 'bad nonce with spaces!!' })).toThrow();
  });

  it('enforces Workspace Trust guards and restricted configuration keys', () => {
    expect(RESTRICTED_CONFIGURATION_KEYS).toHaveLength(5);
    for (const key of RESTRICTED_CONFIGURATION_KEYS) {
      expect(isRestrictedConfigurationKey(key)).toBe(true);
    }
    expect(isRestrictedConfigurationKey('rhemlet.preview.colorScheme')).toBe(false);

    expect(canUseProjectExtensions(false)).toBe(false);
    expect(canUseProjectExtensions(true)).toBe(true);
    expect(canUseCustomPdfExecutable(false)).toBe(false);
    expect(canUseCustomPdfExecutable(true)).toBe(true);

    expect(() => assertWorkspaceTrusted(false, 'project-extensions')).toThrow(/Restricted Mode/);
    expect(() => assertWorkspaceTrusted(false, 'custom-pdf-executable')).toThrow(/Restricted Mode/);
    expect(() => assertWorkspaceTrusted(true, 'project-extensions')).not.toThrow();
    expect(() => assertWorkspaceTrusted(true, 'custom-pdf-executable')).not.toThrow();
  });

  it('detects raster MIME types strictly from magic bytes', () => {
    expect(detectRasterMime(VALID_PNG)).toBe('image/png');
    expect(detectRasterMime(VALID_JPEG)).toBe('image/jpeg');
    expect(detectRasterMime(VALID_GIF)).toBe('image/gif');
    expect(detectRasterMime(VALID_WEBP)).toBe('image/webp');
    expect(detectRasterMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
  });

  it('resolves safe raster assets and blocks traversal, SVGs, symlinks, and budget overflows', () => {
    const rootDir = createTempDir('rhm-vscode-assets-');
    const outsideDir = createTempDir('rhm-vscode-outside-');
    try {
      const assetsDir = path.join(rootDir, 'assets');
      fs.mkdirSync(assetsDir, { recursive: true });

      const pngPath = path.join(assetsDir, 'sample.png');
      const jpgPath = path.join(assetsDir, 'photo.jpg');
      const gifPath = path.join(assetsDir, 'anim.gif');
      const webpPath = path.join(assetsDir, 'pic.webp');
      const svgPath = path.join(assetsDir, 'vector.svg');
      const fakePngPath = path.join(assetsDir, 'disguised.png');
      const outsidePngPath = path.join(outsideDir, 'secret.png');

      fs.writeFileSync(pngPath, VALID_PNG);
      fs.writeFileSync(jpgPath, VALID_JPEG);
      fs.writeFileSync(gifPath, VALID_GIF);
      fs.writeFileSync(webpPath, VALID_WEBP);
      fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      fs.writeFileSync(fakePngPath, '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>');
      fs.writeFileSync(outsidePngPath, VALID_PNG);

      // Valid formats
      const budget = createAssetBudgetState();
      const pngRes = resolveSafeAssetPath('assets/sample.png', {
        baseDir: rootDir,
        allowedRoots: [rootDir],
        budget,
      });
      expect(pngRes.ok).toBe(true);
      if (pngRes.ok) {
        expect(pngRes.mime).toBe('image/png');
        expect(pngRes.sizeBytes).toBe(VALID_PNG.length);
      }
      expect(
        resolveSafeAssetPath('assets/photo.jpg', { baseDir: rootDir, allowedRoots: [rootDir], budget }),
      ).toMatchObject({ ok: true, mime: 'image/jpeg' });
      expect(
        resolveSafeAssetPath('assets/anim.gif', { baseDir: rootDir, allowedRoots: [rootDir], budget }),
      ).toMatchObject({ ok: true, mime: 'image/gif' });
      expect(
        resolveSafeAssetPath('assets/pic.webp', { baseDir: rootDir, allowedRoots: [rootDir], budget }),
      ).toMatchObject({ ok: true, mime: 'image/webp' });
      expect(budget.count).toBe(4);

      // Path and scheme rejections
      const rejectedCases: Array<[string, string]> = [
        ['', 'empty'],
        ['../secret.png', 'parent-traversal'],
        ['assets/../../secret.png', 'parent-traversal'],
        ['/etc/passwd.png', 'absolute-path'],
        ['C:/Windows/win.png', 'drive-letter'],
        ['assets\\sample.png', 'backslash'],
        ['https://example.com/a.png', 'remote-url'],
        ['assets/sample.png\u0000.txt', 'control-char'],
        ['assets/vector.svg', 'svg-forbidden'],
        ['assets/disguised.png', 'svg-forbidden'],
      ];
      for (const [ref, expectedReason] of rejectedCases) {
        const result = resolveSafeAssetPath(ref, { baseDir: rootDir, allowedRoots: [rootDir] });
        expect(result.ok, `Expected "${ref}" to be rejected`).toBe(false);
        if (!result.ok) {
          expect(result.reason).toBe(expectedReason);
        }
      }

      // Symlink pointing outside allowed root (skip cleanly if OS forbids symlinks)
      const escapeLink = path.join(assetsDir, 'escape.png');
      let symlinkCreated = false;
      try {
        fs.symlinkSync(outsidePngPath, escapeLink);
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      if (symlinkCreated) {
        const symRes = resolveSafeAssetPath('assets/escape.png', {
          baseDir: rootDir,
          allowedRoots: [rootDir],
        });
        expect(symRes.ok).toBe(false);
        if (!symRes.ok) {
          expect(symRes.reason).toBe('outside-root');
        }
      }

      // Oversized file
      const sizeRes = resolveSafeAssetPath('assets/sample.png', {
        baseDir: rootDir,
        allowedRoots: [rootDir],
        maxAssetBytes: VALID_PNG.length - 1,
      });
      expect(sizeRes).toMatchObject({ ok: false, reason: 'size-exceeded' });

      // Total budget exceeded
      const totalBudget = createAssetBudgetState();
      expect(
        resolveSafeAssetPath('assets/sample.png', {
          baseDir: rootDir,
          allowedRoots: [rootDir],
          budget: totalBudget,
          maxTotalBytes: VALID_PNG.length + 2,
        }).ok,
      ).toBe(true);
      expect(
        resolveSafeAssetPath('assets/photo.jpg', {
          baseDir: rootDir,
          allowedRoots: [rootDir],
          budget: totalBudget,
          maxTotalBytes: VALID_PNG.length + 2,
        }),
      ).toMatchObject({ ok: false, reason: 'total-budget-exceeded' });

      // Count budget exceeded
      const countBudget = createAssetBudgetState();
      expect(
        resolveSafeAssetPath('assets/sample.png', {
          baseDir: rootDir,
          allowedRoots: [rootDir],
          budget: countBudget,
          maxCount: 1,
        }).ok,
      ).toBe(true);
      expect(
        resolveSafeAssetPath('assets/photo.jpg', {
          baseDir: rootDir,
          allowedRoots: [rootDir],
          budget: countBudget,
          maxCount: 1,
        }),
      ).toMatchObject({ ok: false, reason: 'count-budget-exceeded' });
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('resolves safe relative links inside allowed roots and blocks escapes, schemes, and directories', () => {
    const rootDir = createTempDir('rhm-vscode-links-');
    const outsideDir = createTempDir('rhm-vscode-links-outside-');
    try {
      const guidesDir = path.join(rootDir, 'docs', 'guides');
      const refDir = path.join(rootDir, 'docs', 'reference');
      fs.mkdirSync(guidesDir, { recursive: true });
      fs.mkdirSync(refDir, { recursive: true });

      const chGuide = path.join(guidesDir, 'local-guide-ch.md');
      const spacedGuide = path.join(guidesDir, 'my guide.md');
      const refDoc = path.join(refDir, 'syntax.md');
      const outsideDoc = path.join(outsideDir, 'secret.md');
      fs.writeFileSync(chGuide, '# 中文指南\n');
      fs.writeFileSync(spacedGuide, '# Spaced\n');
      fs.writeFileSync(refDoc, '# Syntax\n');
      fs.writeFileSync(outsideDoc, '# Secret\n');

      expect(
        resolveSafeLinkTarget('local-guide-ch.md', {
          baseDir: guidesDir,
          allowedRoots: [rootDir, guidesDir],
        }),
      ).toEqual({ ok: true, realPath: fs.realpathSync(chGuide) });

      expect(
        resolveSafeLinkTarget('./local-guide-ch.md#intro', {
          baseDir: guidesDir,
          allowedRoots: [rootDir, guidesDir],
        }),
      ).toEqual({ ok: true, realPath: fs.realpathSync(chGuide), fragment: 'intro' });

      expect(
        resolveSafeLinkTarget('my%20guide.md?mode=read#L12', {
          baseDir: guidesDir,
          allowedRoots: [rootDir, guidesDir],
        }),
      ).toEqual({ ok: true, realPath: fs.realpathSync(spacedGuide), fragment: 'L12' });

      // Sibling directory within workspace root is allowed.
      expect(
        resolveSafeLinkTarget('../reference/syntax.md#45-macros', {
          baseDir: guidesDir,
          allowedRoots: [rootDir, guidesDir],
        }),
      ).toEqual({ ok: true, realPath: fs.realpathSync(refDoc), fragment: '45-macros' });

      // Without workspace root, parent traversal escapes baseDir and is blocked.
      expect(
        resolveSafeLinkTarget('../reference/syntax.md', {
          baseDir: guidesDir,
          allowedRoots: [guidesDir],
        }),
      ).toMatchObject({ ok: false, reason: 'outside-root' });

      // Escaping workspace root via ../ is blocked.
      const relOutside = path.relative(guidesDir, outsideDoc).replace(/\\/g, '/');
      expect(
        resolveSafeLinkTarget(relOutside, {
          baseDir: guidesDir,
          allowedRoots: [rootDir, guidesDir],
        }),
      ).toMatchObject({ ok: false, reason: 'outside-root' });

      // Symlink escaping allowed root is blocked.
      const escapeLink = path.join(guidesDir, 'escape.md');
      let symlinkCreated = false;
      try {
        fs.symlinkSync(outsideDoc, escapeLink);
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      if (symlinkCreated) {
        expect(
          resolveSafeLinkTarget('escape.md', {
            baseDir: guidesDir,
            allowedRoots: [rootDir, guidesDir],
          }),
        ).toMatchObject({ ok: false, reason: 'outside-root' });
      }

      const rejected: Array<[string, string]> = [
        ['', 'empty'],
        ['#heading-only', 'empty'],
        ['javascript:alert(1)', 'remote-url'],
        ['https://example.com', 'remote-url'],
        ['file:///etc/passwd', 'remote-url'],
        ['//evil.com/a.md', 'remote-url'],
        ['/etc/passwd', 'absolute-path'],
        ['C:/Windows/win.ini', 'drive-letter'],
        ['sub\\doc.md', 'backslash'],
        ['local-guide-ch.md\u0000', 'control-char'],
        ['%E0%A4%A.md', 'invalid-encoding'],
        ['..%2fsecret.md', 'invalid-encoding'],
        ['./', 'not-a-file'],
        ['..', 'not-a-file'],
        ['missing.md', 'not-found'],
      ];
      for (const [href, expectedReason] of rejected) {
        const res = resolveSafeLinkTarget(href, {
          baseDir: guidesDir,
          allowedRoots: [rootDir, guidesDir],
        });
        expect(res.ok, `Expected "${href}" to be rejected`).toBe(false);
        if (!res.ok) {
          expect(res.reason).toBe(expectedReason);
        }
      }
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('validates openRelativeLink and maxParentDepth protocol messages', () => {
    const doc: DocumentIdentity = {
      uri: 'file:///ws/docs/guides/local-guide-en.rmd',
      openInstanceId: 'inst-1',
      revision: 3,
      configKey: 'default',
    };
    expect(
      isWebviewToHostMessage({ type: 'openRelativeLink', doc, href: 'local-guide-ch.md' }),
    ).toBe(true);
    expect(
      isWebviewToHostMessage({ type: 'openRelativeLink', doc, href: '' }),
    ).toBe(false);
    expect(
      validateWebviewMessageForIdentity(
        { type: 'openRelativeLink', doc, href: 'local-guide-ch.md' },
        doc,
      ).ok,
    ).toBe(true);
    expect(
      isHostToWebviewMessage({
        type: 'renderSnapshot',
        doc,
        compiled: null,
        source: '',
        colorScheme: 'light',
        locale: 'en',
        maxParentDepth: 2,
      }),
    ).toBe(true);
    expect(
      isHostToWebviewMessage({
        type: 'renderSnapshot',
        doc,
        compiled: null,
        source: '',
        colorScheme: 'light',
        locale: 'en',
        maxParentDepth: -1,
      }),
    ).toBe(false);
  });
});

describe('core/diagnostics', () => {
  it('merges, deduplicates, preserves macro relatedRanges, and sorts deterministically', () => {
    const macroDiag = normalizeDiagnostic(
      {
        code: 'local.macro.conflict',
        message: 'Macro call conflict',
        severity: 'error',
        range: { start: 30, end: 50 },
        relatedRanges: [
          { role: 'definition', range: { start: 0, end: 15 } },
          { role: 'use', range: { start: 30, end: 50 } },
        ],
      },
      'compiler',
      45,
    );
    expect(macroDiag.range).toEqual({ start: 30, end: 45 });
    expect(macroDiag.relatedInformation).toEqual([
      {
        role: 'definition',
        range: { start: 0, end: 15 },
        message: 'Macro definition referenced by local.macro.conflict',
      },
      {
        role: 'use',
        range: { start: 30, end: 45 },
        message: 'Macro call site (<use>) referenced by local.macro.conflict',
      },
    ]);

    const merged = mergeDiagnostics({
      authoring: [
        {
          code: 'local.warn',
          message: 'Warning later',
          severity: 'warning',
          range: { start: 10, end: 12 },
        },
        {
          code: 'local.warn',
          message: 'Warning later',
          severity: 'warning',
          range: { start: 10, end: 12 },
        },
      ],
      compiler: [
        {
          code: 'local.err',
          message: 'Error same range',
          severity: 'error',
          range: { start: 10, end: 12 },
        },
        {
          code: 'local.early',
          message: 'Earlier error',
          severity: 'error',
          range: { start: 2, end: 6 },
        },
      ],
      host: [
        {
          code: 'host.asset',
          message: 'Blocked asset',
          severity: 'warning',
          range: { start: 20, end: 30 },
        },
      ],
    });

    expect(merged.map((d) => `${d.source}:${d.code}`)).toEqual([
      'compiler:local.early',
      'compiler:local.err',
      'authoring:local.warn',
      'host:host.asset',
    ]);
  });
});

describe('manifest, TextMate grammar, and example documents', () => {
  it('offers optional Markdown preview, wraps Rhemlet source and declares restricted settings', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      activationEvents: string[];
      capabilities: { untrustedWorkspaces: { restrictedConfigurations: string[] } };
      contributes: {
        languages: Array<{ id: string; extensions: string[] }>;
        customEditors: Array<{
          viewType: string;
          displayName: string;
          priority: string;
          selector: Array<{ filenamePattern: string }>;
        }>;
        configurationDefaults: Record<string, Record<string, string>>;
        configuration: { properties: Record<string, unknown> };
      };
    };

    const lang = pkg.contributes.languages.find((l) => l.id === 'rhemlet');
    expect(lang).toBeDefined();
    expect(lang?.extensions).toEqual(['.rmd', '.reactive.md']);
    expect(lang?.extensions).not.toContain('.md');

    const customEditor = pkg.contributes.customEditors.find((e) => e.viewType === 'rhemlet.editor');
    expect(customEditor).toBeDefined();
    expect(customEditor?.priority).toBe('option');
    expect(customEditor?.displayName).toBe('Rhemlet Preview');
    expect(customEditor?.selector).toEqual([{ filenamePattern: '*.rmd' }, { filenamePattern: '*.md' }]);
    expect(pkg.contributes.configurationDefaults['[rhemlet]']['editor.wordWrap']).toBe('on');
    expect(pkg.activationEvents).toContain('onStartupFinished');

    const restricted = pkg.capabilities.untrustedWorkspaces.restrictedConfigurations;
    expect(restricted).toHaveLength(5);
    expect([...restricted].sort()).toEqual([...RESTRICTED_CONFIGURATION_KEYS].sort());
    for (const key of restricted) {
      expect(pkg.contributes.configuration.properties).toHaveProperty(key);
    }
  });

  it('has valid TextMate grammar JSON, regexes, and fenced code before reactive tags', () => {
    const grammarPath = path.join(repoRoot, 'syntaxes', 'rhemlet.tmLanguage.json');
    const grammar = JSON.parse(fs.readFileSync(grammarPath, 'utf8')) as {
      scopeName: string;
      patterns: Array<{ include?: string }>;
      repository: Record<string, unknown>;
    };

    expect(grammar.scopeName).toBe('text.html.markdown.rhemlet');

    const includes = grammar.patterns.map((p) => p.include);
    const fencedIdx = includes.indexOf('#fenced-code-block');
    const openTagIdx = includes.indexOf('#reactive-opening-tag');
    const closeTagIdx = includes.indexOf('#reactive-closing-tag');
    expect(fencedIdx).toBeGreaterThanOrEqual(0);
    expect(openTagIdx).toBeGreaterThan(fencedIdx);
    expect(closeTagIdx).toBeGreaterThan(fencedIdx);

    // Ensure every begin/end/match regex compiles cleanly.
    const checkRegexes = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) checkRegexes(item);
        return;
      }
      const record = node as Record<string, unknown>;
      for (const key of ['match', 'begin', 'end']) {
        const value = record[key];
        if (typeof value === 'string') {
          expect(() => new RegExp(value), `Invalid regex for ${key}: ${value}`).not.toThrow();
        }
      }
      for (const value of Object.values(record)) {
        checkRegexes(value);
      }
    };
    checkRegexes(grammar.repository);
  });

  it('keeps TextMate built-in tags and expression functions synced with @rhemlet/engine', () => {
    const grammarPath = path.join(repoRoot, 'syntaxes', 'rhemlet.tmLanguage.json');
    const grammar = JSON.parse(fs.readFileSync(grammarPath, 'utf8')) as {
      repository: {
        'reactive-opening-tag': { begin: string };
        'reactive-closing-tag': { match: string };
        'expr-function': { match: string };
      };
    };

    const extractAlternation = (pattern: string): string[] => {
      const match = pattern.match(/\(\?:([^)]+)\)/);
      expect(match, `Missing alternation group in pattern: ${pattern}`).not.toBeNull();
      return match![1].split('|').map((item) => item.replace(/^\(/, ''));
    };

    const openTags = extractAlternation(grammar.repository['reactive-opening-tag'].begin);
    const closeTags = extractAlternation(grammar.repository['reactive-closing-tag'].match);
    const exprFunctions = extractAlternation(grammar.repository['expr-function'].match);

    // Pull built-in tags from @rhemlet/engine/authoring (`use` is the macro call tag).
    const authoringTags = completeLocalSource('<', 1)
      .filter((item) => item.kind === 'tag')
      .map((item) => item.label);
    const expectedTags = new Set([...authoringTags, 'use']);

    expect(expectedTags.has('css')).toBe(true);
    expect(expectedTags.has('javascript')).toBe(true);
    expect(new Set(openTags)).toEqual(expectedTags);
    expect(new Set(closeTags)).toEqual(expectedTags);

    for (const removed of ['callout', 'kpi', 'formula', 'live-value']) {
      expect(openTags).not.toContain(removed);
      expect(closeTags).not.toContain(removed);
    }

    // Verify all 6 previously missing expression functions are covered, and every
    // listed function is recognized by @rhemlet/engine's expression compiler.
    for (const fn of ['variance', 'stddev', 'median', 'quantile', 'select', 'derive']) {
      expect(exprFunctions).toContain(fn);
    }
    const isUnknownFunction = (fn: string): boolean => {
      const res = compileLocal(`{{ ${fn}() }}`, { strict: true });
      return res.diagnostics.some(
        (d) => d.code === 'local.expression.unknown-function' || /unknown function/i.test(d.message),
      );
    };
    for (const fn of exprFunctions) {
      expect(isUnknownFunction(fn), `Grammar function "${fn}" is unknown to @rhemlet/engine`).toBe(false);
    }
  });

  it.each([
    'slider-formula.rmd',
    'budget-macro.rmd',
    'structured-samples.rmd',
    'long-lecture.rmd',
  ])('compiles examples/%s cleanly with strict: true', (filename) => {
    const filePath = path.join(repoRoot, 'examples', filename);
    const source = fs.readFileSync(filePath, 'utf8');
    const result = compileLocal(source, { strict: true });
    const errors = result.diagnostics.filter((d) => d.severity === 'error');
    expect(errors, `Strict compile errors in ${filename}: ${JSON.stringify(errors, null, 2)}`).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
