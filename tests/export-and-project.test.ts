import { materializeSciFiTheme } from '../scripts/sci-fi-fixture.mjs';
import * as fs from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { build as viteBuild } from 'vite';
import { compileLocal, createLocalRuntime, createLocalStateFile } from '@rhemlet/engine';
import { createReactHost } from '@rhemlet/engine/react';
import type { LocalViteApi } from '@rhemlet/engine/build';
import {
  collectDocumentAssetRefs,
  collectInlineExportAssets,
  createExportAssetPolicy,
  resolveWebviewAssetPaths,
} from '../src/export/asset-collector';
import {
  ExportCompileError,
  ExportStateMismatchError,
  exportDocumentToHtml,
  writeFileAtomically,
} from '../src/export/html-exporter';
import {
  exportDocumentToPdf,
  PdfUnavailableError,
  probePdfCapability,
} from '../src/export/pdf-exporter';
import {
  linkProjectPackages,
  resolveEngineExamplePath,
} from './project-fixture';
import { getBundledEngineVersion, ProjectManager } from '../src/project/project-manager';
import { RhemletLanguageService } from '../src/service/language-service';
import { createInProcessTransport } from '../src/service/worker-client';
import { createWorkerMessageHandler } from '../src/worker/analysis-worker';

const WORKSPACE_ROOT = path.resolve(__dirname, '..');
const STRUCTURED_SAMPLES_PATH = resolveEngineExamplePath('local', 'structured-samples.rmd');
const DISCOUNT_FIXTURE_DIR = resolveEngineExamplePath('p4-discount-selector');

// Minimal valid 1x1 transparent PNG.
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const tempDirs: string[] = [];

