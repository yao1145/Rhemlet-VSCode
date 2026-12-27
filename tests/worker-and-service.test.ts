import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { createLocalRuntime } from '@rhemlet/engine';
import { localCompileOptionsKey } from '@rhemlet/engine/compiler/session';
import { minimalPreset } from '@rhemlet/engine/presets/minimal';
import { createReactHost } from '@rhemlet/engine/react';
import {
  createLocalConfig,
  LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2,
  LOCAL_SDK_VERSION,
  negotiateLocalDocumentExpressions,
} from '@rhemlet/engine/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DocumentIdentity, WorkerResponse } from '../src/core/protocol';
import {
  DEFAULT_HOST_CONFIG_KEY,
  RhemletLanguageService,
} from '../src/service/language-service';
import {
  createInProcessTransport,
  WorkerClient,
  type AnalysisTransport,
  type AnalyzeRequestParams,
} from '../src/service/worker-client';
import {
  createWorkerMessageHandler,
  type WorkerAnalyzePayload,
} from '../src/worker/analysis-worker';

import { resolveEngineExamplePath } from './project-fixture';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..');
const structuredSamplesPath = resolveEngineExamplePath('local', 'structured-samples.rmd');
const structuredSamplesSource = readFileSync(structuredSamplesPath, 'utf8');

const require = createRequire(import.meta.url);

function resolveV3Wasm(): string {
  try {
    return require.resolve('@rhemlet/engine/compiler/v3.wasm', { paths: [repoRoot] });
  } catch {
    const pkgPath = require.resolve('@rhemlet/engine/package.json', { paths: [repoRoot] });
    return path.resolve(path.dirname(pkgPath), 'dist-library', 'rhemlet-compiler-v3.wasm');
  }
}

function makeDoc(
  uri: string,
  revision: number,
  openInstanceId = 'open-1',
  configKey = '100::-:strict=1',
): DocumentIdentity {
  return { uri, openInstanceId, revision, configKey };
}

function createDocExprV2Options() {
  const contract = negotiateLocalDocumentExpressions({
    target: 'document',
    protocols: [LOCAL_DOCUMENT_EXPRESSIONS_PROTOCOL_V2],
    sdkRange: `>=${LOCAL_SDK_VERSION}`,
    functions: [
      {
        name: 'scaleScore',
        version: '1.0.0',
        parameters: [
          { name: 'value', kind: 'number' },
          { name: 'factor', kind: 'number' },
        ],
        dependencies: [],
        result: 'number',
        body: 'value * factor',
      },
    ],
  });
  return { documentExpressionsV2: contract };
}

import type { LocalTable } from '@rhemlet/engine/authoring';

function evalDatasetSnapshot(document: NonNullable<WorkerAnalyzePayload['document']>) {
  const runtime = createLocalRuntime(document);
  try {
    const samples = runtime.evaluate('samples') as LocalTable;
    const kept = runtime.evaluate('kept') as LocalTable;
    const values = runtime.evaluate('values') as readonly number[];
    const sampleIdIdx = samples.fields.findIndex((f) => f.name === 'id');
    const sampleValIdx = samples.fields.findIndex((f) => f.name === '数值');
    const keptIdIdx = kept.fields.findIndex((f) => f.name === 'id');
    const keptValIdx = kept.fields.findIndex((f) => f.name === '数值');
    const mean =
      values.length > 0 ? values.reduce((acc, n) => acc + n, 0) / values.length : Number.NaN;
    return {
      sampleFields: samples.fields.map((f) => f.name),
      sampleIds: samples.rows.map((row) => row[sampleIdIdx]),
      sampleValues: samples.rows.map((row) => row[sampleValIdx]),
      keptIds: kept.rows.map((row) => row[keptIdIdx]),
      keptValues: kept.rows.map((row) => row[keptValIdx]),
      mean,
    };
  } finally {
    runtime.dispose();
  }
}

