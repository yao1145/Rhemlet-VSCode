import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { compileLocal, createLocalRuntime } from '@rhemlet/engine';
import { renderLocalStaticDocument } from '@rhemlet/engine/react/server';
import {
  PreviewController,
  createAssetResolvers,
  findBestSourceElement,
  isSafeRelativeLink,
} from '../src/webview/preview-controller';
import {
  REQUIRED_WEBVIEW_MODULE_KEYS,
  installWebviewModuleBridge,
} from '../src/webview/project-bridge';
import type { DocumentIdentity, RenderSnapshotMessage } from '../src/core/protocol';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..');
function resolveSiblingRepo(candidates: readonly string[]): string {
  for (const name of candidates) {
    const candidate = path.resolve(repoRoot, '..', name);
    if (existsSync(candidate)) return candidate;
  }
  return path.resolve(repoRoot, '..', candidates[0]);
}
const samplesPath = path.resolve(
  resolveSiblingRepo(['Rhemlet', 'ReactiveMD']),
  'examples',
  'local',
  'structured-samples.rmd',
);

function makeDocIdentity(overrides: Partial<DocumentIdentity> = {}): DocumentIdentity {
  return {
    uri: 'file:///workspace/sample.rmd',
    openInstanceId: 'open-1',
    revision: 1,
    configKey: 'default',
    ...overrides,
  };
}

function makeSnapshot(
  doc: DocumentIdentity,
  source: string,
  compiled: unknown,
  extra: Partial<RenderSnapshotMessage> = {},
): RenderSnapshotMessage {
  return {
    type: 'renderSnapshot',
    doc,
    source,
    compiled,
    colorScheme: 'light',
    locale: 'en',
    ...extra,
  };
}