it('exports a large Markdown PNG without resolving its data URL as a local file', async () => {
  const bytes = Buffer.concat([TINY_PNG_BYTES, Buffer.alloc(800_000)]);
  const url = 'data:image/png;base64,' + bytes.toString('base64');
  const result = await exportDocumentToHtml({
    source: '![E28336 Accepted](' + url + ')', mode: 'static', title: 'Inline',
    baseDir: WORKSPACE_ROOT, strictAssets: true,
  });
  expect(result.imageCount).toBe(1);
  expect(result.html.includes('src="' + url + '"')).toBe(true);
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = fs.realpathSync.native(await mkdtemp(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function populateDiscountAndSciFiWorkspace(root: string): Promise<void> {
  const pluginDir = path.join(root, 'plugin', 'discount-selector');
  const themeDir = path.join(root, 'theme', 'sci-fi');
  await mkdir(pluginDir, { recursive: true });
  await mkdir(path.dirname(themeDir), { recursive: true });

  // Copy real discount-selector sources into plugin/discount-selector.
  await cp(path.join(DISCOUNT_FIXTURE_DIR, 'src'), path.join(pluginDir, 'src'), {
    recursive: true,
  });
  await writeFile(
    path.join(pluginDir, 'index.tsx'),
    `export { reactPreset as default, reactPreset } from './src/react.js';\n`,
    'utf8',
  );

  // A standalone fixture by default; callers can opt into a Market checkout.
  materializeSciFiTheme(themeDir);
}

describe('HTML exporter (interactive & static)', () => {
  it.each(['static', 'interactive'] as const)('preserves prose line breaks in %s output', async (mode) => {
    const result = await exportDocumentToHtml({ source: '风起。\n风停。', title: '第一章', mode });
    const paragraph = result.html.match(/<p>.*?风起。.*?<\/p>/)?.[0];
    expect(paragraph).toMatch(/风起。.*<br\s*\/?>.*风停。/);
  });

  it('exports structured-samples.rmd in interactive and static modes with initial values and atomic writes', async () => {
    const source = await readFile(STRUCTURED_SAMPLES_PATH, 'utf8');
    const outDir = await makeTempDir('rhm-vscode-html-');
    const interactiveOut = path.join(outDir, 'interactive.html');
    const staticOut = path.join(outDir, 'static.html');

    const interactive = await exportDocumentToHtml({
      source,
      mode: 'interactive',
      title: 'Structured Samples (Interactive)',
      outputPath: interactiveOut,
    });

    expect(interactive.mode).toBe('interactive');
    expect(interactive.stateSource).toBe('initial');
    expect(interactive.state.parameters.threshold).toBe(20);
    expect(interactive.html).toContain('Mean: 25');
    expect(interactive.html).toContain('<script');
    expect(interactive.html).toContain('rhemlet-html');
    expect(interactive.html).toContain('Structured Samples (Interactive)');
    // Verify offline standalone bundle script is embedded in interactive output.
    expect(interactive.html.length).toBeGreaterThan(50_000);

    const diskInteractive = await readFile(interactiveOut, 'utf8');
    expect(diskInteractive).toBe(interactive.html);

    const staticResult = await exportDocumentToHtml({
      source,
      mode: 'static',
      title: 'Structured Samples (Static)',
      outputPath: staticOut,
    });

    expect(staticResult.mode).toBe('static');
    expect(staticResult.state.parameters.threshold).toBe(20);
    expect(staticResult.html).toContain('Mean: 25');
    expect(staticResult.html).toContain('content="static"');
    expect(staticResult.html.length).toBeLessThan(interactive.html.length);

    // No temp files left behind after atomic writes.
    const files = await readdir(outDir);
    expect(files.filter((f) => f.includes('.rhm-tmp-'))).toEqual([]);
    expect(files.sort()).toEqual(['interactive.html', 'static.html']);
  });

  it('exports custom preview snapshot (threshold = 30) using real language service identities and rejects mismatches', async () => {
    const source = await readFile(STRUCTURED_SAMPLES_PATH, 'utf8');
    const defaultHost = createReactHost();
    const service = new RhemletLanguageService({
      transport: createInProcessTransport(createWorkerMessageHandler()),
    });

    try {
      const outcome = await service.openDocument(
        'file:///workspace/structured-samples.rmd',
        source,
        7,
      );
      expect(outcome.accepted).toBe(true);
      const doc = outcome.doc;
      expect(doc.configKey).not.toBe(doc.hostConfigKey);
      expect(doc.hostConfigKey).toBe(defaultHost.config.key);

      const compiled = compileLocal(source, {
        config: defaultHost.config,
        strict: true,
        sourcePhase: 'final',
      });
      expect(compiled.ok).toBe(true);
      if (!compiled.ok) return;

      const runtime = createLocalRuntime(compiled.document);
      runtime.setParameter('threshold', 30);
      const snapshotState = createLocalStateFile(compiled.document, runtime.getParameters());
      runtime.dispose();
      const hostConfigKey = doc.hostConfigKey!;

      const exported = await exportDocumentToHtml({
        source,
        mode: 'static',
        title: 'Snapshot Export',
        stateSource: 'preview',
        stateSnapshot: {
          stateFile: snapshotState,
          expectedRevision: doc.revision,
          actualRevision: doc.revision,
          expectedCompileOptionsKey: doc.configKey,
          actualCompileOptionsKey: doc.configKey,
          expectedHostConfigKey: hostConfigKey,
          actualHostConfigKey: hostConfigKey,
        },
      });

      expect(exported.stateSource).toBe('preview');
      expect(exported.state.parameters.threshold).toBe(30);
      expect(exported.html).toContain('Mean: 30');
      expect(exported.html).not.toContain('Mean: 25');

      // Revision mismatch must reject cleanly.
      await expect(
        exportDocumentToHtml({
          source,
          mode: 'static',
          title: 'Stale Revision',
          stateSource: 'preview',
          stateSnapshot: {
            stateFile: snapshotState,
            expectedRevision: doc.revision + 1,
            actualRevision: doc.revision,
            expectedCompileOptionsKey: doc.configKey,
            actualCompileOptionsKey: doc.configKey,
            expectedHostConfigKey: hostConfigKey,
            actualHostConfigKey: hostConfigKey,
          },
        }),
      ).rejects.toBeInstanceOf(ExportStateMismatchError);

      // Compile options key mismatch must reject cleanly.
      await expect(
        exportDocumentToHtml({
          source,
          mode: 'static',
          title: 'Wrong Compile Options',
          stateSource: 'preview',
          stateSnapshot: {
            stateFile: snapshotState,
            expectedRevision: doc.revision,
            actualRevision: doc.revision,
            expectedCompileOptionsKey: doc.configKey,
            actualCompileOptionsKey: 'stale-compile-options-key',
            expectedHostConfigKey: hostConfigKey,
            actualHostConfigKey: hostConfigKey,
          },
        }),
      ).rejects.toBeInstanceOf(ExportStateMismatchError);

      // Host config key mismatch must reject cleanly.
      await expect(
        exportDocumentToHtml({
          source,
          mode: 'static',
          title: 'Wrong Host Config',
          stateSource: 'preview',
          stateSnapshot: {
            stateFile: snapshotState,
            expectedRevision: doc.revision,
            actualRevision: doc.revision,
            expectedCompileOptionsKey: doc.configKey,
            actualCompileOptionsKey: doc.configKey,
            expectedHostConfigKey: hostConfigKey,
            actualHostConfigKey: 'rhm-stale-host-config',
          },
        }),
      ).rejects.toBeInstanceOf(ExportStateMismatchError);

      // Snapshot host config key differing from active export host must reject cleanly.
      await expect(
        exportDocumentToHtml({
          source,
          mode: 'static',
          title: 'Mismatched Active Host',
          stateSource: 'preview',
          stateSnapshot: {
            stateFile: snapshotState,
            expectedRevision: doc.revision,
            actualRevision: doc.revision,
            expectedCompileOptionsKey: doc.configKey,
            actualCompileOptionsKey: doc.configKey,
            expectedHostConfigKey: 'rhm-other-host-config',
            actualHostConfigKey: 'rhm-other-host-config',
          },
        }),
      ).rejects.toBeInstanceOf(ExportStateMismatchError);
    } finally {
      await service.dispose();
    }
  });

  it('throws ExportCompileError when strict final compilation fails', async () => {
    const brokenSource = '# Broken\n\n<number bind="x" initial="1">\n<toggle bind="x" initial="true">\n';
    await expect(
      exportDocumentToHtml({
        source: brokenSource,
        mode: 'static',
        title: 'Broken',
      }),
    ).rejects.toBeInstanceOf(ExportCompileError);
  });

  it('writeFileAtomically creates parent dirs and leaves no temp file on success', async () => {
    const dir = await makeTempDir('rhm-atomic-');
    const target = path.join(dir, 'nested', 'out.html');
    await writeFileAtomically(target, '<!doctype html><title>ok</title>');
    expect(await readFile(target, 'utf8')).toBe('<!doctype html><title>ok</title>');
    const entries = await readdir(path.dirname(target));
    expect(entries).toEqual(['out.html']);
  });
});

describe('Asset collector & security', () => {
  it('inlines valid PNG and rejects parent traversal, SVG, and outside-root symlinks', async () => {
    const root = await makeTempDir('rhm-assets-root-');
    const outside = await makeTempDir('rhm-assets-outside-');
    const docDir = path.join(root, 'docs');
    const imgDir = path.join(docDir, 'images');
    await mkdir(imgDir, { recursive: true });

    const okPngPath = path.join(imgDir, 'ok.png');
    const svgPath = path.join(imgDir, 'bad.svg');
    const escapePngPath = path.join(outside, 'escape.png');
    await writeFile(okPngPath, TINY_PNG_BYTES);
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
    await writeFile(escapePngPath, TINY_PNG_BYTES);

    const symlinkPath = path.join(imgDir, 'link-escape.png');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(escapePngPath, symlinkPath, 'file');
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows environments without Developer Mode may return EPERM.
      symlinkCreated = false;
    }

    const mdLines = [
      '# Images',
      '',
      '![ok](images/ok.png)',
      '![traversal](../escape.png)',
      '![svg](images/bad.svg)',
      '![remote](https://example.com/ignored.png)',
    ];
    if (symlinkCreated) {
      mdLines.push('![symlink](images/link-escape.png)');
    }
    const source = mdLines.join('\n');

    const compiled = compileLocal(source, { strict: true, sourcePhase: 'final' });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const refs = collectDocumentAssetRefs(compiled.document);
    expect(refs).toContain('images/ok.png');
    expect(refs).toContain('../escape.png');
    expect(refs).toContain('images/bad.svg');
    expect(refs).not.toContain('https://example.com/ignored.png');

    const webviewAssets = resolveWebviewAssetPaths(compiled.document, docDir, [root]);
    expect(webviewAssets.resolved['images/ok.png']).toBe(fs.realpathSync(okPngPath));
    expect(webviewAssets.rejected.find((r) => r.url === '../escape.png')?.reason).toBe('parent-traversal');
    expect(webviewAssets.rejected.find((r) => r.url === 'images/bad.svg')?.reason).toBe('svg-forbidden');
    if (symlinkCreated) {
      expect(webviewAssets.rejected.find((r) => r.url === 'images/link-escape.png')?.reason).toBe('outside-root');
    }

    const inlineAssets = collectInlineExportAssets(compiled.document, docDir, [root]);
    expect(inlineAssets.imageCount).toBe(1);
    expect(inlineAssets.totalBytes).toBe(TINY_PNG_BYTES.byteLength);
    expect(inlineAssets.images['images/ok.png']).toBe(
      `data:image/png;base64,${TINY_PNG_BYTES.toString('base64')}`,
    );
    expect(inlineAssets.rejected.some((r) => r.url === '../escape.png')).toBe(true);
    expect(inlineAssets.rejected.some((r) => r.url === 'images/bad.svg')).toBe(true);

    const policy = createExportAssetPolicy(inlineAssets.images);
    expect(policy.urlPolicy('images/ok.png', 'image')).toBe(true);
    expect(policy.imageResolver('images/ok.png')).toBe(inlineAssets.images['images/ok.png']);
    expect(policy.urlPolicy('../escape.png', 'image')).toBe(false);
    expect(policy.imageResolver('../escape.png')).toBeNull();
    expect(policy.urlPolicy('https://example.com', 'link')).toBe(true);
  });
});

describe('PDF capability probe & export', () => {
  it('blocks custom executablePath in Restricted Mode and reports guidance when missing', async () => {
    const restricted = await probePdfCapability({
      isTrusted: false,
      executablePath: 'C:/nonexistent/custom-chrome.exe',
    });
    expect(restricted.customExecutableIgnored).toBe(true);
    expect(restricted.customExecutableIgnoredReason).toContain('Restricted Mode');

    const missing = await probePdfCapability({
      isTrusted: true,
      executablePath: path.join(os.tmpdir(), 'definitely-missing-chromium-binary.exe'),
    });
    expect(missing.available).toBe(false);
    expect(missing.customExecutableIgnored).toBe(false);
    expect(missing.guidance?.installPlaywright).toContain('playwright');
    expect(missing.guidance?.installChromium).toContain('chromium');
    expect(missing.guidance?.fallbackInstructions).toContain('Static HTML');

    await expect(
      exportDocumentToPdf({
        source: '# PDF Fallback Test\n\nHello.\n',
        title: 'PDF Fallback Test',
        isTrusted: true,
        executablePath: path.join(os.tmpdir(), 'definitely-missing-chromium-binary.exe'),
      }),
    ).rejects.toBeInstanceOf(PdfUnavailableError);
  });

  it('resolves bundled playwright-core, detects local Chromium browser, and exports valid %PDF- output', async () => {
    const probe = await probePdfCapability({ isTrusted: true });
    expect(probe.playwrightInstalled).toBe(true);
    const source = await readFile(STRUCTURED_SAMPLES_PATH, 'utf8');

    if (probe.available) {
      expect(probe.chromiumAvailable).toBe(true);
      expect(probe.executablePath).toBeTruthy();
      expect(fs.existsSync(probe.executablePath!)).toBe(true);

      const outDir = await makeTempDir('rhm-pdf-');
      const pdfPath = path.join(outDir, 'report.pdf');
      const result = await exportDocumentToPdf({
        source,
        title: 'Structured Samples PDF',
        isTrusted: true,
        outputPath: pdfPath,
        format: 'A4',
      });
      expect(result.bytes.byteLength).toBeGreaterThan(1000);
      expect(Buffer.from(result.bytes.subarray(0, 5)).toString('ascii')).toBe('%PDF-');
      expect((await readdir(outDir)).filter((f) => f.includes('.rhm-tmp-'))).toEqual([]);
    } else {
      expect(probe.guidance?.installPlaywright).toContain('playwright-core');
      expect(probe.guidance?.installChromium).toContain('chromium');
      expect(probe.guidance?.fallbackInstructions).toContain('Static HTML');
      await expect(
        exportDocumentToPdf({
          source,
          title: 'Structured Samples PDF',
          isTrusted: true,
        }),
      ).rejects.toBeInstanceOf(PdfUnavailableError);
    }
  }, 60_000);
});

describe('V-Project ProjectManager (p4-discount-selector + sci-fi)', () => {
  const DISCOUNT_DOC = [
    '<theme name="sci-fi" />',
    '',
    '# Quote Builder',
    '',
    '<discount-selector bind="rate" label="VIP Discount" state-key="vip" initial="15" />',
    '',
    'Selected rate: {{ rate }}%',
    '',
  ].join('\n');

  it('reports only missing project dependencies with the installed @rhemlet/engine version before attempting a build', async () => {
    const installedEnginePkg = JSON.parse(
      await readFile(path.join(WORKSPACE_ROOT, 'node_modules', '@rhemlet', 'engine', 'package.json'), 'utf8'),
    ) as { readonly version: string };
    expect(getBundledEngineVersion()).toBe(installedEnginePkg.version);

    const root = await makeTempDir('rhm-proj-incomplete-');
    linkProjectPackages(root, ['vite']);
    const manager = new ProjectManager({ cacheDir: await makeTempDir('rhm-proj-cache-') });
    try {
      const state = await manager.loadWorkspace({ root, isTrusted: true, enabled: true });
      expect(state.status).toBe('error');
      expect(state.lastError).toContain(
        `npm install -D @rhemlet/engine@${installedEnginePkg.version} react@^19 react-dom@^19`,
      );
    } finally {
      await manager.dispose();
    }
  });

  it('refuses to load extensions in Restricted Mode', async () => {
    const root = await makeTempDir('rhm-proj-untrusted-');
    const cacheDir = await makeTempDir('rhm-proj-cache-');
    await populateDiscountAndSciFiWorkspace(root);

    const manager = new ProjectManager({ cacheDir });
    const state = await manager.loadWorkspace({
      root,
      isTrusted: false,
      enabled: true,
    });

    expect(state.status).toBe('blocked-untrusted');
    expect(state.active).toBeUndefined();
    expect(manager.getProjectHost(root)).toBeUndefined();
    expect(manager.getCompileOptions(root)).toBeUndefined();
    await manager.dispose();
  });

  it('discovers plugins + themes, exports offline interactive HTML, isolates roots, retains good build on conflict, and disables cleanly', async () => {
    const rootA = await makeTempDir('rhm-proj-a-');
    const rootB = await makeTempDir('rhm-proj-b-');
    const cacheDir = await makeTempDir('rhm-proj-cache-');
    const exportDir = await makeTempDir('rhm-proj-export-');
    linkProjectPackages(rootA);
    linkProjectPackages(rootB);
    await populateDiscountAndSciFiWorkspace(rootA);

    const manager = new ProjectManager({ cacheDir });
    const events: string[] = [];
    const unsubscribe = manager.onDidChange((st) => events.push(`${st.normalizedRoot}:${st.status}:${st.stalePreviousVersion}`));

    try {
      // 2. Directory discovery on Root A.
      const stateA = await manager.loadWorkspace({
        root: rootA,
        isTrusted: true,
        enabled: true,
        pluginDir: 'plugin',
        themeDir: 'theme',
        defaultPreset: 'default',
      });

      expect(stateA.status).toBe('active');
      expect(stateA.hasError).toBe(false);
      expect(stateA.stalePreviousVersion).toBe(false);
      expect(stateA.active).toBeDefined();

      const activeA = stateA.active!;
      expect(activeA.mode).toBe('directories');
      expect(activeA.webviewScriptPath).toBeTruthy();
      expect(fs.existsSync(activeA.webviewScriptPath!)).toBe(true);
      expect(activeA.standaloneBundle).toBeDefined();
      expect(activeA.capabilities.standaloneAvailable).toBe(true);

      // Verify projectRoot was NOT polluted with cache files.
      const rootAEntries = await readdir(rootA);
      expect(rootAEntries.some((name) => name.includes('rhm-project-host') || name.includes('project-host-'))).toBe(false);

      // Verify capability summary reports discount-selector and sci-fi.
      const discountCap = activeA.capabilities.components.find((c) => c.name === 'discount-selector');
      expect(discountCap).toBeDefined();
      expect(discountCap!.capabilities).toEqual({
        interactive: true,
        static: true,
        ssr: true,
        offline: true,
      });
      expect(activeA.capabilities.themes.some((t) => t.name === 'sci-fi')).toBe(true);

      // Compile & export offline interactive HTML containing <discount-selector> + sci-fi.
      const projectHost = manager.getProjectHost(rootA);
      expect(projectHost).toBeDefined();
      const exportPath = path.join(exportDir, 'discount-scifi.html');
      const exported = await exportDocumentToHtml({
        source: DISCOUNT_DOC,
        mode: 'interactive',
        title: 'VIP Quote',
        projectHost,
        outputPath: exportPath,
      });
      expect(exported.html).toContain('VIP Discount');
      expect(exported.html).toContain('Selected rate: ');
      expect(exported.html).toContain('<span class="local-interpolation">15</span>');
      expect(exported.html).toContain('data-discount-static');
      expect(exported.html).toContain('data-rhm-theme="sci-fi"');
      expect(exported.html).toContain('sci-fi');
      expect(exported.state.parameters.rate).toBe(15);

      // 4. Multi-root isolation: Root B has no extensions.
      const stateB = await manager.loadWorkspace({
        root: rootB,
        isTrusted: true,
        enabled: true,
      });
      expect(stateB.status).toBe('active');
      expect(stateB.active!.capabilities.components.some((c) => c.name === 'discount-selector')).toBe(false);
      expect(stateB.active!.capabilities.themes.some((t) => t.name === 'sci-fi')).toBe(false);
      const compileB = compileLocal(DISCOUNT_DOC, {
        ...manager.getCompileOptions(rootB),
        strict: true,
        sourcePhase: 'final',
      });
      expect(compileB.diagnostics.some((d) => d.code === 'local.component.unknown')).toBe(true);

      // 5. Conflict rebuild retains last-known-good build with stalePreviousVersion: true.
      const dupDir = path.join(rootA, 'plugin', 'discount-dup');
      await mkdir(dupDir, { recursive: true });
      await cp(path.join(DISCOUNT_FIXTURE_DIR, 'src'), path.join(dupDir, 'src'), { recursive: true });
      await writeFile(
        path.join(dupDir, 'index.tsx'),
        `export { reactPreset as default, reactPreset } from './src/react.js';\n`,
        'utf8',
      );

      const conflictState = await manager.loadWorkspace({
        root: rootA,
        isTrusted: true,
        enabled: true,
        pluginDir: 'plugin',
        themeDir: 'theme',
        defaultPreset: 'default',
      });
      expect(conflictState.hasError).toBe(true);
      expect(conflictState.stalePreviousVersion).toBe(true);
      expect(conflictState.active).toBe(activeA);
      expect(conflictState.conflicts.length).toBeGreaterThan(0);
      expect(conflictState.lastError).toBeTruthy();

      // 6. Disabling clears state and cached script; <discount-selector> reports missing component.
      const cachedScriptBeforeDisable = activeA.webviewScriptPath!;
      const disabled = await manager.disable(rootA);
      expect(disabled.status).toBe('disabled');
      expect(disabled.active).toBeUndefined();
      expect(fs.existsSync(cachedScriptBeforeDisable)).toBe(false);

      const afterDisableCompile = compileLocal(DISCOUNT_DOC, {
        strict: true,
        sourcePhase: 'final',
      });
      expect(afterDisableCompile.diagnostics.some((d) => d.code === 'local.component.unknown')).toBe(true);
      expect(events.length).toBeGreaterThanOrEqual(4);
    } finally {
      unsubscribe();
      await manager.dispose();
    }
  }, 120_000);

  it('supports manual registration mode (extensionsEntry)', async () => {
    const root = await makeTempDir('rhm-proj-manual-');
    const cacheDir = await makeTempDir('rhm-proj-manual-cache-');
    linkProjectPackages(root);
    await cp(path.join(DISCOUNT_FIXTURE_DIR, 'src'), path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'extensions.ts'),
      [
        `import { createReactHost } from '@rhemlet/engine/react';`,
        `import { reactPreset } from './src/react.js';`,
        `export const host = createReactHost({ presets: ['default', reactPreset] });`,
        '',
      ].join('\n'),
      'utf8',
    );

    const manager = new ProjectManager({ cacheDir });
    try {
      const state = await manager.loadWorkspace({
        root,
        isTrusted: true,
        enabled: true,
        extensionsEntry: 'extensions.ts',
      });

      expect(state.status).toBe('active');
      expect(state.hasError).toBe(false);
      expect(state.active?.mode).toBe('manual');
      expect(state.active?.webviewScriptPath).toBeTruthy();
      expect(fs.existsSync(state.active!.webviewScriptPath!)).toBe(true);
      expect(state.active?.standaloneBundle).toBeDefined();
      expect(
        state.active?.capabilities.components.some((c) => c.name === 'discount-selector'),
      ).toBe(true);
    } finally {
      await manager.dispose();
    }
  }, 120_000);

  it('serializes cache cleanup with a new publication and keeps the new script', async () => {
    const root = await makeTempDir('rhm-proj-reenable-');
    const cacheDir = await makeTempDir('rhm-proj-cache-');
    linkProjectPackages(root);
    const manager = new ProjectManager({ cacheDir });
    const config = { root, isTrusted: true, enabled: true };
    try {
      let disabling: ReturnType<ProjectManager['disable']> | undefined;
      const unsubscribe = manager.onDidChange((state) => {
        if (state.status === 'active') {
          unsubscribe();
          disabling = manager.disable(root);
        }
      });
      const interrupted = await manager.loadWorkspace(config);
      expect(interrupted.status).toBe('disabled');
      expect(disabling).toBeDefined();
      const [, restored] = await Promise.all([disabling, manager.loadWorkspace(config)]);
      expect(restored.status).toBe('active');
      expect(fs.existsSync(restored.active!.webviewScriptPath!)).toBe(true);
    } finally {
      await manager.dispose();
    }
  }, 120_000);

  it('discards stale overlapping builds and prevents disabled workspaces from resurrecting (P2-7)', async () => {
    const root = await makeTempDir('rhm-proj-race-');
    const cacheDir = await makeTempDir('rhm-proj-race-cache-');
    linkProjectPackages(root);
    await cp(path.join(DISCOUNT_FIXTURE_DIR, 'src'), path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'entry-a.ts'),
      [
        `import { createReactHost } from '@rhemlet/engine/react';`,
        `import { reactPreset } from './src/react.js';`,
        `export const host = createReactHost({ presets: ['default', reactPreset] });`,
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(root, 'entry-b.ts'),
      [
        `import { createReactHost } from '@rhemlet/engine/react';`,
        `export const host = createReactHost({ presets: ['default'] });`,
        '',
      ].join('\n'),
      'utf8',
    );

    const createGate = () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    };

    const createGatedVite = (gate: Promise<void>, onEnter?: () => void): LocalViteApi => ({
      build: async (config) => {
        onEnter?.();
        await gate;
        return viteBuild(config as Parameters<typeof viteBuild>[0]);
      },
    });

    const manager = new ProjectManager({ cacheDir });
    try {
      // Scenario 1: Slow Build A starts -> Fast Build B completes -> Slow Build A finishes later.
      const gateA = createGate();
      let enteredA!: () => void;
      const aEntered = new Promise<void>((resolve) => {
        enteredA = resolve;
      });

      const promiseA = manager.loadWorkspace({
        root,
        isTrusted: true,
        enabled: true,
        extensionsEntry: 'entry-a.ts',
        vite: createGatedVite(gateA.promise, enteredA),
      });
      await aEntered;

      const stateB = await manager.loadWorkspace({
        root,
        isTrusted: true,
        enabled: true,
        extensionsEntry: 'entry-b.ts',
        vite: { build: (config) => viteBuild(config as Parameters<typeof viteBuild>[0]) },
      });
      expect(stateB.status).toBe('active');
      expect(stateB.active?.capabilities.components.some((c) => c.name === 'discount-selector')).toBe(false);
      const configKeyB = stateB.active!.configKey;

      gateA.release();
      const resultA = await promiseA;

      const afterRace = manager.getState(root);
      expect(afterRace?.status).toBe('active');
      expect(afterRace?.active?.configKey).toBe(configKeyB);
      expect(afterRace?.active?.capabilities.components.some((c) => c.name === 'discount-selector')).toBe(false);
      expect(resultA.active?.configKey).toBe(configKeyB);
      expect(fs.existsSync(stateB.active!.webviewScriptPath!)).toBe(true);

      // Scenario 2: Slow Build C starts -> disable(root) completes -> Slow Build C finishes later.
      const gateC = createGate();
      let enteredC!: () => void;
      const cEntered = new Promise<void>((resolve) => {
        enteredC = resolve;
      });

      const promiseC = manager.loadWorkspace({
        root,
        isTrusted: true,
        enabled: true,
        extensionsEntry: 'entry-a.ts',
        vite: createGatedVite(gateC.promise, enteredC),
      });
      await cEntered;

      const disabled = await manager.disable(root);
      expect(disabled.status).toBe('disabled');
      expect(disabled.active).toBeUndefined();

      gateC.release();
      const resultC = await promiseC;

      const finalState = manager.getState(root);
      expect(finalState?.status).toBe('disabled');
      expect(finalState?.active).toBeUndefined();
      expect(resultC.status).toBe('disabled');
      expect(resultC.active).toBeUndefined();
    } finally {
      await manager.dispose();
    }
  }, 120_000);
});