describe('analysis-worker, WorkerClient, and RhemletLanguageService', () => {
  let tmpDir = '';
  let workerBundlePath = '';

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'rhm-vscode-worker-test-'));
    workerBundlePath = path.join(tmpDir, 'analysis-worker.mjs');
    await esbuild.build({
      entryPoints: [path.join(repoRoot, 'src', 'worker', 'analysis-worker.ts')],
      outfile: workerBundlePath,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      banner: {
        js: 'import { createRequire as __rhmCreateRequire } from "node:module"; const require = __rhmCreateRequire(import.meta.url);',
      },
      external: ['playwright', 'playwright-core', 'vite', 'esbuild', 'fsevents'],
      logLevel: 'silent',
    });
    cpSync(resolveV3Wasm(), path.join(tmpDir, 'rhemlet-compiler-v3.wasm'));
  }, 30_000);

  afterAll(() => {
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('real worker_threads backend parity & structuredClone', () => {
    it('matches diagnostics, Chinese fields, row order, and mean across Wasm V3 and simulated JS fallback', async () => {
      const client = new WorkerClient({ workerScript: workerBundlePath });
      try {
        const uri = 'file:///workspace/structured-samples.rmd';

        const wasmRes = await client.analyze({
          doc: makeDoc(uri, 1, 'open-wasm'),
          source: structuredSamplesSource,
          options: { backend: 'auto' },
          strict: true,
        });
        expect(wasmRes.ok).toBe(true);
        if (!wasmRes.ok) return;

        const jsRes = await client.analyze({
          doc: makeDoc(uri, 1, 'open-js'),
          source: structuredSamplesSource,
          options: { backend: 'auto', simulateWasmUnavailable: true },
          strict: true,
        });
        expect(jsRes.ok).toBe(true);
        if (!jsRes.ok) return;

        expect(wasmRes.payload.stats.backend).toBe('wasm');
        expect(wasmRes.payload.stats.route).toBeDefined();
        expect(jsRes.payload.stats.backend).toBe('js');
        expect(jsRes.payload.stats.route).toBe('js');
        expect(jsRes.payload.stats.fallbackReason).toBeTruthy();

        expect(wasmRes.payload.diagnostics).toEqual(jsRes.payload.diagnostics);
        expect(wasmRes.payload.diagnostics).toHaveLength(0);

        expect(wasmRes.payload.document).toBeDefined();
        expect(jsRes.payload.document).toBeDefined();

        const wasmEval = evalDatasetSnapshot(wasmRes.payload.document!);
        const jsEval = evalDatasetSnapshot(jsRes.payload.document!);

        expect(wasmEval.sampleFields).toEqual(['id', '数值']);
        expect(wasmEval.sampleIds).toEqual(['A', 'B', 'C']);
        expect(wasmEval.sampleValues).toEqual([10, 20, 30]);
        expect(wasmEval.keptIds).toEqual(['B', 'C']);
        expect(wasmEval.keptValues).toEqual([20, 30]);
        expect(wasmEval.mean).toBe(25);
        expect(jsEval).toEqual(wasmEval);

        // Disposing both sessions brings activeSessions back to 0.
        const d1 = await client.disposeDocument(uri, 'open-wasm');
        expect(d1.ok).toBe(true);
        if (d1.ok) expect(d1.payload.activeSessions).toBe(1);

        const d2 = await client.disposeDocument(uri, 'open-js');
        expect(d2.ok).toBe(true);
        if (d2.ok) expect(d2.payload.activeSessions).toBe(0);

        const finalStats = await client.getStats();
        expect(finalStats.ok).toBe(true);
        if (finalStats.ok) expect(finalStats.payload.activeSessions).toBe(0);
      } finally {
        await client.terminate();
      }
    });

    it('coalesces rapid analyze bursts per document and keeps only the latest pending revision', async () => {
      const client = new WorkerClient({ workerScript: workerBundlePath });
      try {
        const uri = 'file:///workspace/burst.rmd';
        const docBase = 'open-burst';

        const promises = Array.from({ length: 12 }, (_, idx) => {
          const rev = idx + 1;
          return client.analyze({
            doc: makeDoc(uri, rev, docBase),
            source: `# Burst ${rev}\n\n<number bind="n" label="N" initial="${rev}">`,
            options: { backend: 'auto' },
          });
        });

        // While rev 1 is in-flight, queued slot must hold at most 1 entry.
        expect(client.getQueuedAnalyzeCount()).toBeLessThanOrEqual(1);

        const results = await Promise.all(promises);
        const last = results[results.length - 1];
        expect(last.ok).toBe(true);
        if (last.ok) {
          expect(last.doc?.revision).toBe(12);
          expect(last.payload.document?.initialState.n).toBe(12);
        }

        const cancelledCount = results.filter((r) => !r.ok && r.cancelled === true).length;
        expect(cancelledCount).toBeGreaterThanOrEqual(1);

        await client.disposeDocument(uri, docBase);
      } finally {
        await client.terminate();
      }
    });

    it('recovers automatically after a worker crash and replays stored configs', async () => {
      const crashWorkerPath = path.join(tmpDir, 'crash-once-worker.mjs');
      const markerPath = path.join(tmpDir, 'crashed.flag');
      const libWorkerPath = path.join(tmpDir, 'analysis-worker-lib.mjs');
      await esbuild.build({
        entryPoints: [path.join(repoRoot, 'src', 'worker', 'analysis-worker.ts')],
        outfile: libWorkerPath,
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'node22',
        banner: {
          js: 'import { createRequire as __rhmCreateRequire } from "node:module"; const require = __rhmCreateRequire(import.meta.url);',
        },
        external: ['playwright', 'playwright-core', 'vite', 'esbuild', 'fsevents'],
        logLevel: 'silent',
      });
      writeFileSync(
        crashWorkerPath,
        `
import { existsSync, writeFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';

const marker = ${JSON.stringify(markerPath)};
if (parentPort) {
  const origOn = parentPort.on.bind(parentPort);
  parentPort.on = (event, listener) => {
    if (event === 'message') {
      return origOn(event, (msg) => {
        if (msg && msg.kind === 'analyze' && !existsSync(marker)) {
          writeFileSync(marker, '1');
          process.exit(1);
        }
        listener(msg);
      });
    }
    return origOn(event, listener);
  };
  await import('./analysis-worker-lib.mjs');
}
`,
        'utf8',
      );

      const client = new WorkerClient({ workerScript: crashWorkerPath, maxRestarts: 2 });
      try {
        const exprOpts = createDocExprV2Options();
        await client.setConfig('custom-key', undefined, exprOpts);

        const doc = makeDoc('file:///workspace/recover.rmd', 1, 'open-r', 'custom-key');
        const first = await client.analyze({
          doc,
          source: '<number bind="n" label="N" initial="2">\n\n{{ scaleScore(n, 5) }}',
        });
        expect(first.ok).toBe(false);
        if (!first.ok) {
          expect(first.cancelled).not.toBe(true);
          if (!first.cancelled) expect(first.error.code).toBe('worker-crashed');
        }
        expect(client.getRestartCount()).toBe(1);

        // Second request spawns a fresh worker and replays stored config automatically.
        const second = await client.analyze({
          doc: { ...doc, revision: 2 },
          source: '<number bind="n" label="N" initial="2">\n\n{{ scaleScore(n, 5) }}',
        });
        expect(second.ok).toBe(true);
        if (second.ok) {
          expect(second.payload.diagnostics).toHaveLength(0);
          expect(second.payload.analysis.functions?.[0]?.name).toBe('scaleScore');
        }
      } finally {
        await client.terminate();
      }
    });
  });

  describe('document lifecycle, stale rejection, and multi-root isolation', () => {
    it('rejects stale revisions and cross-open-instance responses', async () => {
      const handler = createWorkerMessageHandler();
      const baseTransport = createInProcessTransport(handler);
      const deferred = new Map<
        string,
        { resolve: (res: WorkerResponse<WorkerAnalyzePayload>) => void; params: AnalyzeRequestParams }
      >();

      const gatedTransport: AnalysisTransport = {
        ...baseTransport,
        analyze(params) {
          return new Promise((resolve) => {
            deferred.set(`${params.doc.openInstanceId}:${params.doc.revision}`, { resolve, params });
          });
        },
      };

      const service = new RhemletLanguageService({ transport: gatedTransport });
      const uri = 'file:///workspace/stale.rmd';

      const openP = service.openDocument(uri, '<number bind="a" label="A" initial="1">', 1);
      const firstOpenId = service.getDocument(uri)!.doc.openInstanceId;

      const updateP = service.updateDocument(uri, '<number bind="a" label="A" initial="2">', 2);

      // Resolve rev 2 first, then stale rev 1 out of order.
      const d2 = deferred.get(`${firstOpenId}:2`)!;
      d2.resolve(await baseTransport.analyze(d2.params));
      const outcome2 = await updateP;
      expect(outcome2.accepted).toBe(true);
      expect(outcome2.document?.initialState.a).toBe(2);

      const d1 = deferred.get(`${firstOpenId}:1`)!;
      d1.resolve(await baseTransport.analyze(d1.params));
      const outcome1 = await openP;
      expect(outcome1.accepted).toBe(false);
      expect(outcome1.stale).toBe(true);
      expect(service.getDocument(uri)?.document?.initialState.a).toBe(2);

      // Close and reopen same URI -> fresh openInstanceId, no cross-contamination.
      await service.closeDocument(uri);
      const reopenP = service.openDocument(uri, '<number bind="b" label="B" initial="9">', 1);
      const secondOpenId = service.getDocument(uri)!.doc.openInstanceId;
      expect(secondOpenId).not.toBe(firstOpenId);

      const dr = deferred.get(`${secondOpenId}:1`)!;
      dr.resolve(await baseTransport.analyze(dr.params));
      const reopenOutcome = await reopenP;
      expect(reopenOutcome.accepted).toBe(true);
      expect(reopenOutcome.document?.initialState.b).toBe(9);
      expect(reopenOutcome.document?.initialState.a).toBeUndefined();

      await service.dispose();
    });

    it('handles undo clearing diagnostics and multi-root workspace config isolation', async () => {
      const handler = createWorkerMessageHandler();
      const service = new RhemletLanguageService({
        transport: createInProcessTransport(handler),
      });

      const rootA = 'file:///workspace/root-a';
      const rootB = 'file:///workspace/root-b';
      const docA = `${rootA}/report.rmd`;
      const docB = `${rootB}/report.rmd`;

      await service.setWorkspaceConfig(rootA, undefined, createDocExprV2Options());

      const validSrc = '<number bind="n" label="N" initial="3">\n\n{{ scaleScore(n, 4) }}';
      const brokenSrc = '<number bind="n" label="N" initial="3">\n\n<data-table label="T">';

      const resA = await service.openDocument(docA, validSrc, 1, rootA);
      const resB = await service.openDocument(docB, validSrc, 1, rootB);

      expect(resA.accepted).toBe(true);
      expect(resA.diagnostics).toHaveLength(0);
      expect(resA.analysis?.functions?.[0]?.name).toBe('scaleScore');

      // root-b has no documentExpressionsV2 config, so scaleScore is unknown there.
      expect(resB.accepted).toBe(true);
      expect(resB.diagnostics.length).toBeGreaterThan(0);

      // Edit introduces error, undo (higher revision with original valid source) clears it.
      const broken = await service.updateDocument(docA, brokenSrc, 2, rootA);
      expect(broken.diagnostics.length).toBeGreaterThan(0);

      const undone = await service.updateDocument(docA, validSrc, 3, rootA);
      expect(undone.diagnostics).toHaveLength(0);

      // Closing both documents disposes all worker sessions.
      await service.closeDocument(docA);
      await service.closeDocument(docB);
      const stats = await service.getStats();
      expect(stats.activeSessions).toBe(0);

      await service.dispose();
    });

    it.each(['js', 'wasm'] as const)('preserves prose lines and paragraph boundaries during %s edits', async (backend) => {
      const service = new RhemletLanguageService({
        transport: createInProcessTransport(createWorkerMessageHandler()),
        defaultRuntimeOptions: { backend },
      });
      try {
        const uri = 'file:///workspace/novel.md';
        const line = '风吹过山脊。'.repeat(100);
        const source = `# 第一章\r\n${line}\r\n风停了。\r\n\r\n天亮了。`;
        const opened = await service.openDocument(uri, source, 1);
        const offset = source.indexOf('\r\n风停');
        expect(opened.document?.nodes.map(node => node.type)).toEqual(['heading', 'paragraph', 'paragraph']);
        expect(opened.document?.nodes[1].children).toMatchObject([
          { type: 'text', value: line },
          { type: 'break', range: { start: offset, end: offset + 2 } },
          { type: 'text', value: '风停了。' },
        ]);
        const edited = await service.updateDocument(uri, source + '\n下起雨来。', 2);
        expect(edited.document?.nodes[2].children?.map(node => node.type)).toEqual(['text', 'break', 'text']);
      } finally {
        await service.dispose();
      }
    });

    it('separates doc.configKey and doc.hostConfigKey matching createReactHost().config.key and custom project config', async () => {
      const defaultHostKey = createReactHost().config.key;
      expect(DEFAULT_HOST_CONFIG_KEY).toBe(defaultHostKey);

      const handler = createWorkerMessageHandler();
      const service = new RhemletLanguageService({
        transport: createInProcessTransport(handler),
      });
      try {
        const defaultUri = 'file:///workspace/default-host/doc.rmd';
        const defaultRes = await service.openDocument(
          defaultUri,
          '<number bind="n" label="N" initial="1">',
          1,
        );
        expect(defaultRes.accepted).toBe(true);
        expect(defaultRes.doc.configKey).toBe(localCompileOptionsKey({ markdownBreaks: true }));
        expect(defaultRes.doc.hostConfigKey).toBe(defaultHostKey);

        const customRoot = 'file:///workspace/custom-host';
        const customUri = `${customRoot}/doc.rmd`;
        const customConfig = createLocalConfig({ presets: [minimalPreset] });
        expect(customConfig.key).not.toBe(defaultHostKey);

        await service.setWorkspaceConfig(customRoot, customConfig);
        const customRes = await service.openDocument(
          customUri,
          '# Custom host doc',
          1,
          customRoot,
        );
        expect(customRes.accepted).toBe(true);
        expect(customRes.doc.configKey).toBe(
          localCompileOptionsKey({ markdownBreaks: true, config: customConfig, hostComponents: undefined }),
        );
        expect(customRes.doc.hostConfigKey).toBe(customConfig.key);
        expect(service.getDocument(customUri)?.doc.hostConfigKey).toBe(customConfig.key);
      } finally {
        await service.dispose();
      }
    });
  });

  describe('diagnostics: CJK, emoji, CRLF, unclosed tag, and nested macro call chain', () => {
    it('reports accurate UTF-16 ranges and macro relatedInformation and clears when fixed', async () => {
      const handler = createWorkerMessageHandler();
      const service = new RhemletLanguageService({
        transport: createInProcessTransport(handler),
      });
      const uri = 'file:///workspace/diags.rmd';

      const crlfUnclosed = '# 标题 🚀\r\n\r\n中文内容 😀\r\n\r\n<data-table label="表">\r\n';
      const unclosedRes = await service.openDocument(uri, crlfUnclosed, 1);
      expect(unclosedRes.diagnostics.length).toBeGreaterThan(0);
      for (const diag of unclosedRes.diagnostics) {
        expect(diag.range.start).toBeGreaterThanOrEqual(0);
        expect(diag.range.end).toBeGreaterThanOrEqual(diag.range.start);
        expect(diag.range.end).toBeLessThanOrEqual(crlfUnclosed.length);
      }

      const fixed = '# 标题 🚀\r\n\r\n中文内容 😀\r\n\r\n<number bind="val" label="数值" initial="1">\r\n';
      const fixedRes = await service.updateDocument(uri, fixed, 2);
      expect(fixedRes.diagnostics).toHaveLength(0);

      // Nested macro call chain produces relatedInformation pointing at macro defs & calls.
      const macroErr = [
        '<macro name="outer" params="val">',
        '<use macro="inner" val="{{ val }}">',
        '</macro>',
        '<macro name="inner" params="val">',
        '{{ unknown_var + val }}',
        '</macro>',
        '<use macro="outer" val="1">',
      ].join('\n');

      const macroRes = await service.updateDocument(uri, macroErr, 3);
      const scopeDiag = macroRes.diagnostics.find((d) => d.code === 'local.macro.scope');
      expect(scopeDiag).toBeDefined();
      expect(scopeDiag!.relatedInformation.length).toBeGreaterThanOrEqual(2);
      expect(scopeDiag!.relatedInformation.some((r) => r.role === 'definition')).toBe(true);
      expect(scopeDiag!.relatedInformation.some((r) => r.role === 'use')).toBe(true);

      await service.dispose();
    });
  });

  describe('completions, hover, navigation, quick-fixes, formatting, symbols', () => {
    it('completes tags, attributes, Chinese dataset fields, host functions with cursorOffset, and suppresses inside fenced code', async () => {
      const handler = createWorkerMessageHandler();
      const service = new RhemletLanguageService({
        transport: createInProcessTransport(handler),
      });
      const root = 'file:///workspace/author';
      const uri = `${root}/author.rmd`;

      await service.setWorkspaceConfig(root, undefined, createDocExprV2Options());

      // Tag completion
      const tagSrc = '<sli';
      const tagItems = await service.getCompletions(uri, tagSrc, 1, tagSrc.length, root);
      expect(tagItems.some((item) => item.kind === 'tag' && item.label === 'slider')).toBe(true);

      // Attribute completion
      const attrSrc = '<slider ';
      const attrItems = await service.getCompletions(uri, attrSrc, 2, attrSrc.length, root);
      expect(attrItems.some((item) => item.kind === 'attribute' && item.label === 'bind')).toBe(true);
      expect(attrItems.some((item) => item.kind === 'attribute' && item.label === 'initial')).toBe(true);

      // Chinese dataset field completion
      const fieldOffset = structuredSamplesSource.indexOf("item['数值']") + "item['".length;
      const fieldItems = await service.getCompletions(
        uri,
        structuredSamplesSource,
        3,
        fieldOffset,
        root,
      );
      expect(fieldItems.some((item) => item.label === '数值')).toBe(true);
      expect(fieldItems.some((item) => item.label === 'id')).toBe(true);

      // Host function completion with includeFunctions: true and cursorOffset
      const fnSrc = '<number bind="n" label="N" initial="2">\n\n{{ sc }}';
      const fnOffset = fnSrc.indexOf('sc') + 2;
      const fnItems = await service.getCompletions(uri, fnSrc, 4, fnOffset, root);
      const scaleItem = fnItems.find((item) => item.kind === 'function' && item.label === 'scaleScore');
      expect(scaleItem).toBeDefined();
      expect(scaleItem!.cursorOffset).toBeTypeOf('number');

      // NO false completions inside fenced code blocks
      const codeSrc = '```md\n<sli\n```';
      const codeItems = await service.getCompletions(
        uri,
        codeSrc,
        5,
        codeSrc.indexOf('<sli') + 4,
        root,
      );
      expect(codeItems).toHaveLength(0);

      await service.dispose();
    });

    it('provides hover, signature help, definition, references, rename, quick-fix, formatting, and document symbols', async () => {
      const handler = createWorkerMessageHandler();
      const service = new RhemletLanguageService({
        transport: createInProcessTransport(handler),
      });
      const root = 'file:///workspace/nav';
      const uri = `${root}/nav.rmd`;

      await service.setWorkspaceConfig(root, undefined, createDocExprV2Options());

      const source = [
        '# Report',
        '',
        '<slider   bind = "rate"   label="Rate"  initial="5"  min="0"  max="10" >',
        '',
        'Scaled: {{ scaleScore(rate, 2) }}',
        '',
        '<macro name="badge" params="text">',
        '**{{ text }}**',
        '</macro>',
        '<use macro="badge" text="OK">',
      ].join('\n');

      const opened = await service.openDocument(uri, source, 1, root);
      expect(opened.accepted).toBe(true);

      // Hover on tag, attribute, binding, macro, and host function
      const tagHover = service.getHover(uri, source.indexOf('slider') + 1);
      expect(tagHover?.kind).toBe('tag');
      expect(tagHover?.name).toBe('slider');

      const attrHover = service.getHover(uri, source.indexOf('min=') + 1);
      expect(attrHover?.kind).toBe('attribute');
      expect(attrHover?.name).toBe('min');

      const rateRefOffset = source.indexOf('rate, 2') + 1;
      const bindingHover = service.getHover(uri, rateRefOffset);
      expect(bindingHover?.kind).toBe('binding');
      expect(bindingHover?.name).toBe('rate');

      const macroHover = service.getHover(uri, source.indexOf('badge') + 1);
      expect(macroHover?.kind).toBe('macro');
      expect(macroHover?.name).toBe('badge');

      const fnHover = service.getHover(uri, source.indexOf('scaleScore') + 2);
      expect(fnHover?.kind).toBe('function');
      expect(fnHover?.name).toBe('scaleScore');

      // Signature help
      const sig = service.getSignatureHelp(uri, source.indexOf('2)') );
      expect(sig?.declaration.name).toBe('scaleScore');
      expect(sig?.activeParameter).toBe(1);

      // Definition & References
      const def = service.getDefinition(uri, rateRefOffset);
      expect(def?.kind).toBe('binding');
      expect(def?.name).toBe('rate');
      expect(source.slice(def!.range.start, def!.range.end)).toBe('rate');

      const refsWithDecl = service.getReferences(uri, rateRefOffset, true);
      expect(refsWithDecl.length).toBe(2);
      const refsWithoutDecl = service.getReferences(uri, rateRefOffset, false);
      expect(refsWithoutDecl.length).toBe(1);

      // Prepare rename & rename
      const prepared = service.prepareRename(uri, rateRefOffset);
      expect(prepared?.name).toBe('rate');

      const renamed = await service.rename(uri, source, 1, rateRefOffset, 'speed', root);
      expect(renamed.ok).toBe(true);
      if (renamed.ok) {
        expect(renamed.payload.oldName).toBe('rate');
        expect(renamed.payload.edits.length).toBe(2);
        expect(renamed.payload.source).toContain('bind = "speed"');
        expect(renamed.payload.source).toContain('scaleScore(speed, 2)');
      }

      // Formatting
      const formatted = await service.formatDocument(uri, source, 1, root);
      expect(formatted.ok).toBe(true);
      if (formatted.ok) {
        expect(formatted.changed).toBe(true);
        expect(formatted.formatted).toContain('<slider bind="rate" label="Rate" initial="5" min="0" max="10">');
      }

      // Document symbols
      const symbols = service.getDocumentSymbols(uri);
      expect(symbols.some((s) => s.kind === 'heading' && s.name === 'Report')).toBe(true);
      expect(symbols.some((s) => s.kind === 'binding' && s.name === 'rate')).toBe(true);
      expect(symbols.some((s) => s.kind === 'macro' && s.name === 'badge')).toBe(true);
      expect(symbols.some((s) => s.kind === 'function' && s.name === 'scaleScore')).toBe(true);

      // Quick fix on misspelled attribute
      const badAttrSrc = '<slider bnd="x" label="X" initial="5" min="0" max="10">';
      await service.updateDocument(uri, badAttrSrc, 2, root);
      const bndOffset = badAttrSrc.indexOf('bnd');
      const fixes = service.getQuickFixes(uri, bndOffset, bndOffset + 3);
      expect(fixes.some((f) => f.fix.kind === 'rename-attribute' && f.fix.text === 'bind')).toBe(true);

      await service.dispose();
    });
  });

  describe('dataset import (CSV & JSON)', () => {
    it('imports CSV and JSON datasets with inferred types, key, and strict compile pass', async () => {
      const handler = createWorkerMessageHandler();
      const service = new RhemletLanguageService({
        transport: createInProcessTransport(handler),
      });

      const csvRes = await service.importDataset(
        'id,数值,active\nA,10,true\nB,25,false',
        'csv',
        { name: 'metrics', key: 'id' },
      );
      expect(csvRes.ok).toBe(true);
      if (csvRes.ok) {
        expect(csvRes.payload.diagnostics).toHaveLength(0);
        expect(csvRes.payload.source).toContain('<dataset name="metrics" key="id" types="string,number,boolean">');
        expect(csvRes.payload.source).toContain('数值');
      }

      const jsonRes = await service.importDataset(
        JSON.stringify([
          { id: 'r1', score: 98, passed: true },
          { id: 'r2', score: 72, passed: false },
        ]),
        'json',
        { name: 'results', key: 'id', types: 'string,number,boolean' },
      );
      expect(jsonRes.ok).toBe(true);
      if (jsonRes.ok) {
        expect(jsonRes.payload.diagnostics).toHaveLength(0);
        expect(jsonRes.payload.source).toContain('<dataset name="results" key="id" types="string,number,boolean">');
      }

      // Malformed JSON returns structured recoverable error.
      const badJson = await service.importDataset('{not json', 'json');
      expect(badJson.ok).toBe(false);
      if (!badJson.ok) {
        expect(badJson.error.code).toBe('dataset-import-failed');
        expect(badJson.error.recoverable).toBe(true);
      }

      // Invalid explicit types returns validation error.
      const badTypes = await service.importDataset('id,val\nA,1', 'csv', { types: 'string,date' });
      expect(badTypes.ok).toBe(false);
      if (!badTypes.ok) {
        expect(badTypes.error.code).toBe('invalid-dataset-types');
      }

      await service.dispose();
    });
  });
});