describe('PreviewController & structured-samples evaluation', () => {
  it.each([
    ['structuredClone', (doc: unknown) => structuredClone(doc)],
    ['JSON round-trip', (doc: unknown) => JSON.parse(JSON.stringify(doc))],
  ])(
    'evaluates structured-samples.rmd accurately after %s',
    (_label, roundTrip) => {
      const source = readFileSync(samplesPath, 'utf8');
      const compiled = compileLocal(source);
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) return;

      const transferred = roundTrip(compiled.document);
      const controller = new PreviewController();
      try {
        const docId = makeDocIdentity({ uri: 'file:///workspace/structured-samples.rmd' });
        const state = controller.applyRenderSnapshot(makeSnapshot(docId, source, transferred));
        const runtime = state.runtime;
        expect(runtime).not.toBeNull();
        if (!runtime) return;

        const keptIds = () => runtime.evaluate("map(kept, item['id'])") as string[];
        const meanValue = () => {
          const kept = keptIds();
          return kept.length > 0 ? runtime.evaluate('average(values)') : null;
        };

        // Initial threshold = 20
        expect(runtime.getParameter('threshold')).toBe(20);
        expect(keptIds()).toEqual(['B', 'C']);
        expect(meanValue()).toBe(25);

        // threshold -> 30
        expect(runtime.setParameter('threshold', 30)).toEqual([]);
        expect(keptIds()).toEqual(['C']);
        expect(meanValue()).toBe(30);

        // threshold -> 31
        expect(runtime.setParameter('threshold', 31)).toEqual([]);
        expect(keptIds()).toEqual([]);
        expect(meanValue()).toBeNull();

        // threshold -> 20
        expect(runtime.setParameter('threshold', 20)).toEqual([]);
        expect(keptIds()).toEqual(['B', 'C']);
        expect(meanValue()).toBe(25);
      } finally {
        controller.dispose();
      }
    },
  );

  it('preserves slider value across prose edits by reusing LocalRuntime', () => {
    const sourceV1 = [
      '# Budget Plan',
      '',
      'Intro paragraph version one.',
      '',
      '<slider bind="rate" label="Rate" min="0" max="100" step="1" initial="10">',
      '<computed name="doubled" value="{{ rate * 2 }}">',
      '',
      'Doubled: {{ doubled }}',
    ].join('\n');

    const sourceV2 = sourceV1.replace(
      'Intro paragraph version one.',
      'Intro paragraph version two with extra prose explaining the scenario.',
    );

    const compiledV1 = compileLocal(sourceV1);
    const compiledV2 = compileLocal(sourceV2);
    expect(compiledV1.ok).toBe(true);
    expect(compiledV2.ok).toBe(true);
    if (!compiledV1.ok || !compiledV2.ok) return;

    const controller = new PreviewController();
    try {
      const doc1 = makeDocIdentity({ revision: 1 });
      const s1 = controller.applyRenderSnapshot(
        makeSnapshot(doc1, sourceV1, structuredClone(compiledV1.document)),
      );
      expect(s1.runtime).not.toBeNull();
      const firstRuntime = s1.runtime!;
      expect(firstRuntime.setParameter('rate', 42)).toEqual([]);
      expect(firstRuntime.evaluate('doubled')).toBe(84);

      const doc2 = makeDocIdentity({ revision: 2 });
      const s2 = controller.applyRenderSnapshot(
        makeSnapshot(doc2, sourceV2, structuredClone(compiledV2.document)),
      );
      expect(s2.runtime).toBe(firstRuntime);
      expect(s2.runtimeGeneration).toBe(s1.runtimeGeneration);
      expect(s2.runtime?.getParameter('rate')).toBe(42);
      expect(s2.runtime?.evaluate('doubled')).toBe(84);
      expect(s2.stale).toBe(false);
      expect(s2.renderState).toBe('normal');
    } finally {
      controller.dispose();
    }
  });

  it('supports recovered state on fresh broken doc with tolerant AST and stale-previous fallback', () => {
    const brokenSource = '<slider bind="rate" label="Rate" min="0" max="10" initial="4">\n\n<data-table label="T">';
    const tolerantCompiled = compileLocal(brokenSource, { strict: false });
    expect(tolerantCompiled.ok).toBe(true);
    expect(tolerantCompiled.document).toBeDefined();
    if (!tolerantCompiled.document) return;

    const diag = {
      code: 'local.tag.unclosed',
      message: 'Unclosed tag <data-table>',
      severity: 'error' as const,
      range: { start: 64, end: 87 },
    };

    const controller = new PreviewController();
    try {
      // Explicit recovered state
      const doc1 = makeDocIdentity({ uri: 'file:///workspace/recovered.rmd', revision: 1 });
      const s1 = controller.applyRenderSnapshot(
        makeSnapshot(doc1, brokenSource, structuredClone(tolerantCompiled.document), {
          renderState: 'recovered',
          diagnostics: [diag],
        }),
      );
      expect(s1.renderState).toBe('recovered');
      expect(s1.stale).toBe(false);
      expect(s1.runtime).not.toBeNull();
      expect(s1.diagnostics).toHaveLength(1);
      expect(s1.runtime?.getParameter('rate')).toBe(4);
    } finally {
      controller.dispose();
    }

    // No previous valid preview + stale-previous + valid tolerant AST -> renders as recovered
    const controller2 = new PreviewController();
    try {
      const doc1 = makeDocIdentity({ uri: 'file:///workspace/fresh-broken.rmd', revision: 1 });
      const s1 = controller2.applyRenderSnapshot(
        makeSnapshot(doc1, brokenSource, structuredClone(tolerantCompiled.document), {
          renderState: 'stale-previous',
          stale: true,
          diagnostics: [diag],
        }),
      );
      expect(s1.renderState).toBe('recovered');
      expect(s1.stale).toBe(false);
      expect(s1.runtime).not.toBeNull();
      expect(s1.diagnostics).toHaveLength(1);
    } finally {
      controller2.dispose();
    }
  });

  it('retains last-known-good runtime on stale-previous snapshot and recovers cleanly to normal', () => {
    const goodSource = [
      '<slider bind="count" label="Count" min="0" max="50" step="1" initial="5">',
      '',
      'Value: {{ count * 10 }}',
    ].join('\n');
    const goodCompiled = compileLocal(goodSource);
    expect(goodCompiled.ok).toBe(true);
    if (!goodCompiled.ok) return;

    const controller = new PreviewController();
    try {
      const doc1 = makeDocIdentity({ revision: 1 });
      const s1 = controller.applyRenderSnapshot(
        makeSnapshot(doc1, goodSource, structuredClone(goodCompiled.document)),
      );
      expect(s1.renderState).toBe('normal');
      const originalRuntime = s1.runtime!;
      expect(originalRuntime.setParameter('count', 12)).toEqual([]);

      const doc2 = makeDocIdentity({ revision: 2 });
      const diag = {
        code: 'local.parse.unclosed',
        message: 'Unclosed expression',
        severity: 'error' as const,
        range: { start: 0, end: 5 },
      };
      const s2 = controller.applyRenderSnapshot(
        makeSnapshot(doc2, '<slider bind="count" {{', null, {
          renderState: 'stale-previous',
          stale: true,
          diagnostics: [diag],
        }),
      );
      expect(s2.renderState).toBe('stale-previous');
      expect(s2.stale).toBe(true);
      expect(s2.runtime).toBe(originalRuntime);
      expect(s2.document).toEqual(s1.document);
      expect(s2.diagnostics).toHaveLength(1);
      expect(s2.diagnostics[0].code).toBe('local.parse.unclosed');
      expect(s2.runtime?.getParameter('count')).toBe(12);

      // Recovery on revision 3
      const doc3 = makeDocIdentity({ revision: 3 });
      const recoveredSource = `${goodSource}\n\nRecovered.`;
      const recoveredCompiled = compileLocal(recoveredSource);
      expect(recoveredCompiled.ok).toBe(true);
      if (!recoveredCompiled.ok) return;

      const s3 = controller.applyRenderSnapshot(
        makeSnapshot(doc3, recoveredSource, structuredClone(recoveredCompiled.document), {
          renderState: 'normal',
        }),
      );
      expect(s3.renderState).toBe('normal');
      expect(s3.stale).toBe(false);
      expect(s3.diagnostics).toEqual([]);
      expect(s3.runtime).toBe(originalRuntime);
      expect(s3.runtime?.getParameter('count')).toBe(12);
    } finally {
      controller.dispose();
    }
  });

  it('captures exact DocumentIdentity, parameters, stateFile, and macroState', () => {
    const macroSource = [
      '<!-- rhemlet: local-draft-4 + macros -->',
      '<number bind="base" label="Base" initial="3">',
      '<use macro="doubler" amount="{{ base }}">',
      '<macro name="doubler" params="amount">',
      '<slider bind="localStep" label="Step" min="0" max="10" step="1" initial="2">',
      'Result: {{ amount + localStep }}',
      '</macro>',
    ].join('\n');

    const compiled = compileLocal(macroSource);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const controller = new PreviewController();
    try {
      const docId = makeDocIdentity({
        uri: 'file:///workspace/macro-demo.rmd',
        openInstanceId: 'inst-macro',
        revision: 7,
        configKey: 'cfg-macro',
      });
      const state = controller.applyRenderSnapshot(
        makeSnapshot(docId, macroSource, structuredClone(compiled.document)),
      );
      expect(state.runtime).not.toBeNull();
      expect(state.runtime?.setParameter('base', 9)).toEqual([]);

      const snapshotMsg = controller.captureStateSnapshot({
        type: 'requestStateSnapshot',
        requestId: 'req-42',
        doc: docId,
      });

      expect(snapshotMsg).not.toBeNull();
      expect(snapshotMsg?.type).toBe('stateSnapshot');
      expect(snapshotMsg?.requestId).toBe('req-42');
      expect(snapshotMsg?.doc).toEqual(docId);
      expect(snapshotMsg?.state.parameters).toEqual({ base: 9 });
      expect(snapshotMsg?.state.stateFile).toMatchObject({
        format: 'rhemlet-state/v1',
        parameters: { base: 9 },
      });
      expect(snapshotMsg?.state.macroState).toMatchObject({
        format: 'rhemlet-macro-state/v1',
      });
    } finally {
      controller.dispose();
    }
  });
});

describe('installWebviewModuleBridge', () => {
  it('exposes all required React and Rhemlet module keys', () => {
    const registry = installWebviewModuleBridge();
    expect(globalThis.__RHM_WEBVIEW_MODULES__).toBe(registry);

    for (const key of REQUIRED_WEBVIEW_MODULE_KEYS) {
      expect(Object.hasOwn(registry, key)).toBe(true);
      expect(registry[key]).toBeTruthy();
    }

    const reactMod = registry.react as { createElement?: unknown };
    const rmdReactMod = registry['@rhemlet/engine/react'] as { LocalDocumentView?: unknown };
    const rmdRuntimeMod = registry['@rhemlet/engine/react/runtime'] as { useTicker?: unknown };
    expect(typeof reactMod.createElement).toBe('function');
    expect(typeof rmdReactMod.LocalDocumentView).toBe('function');
    expect(typeof rmdRuntimeMod.useTicker).toBe('function');
  });
});

describe('createAssetResolvers', () => {
  it('resolves mapped relative raster images and blocks unauthorized URLs', () => {
    const resolvers = createAssetResolvers({
      './img/chart.png': 'https://file+.vscode-resource.vscode-cdn.net/ws/img/chart.png',
    });

    expect(resolvers.urlPolicy('./img/chart.png', 'image')).toBe(true);
    expect(resolvers.urlPolicy('img/chart.png', 'image')).toBe(true);
    expect(resolvers.imageResolver('./img/chart.png')).toBe(
      'https://file+.vscode-resource.vscode-cdn.net/ws/img/chart.png',
    );
    expect(resolvers.imageResolver('img/chart.png')).toBe(
      'https://file+.vscode-resource.vscode-cdn.net/ws/img/chart.png',
    );

    // Unauthorized paths/schemes must be rejected.
    expect(resolvers.urlPolicy('../secret.png', 'image')).toBe(false);
    expect(resolvers.urlPolicy('./diagram.svg', 'image')).toBe(false);
    expect(resolvers.urlPolicy('file:///etc/passwd', 'image')).toBe(false);
    expect(resolvers.urlPolicy('javascript:alert(1)', 'link')).toBe(false);
    expect(resolvers.urlPolicy('./unmapped.png', 'image')).toBe(false);
    expect(resolvers.imageResolver('./unmapped.png')).toBeNull();
    expect(resolvers.imageResolver('../secret.png')).toBeNull();

    // Standard safe links and same-directory relative links remain allowed.
    expect(resolvers.urlPolicy('https://example.com', 'link')).toBe(true);
    expect(resolvers.urlPolicy('mailto:user@example.com', 'link')).toBe(true);
    expect(resolvers.urlPolicy('tel:+1234567890', 'link')).toBe(true);
    expect(resolvers.urlPolicy('#section-1', 'link')).toBe(true);
    expect(resolvers.urlPolicy('local-guide-ch.md', 'link')).toBe(true);
    expect(resolvers.urlPolicy('./local-guide-ch.md#intro', 'link')).toBe(true);
    expect(resolvers.urlPolicy('sub/guide.md', 'link')).toBe(true);
    expect(resolvers.urlPolicy('my%20guide.md', 'link')).toBe(true);

    // Unsafe or escaping links are rejected when maxParentDepth defaults to 0.
    expect(resolvers.urlPolicy('../outside.md', 'link')).toBe(false);
    expect(resolvers.urlPolicy('%2e%2e/outside.md', 'link')).toBe(false);
    expect(resolvers.urlPolicy('file:///etc/passwd', 'link')).toBe(false);
    expect(resolvers.urlPolicy('command:workbench.action.terminal.new', 'link')).toBe(false);
    expect(resolvers.urlPolicy('vscode://file/etc/passwd', 'link')).toBe(false);
    expect(resolvers.urlPolicy('/etc/passwd', 'link')).toBe(false);
    expect(resolvers.urlPolicy('//evil.com/phish', 'link')).toBe(false);
    expect(resolvers.urlPolicy('C:/Windows/win.ini', 'link')).toBe(false);
    expect(resolvers.urlPolicy('sub\\guide.md', 'link')).toBe(false);
    expect(resolvers.urlPolicy('./', 'link')).toBe(false);

    // Workspace-bounded parent traversal is permitted up to maxParentDepth.
    const workspaceResolvers = createAssetResolvers({}, { maxParentDepth: 2 });
    expect(
      workspaceResolvers.urlPolicy('../reference/local-interaction-syntax-en.md#45', 'link'),
    ).toBe(true);
    expect(workspaceResolvers.urlPolicy('../../README.md', 'link')).toBe(true);
    expect(workspaceResolvers.urlPolicy('../../../outside.md', 'link')).toBe(false);
    expect(isSafeRelativeLink('local-guide-ch.md')).toBe(true);
  });

  it('renders same-directory relative links as navigable anchors instead of rejected spans', () => {
    const source = '**English** · [中文](local-guide-ch.md)';
    const compiled = compileLocal(source);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const runtime = createLocalRuntime(compiled.document);
    try {
      const resolvers = createAssetResolvers({});
      const result = renderLocalStaticDocument({
        document: compiled.document,
        runtime,
        locale: 'zh',
        urlPolicy: resolvers.urlPolicy,
        imageResolver: resolvers.imageResolver,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.markup).toContain('href="local-guide-ch.md"');
      expect(result.markup).not.toContain('md-link-rejected');
    } finally {
      runtime.dispose();
    }
  });
});

describe('findBestSourceElement', () => {
  it('picks narrowest containing element or closest preceding block', () => {
    let outer: HTMLElement | undefined;
    let inner: HTMLElement | undefined;
    const makeEl = (start: number, end: number, tag = 'div'): HTMLElement =>
      ({
        tagName: tag.toUpperCase(),
        getAttribute(name: string) {
          if (name === 'data-rhm-source-start') return String(start);
          if (name === 'data-rhm-source-end') return String(end);
          return null;
        },
        contains(other: unknown) {
          return this === outer && other === inner;
        },
      }) as unknown as HTMLElement;

    // Minimal HTMLElement shim for Node test environment.
    const prevHTMLElement = globalThis.HTMLElement;
    globalThis.HTMLElement = class {} as typeof HTMLElement;
    try {
      outer = makeEl(0, 100);
      inner = makeEl(20, 40);
      const later = makeEl(120, 150);
      Object.setPrototypeOf(outer, globalThis.HTMLElement.prototype);
      Object.setPrototypeOf(inner, globalThis.HTMLElement.prototype);
      Object.setPrototypeOf(later, globalThis.HTMLElement.prototype);

      const container = {
        querySelectorAll: () => [outer, inner, later],
      } as unknown as ParentNode;

      expect(findBestSourceElement(container, { start: 25, end: 30 })).toBe(inner);
      expect(findBestSourceElement(container, { start: 105, end: 110 })).toBe(outer);
    } finally {
      globalThis.HTMLElement = prevHTMLElement;
    }
  });
});

describe('numeric input rendering regression check', () => {
  it('renders Step 1 cleanly without a leading separator dot when only initial is set', () => {
    const source = '<number bind="threshold" initial="20" label="Threshold">';
    const compiled = compileLocal(source);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const runtime = createLocalRuntime(compiled.document);
    try {
      const result = renderLocalStaticDocument({
        document: compiled.document,
        runtime,
        locale: 'en',
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.markup).toContain('Step 1');
      expect(result.markup).not.toMatch(/·\s*Step 1/);
    } finally {
      runtime.dispose();
    }
  });
});
