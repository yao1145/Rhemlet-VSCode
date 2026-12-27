#!/usr/bin/env node
/**
 * V0 Worker Thread latency benchmark + Real Chromium Webview verification +
 * Offline Interactive HTML export verification against built `dist/` artifacts.
 *
 * Usage:
 *   node scripts/verify-v0-and-browser.mjs
 *
 * Output:
 *   ../artifacts/vscode-verification-report.json
 */

import { materializeSciFiTheme } from './sci-fi-fixture.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  applyLocalState,
  compileLocal,
  createLocalRuntime,
  createLocalStateFile,
} from '@rhemlet/engine';
import { buildLocalProjectHost } from '@rhemlet/engine/build';
import {
  createLocalShareableHtml,
  defineLocalStandaloneBundle,
} from '@rhemlet/engine/export';
import { createReactHost } from '@rhemlet/engine/react';
import { renderLocalStaticDocument } from '@rhemlet/engine/react/server';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const WORKSPACE_CONTAINER = path.resolve(REPO_ROOT, '..');
const REPORT_PATH = path.join(WORKSPACE_CONTAINER, 'artifacts', 'vscode-verification-report.json');

function resolveSiblingRepo(candidates) {
  for (const name of candidates) {
    const candidate = path.join(WORKSPACE_CONTAINER, name);
    if (existsSync(candidate)) return candidate;
  }
  return path.join(WORKSPACE_CONTAINER, candidates[0]);
}

function resolveEngineExamplePath(...segments) {
  const direct = path.join(REPO_ROOT, 'node_modules', '@rhemlet', 'engine', 'examples', ...segments);
  if (existsSync(direct)) return direct;
  try {
    const req = createRequire(import.meta.url);
    const pkgDir = path.dirname(req.resolve('@rhemlet/engine/package.json', { paths: [REPO_ROOT] }));
    const installed = path.join(pkgDir, 'examples', ...segments);
    if (existsSync(installed)) return installed;
  } catch {
    // Fall back to sibling engine checkout if installed package examples are unavailable.
  }
  return path.join(resolveSiblingRepo(['Rhemlet', 'ReactiveMD']), 'examples', ...segments);
}

const ENGINE_REPO_DIR = resolveSiblingRepo(['Rhemlet', 'ReactiveMD']);

const DIST_DIR = path.join(REPO_ROOT, 'dist');
const WORKER_ENTRY = path.join(DIST_DIR, 'worker', 'analysis-worker.mjs');
const WORKER_WASM = path.join(DIST_DIR, 'worker', 'rhemlet-compiler-v3.wasm');
const WEBVIEW_JS = path.join(DIST_DIR, 'webview', 'preview.js');
const WEBVIEW_CSS = path.join(DIST_DIR, 'webview', 'preview.css');
const ASSETS_DIR = path.join(DIST_DIR, 'assets');
const STANDALONE_JS = path.join(ASSETS_DIR, 'standalone.js');
const STYLES_CSS = path.join(ASSETS_DIR, 'styles.css');
const PRINT_CSS = path.join(ASSETS_DIR, 'print.css');
const NOTICES_MD = path.join(ASSETS_DIR, 'THIRD_PARTY_NOTICES.md');

const EXAMPLES = {
  sliderFormula: path.join(REPO_ROOT, 'examples', 'slider-formula.rmd'),
  budgetMacro: path.join(REPO_ROOT, 'examples', 'budget-macro.rmd'),
  structuredSamples: path.join(REPO_ROOT, 'examples', 'structured-samples.rmd'),
  longLecture: path.join(REPO_ROOT, 'examples', 'long-lecture.rmd'),
};

const DISCOUNT_FIXTURE_DIR = resolveEngineExamplePath('p4-discount-selector');

const DISCOUNT_SCIFI_SOURCE = [
  '<theme name="sci-fi" />',
  '',
  '# Quote Builder',
  '',
  '<discount-selector bind="rate" label="VIP Discount" state-key="vip" initial="15" />',
  '',
  'Selected rate: {{ rate }}%',
  '',
].join('\n');

/* ------------------------------------------------------------------ */
/* Generic helpers                                                     */
/* ------------------------------------------------------------------ */

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

function bytesToMiB(bytes) {
  return Math.round((bytes / (1024 * 1024)) * 1000) / 1000;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const index = Math.max(0, Math.min(sorted.length - 1, rank));
  return sorted[index];
}

function summarizeLatencies(samples) {
  const mean = samples.length > 0 ? samples.reduce((a, b) => a + b, 0) / samples.length : 0;
  return {
    count: samples.length,
    minMs: roundMs(Math.min(...samples)),
    p50Ms: roundMs(percentile(samples, 50)),
    p95Ms: roundMs(percentile(samples, 95)),
    maxMs: roundMs(Math.max(...samples)),
    meanMs: roundMs(mean),
    samplesMs: samples.map(roundMs),
  };
}

function assertBuiltArtifactsExist() {
  const required = [
    WORKER_ENTRY,
    WORKER_WASM,
    WEBVIEW_JS,
    WEBVIEW_CSS,
    STANDALONE_JS,
    STYLES_CSS,
    PRINT_CSS,
  ];
  const missing = required.filter((filePath) => !existsSync(filePath));
  if (missing.length > 0) {
    throw new Error(
      `Missing built dist/ artifacts. Run "npm run build" first:\n${missing.map((m) => `  - ${m}`).join('\n')}`,
    );
  }
}

async function loadPlaywright() {
  const req = createRequire(import.meta.url);
  const moduleSpecifiers = [
    'playwright',
    path.join(ENGINE_REPO_DIR, 'node_modules', 'playwright'),
  ];

  for (const specifier of moduleSpecifiers) {
    try {
      const resolved = req.resolve(specifier);
      const mod = await import(pathToFileURL(resolved).href);
      const api = mod.chromium ? mod : mod.default;
      if (api?.chromium) {
        return { api, resolvedFrom: resolved };
      }
    } catch {
      // Try next candidate.
    }
  }

  const fileCandidates = [
    path.join(REPO_ROOT, 'node_modules', 'playwright', 'index.mjs'),
    path.join(REPO_ROOT, 'node_modules', 'playwright', 'index.js'),
    path.join(ENGINE_REPO_DIR, 'node_modules', 'playwright', 'index.mjs'),
    path.join(ENGINE_REPO_DIR, 'node_modules', 'playwright', 'index.js'),
  ];

  for (const candidate of fileCandidates) {
    if (!existsSync(candidate)) continue;
    const mod = await import(pathToFileURL(candidate).href);
    const api = mod.chromium ? mod : mod.default;
    if (api?.chromium) {
      return { api, resolvedFrom: candidate };
    }
  }

  throw new Error(
    'Unable to resolve Playwright from Rhemlet-VSCode/node_modules or ../Rhemlet/node_modules/playwright.',
  );
}

function getPlaywrightVersion(resolvedFrom) {
  let dir = path.dirname(resolvedFrom);
  for (let i = 0; i < 4; i += 1) {
    const pkgPath = path.join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
        if (pkg.name === 'playwright' && typeof pkg.version === 'string') {
          return pkg.version;
        }
      } catch {
        // Continue walking up.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'unknown';
}

/* ------------------------------------------------------------------ */
/* Worker RPC helper                                                   */
/* ------------------------------------------------------------------ */

class WorkerClient {
  constructor(workerPath) {
    this.worker = new Worker(workerPath);
    this.nextId = 1;
    this.pending = new Map();
    this.exitInfo = null;

    this.worker.on('message', (msg) => {
      if (!msg || typeof msg !== 'object' || typeof msg.requestId !== 'string') return;
      const entry = this.pending.get(msg.requestId);
      if (!entry) return;
      this.pending.delete(msg.requestId);
      const elapsedMs = performance.now() - entry.sentAt;
      entry.resolve({ response: msg, roundTripMs: elapsedMs });
    });

    this.worker.on('error', (err) => {
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
    });

    this.worker.on('exit', (code) => {
      this.exitInfo = { code };
      for (const [, entry] of this.pending) {
        entry.reject(new Error(`Worker exited unexpectedly with code ${code}`));
      }
      this.pending.clear();
    });
  }

  request(payload) {
    const requestId = `req-${this.nextId++}`;
    const message = { ...payload, requestId };
    return new Promise((resolve, reject) => {
      const sentAt = performance.now();
      this.pending.set(requestId, { resolve, reject, sentAt });
      this.worker.postMessage(message);
    });
  }

  async terminate() {
    return this.worker.terminate();
  }
}

/* ------------------------------------------------------------------ */
/* Part 1: V0 Worker Thread & Latency Benchmark                        */
/* ------------------------------------------------------------------ */

function normalizeDiagnostics(diagnostics) {
  return (diagnostics ?? []).map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.message,
    range: d.range ? { start: d.range.start, end: d.range.end } : null,
  }));
}

function evaluateStructuredSamples(compiledDoc, threshold = 20) {
  const runtime = createLocalRuntime(compiledDoc);
  try {
    const schema = runtime.evaluate('samples');
    if (threshold !== 20) {
      const diags = runtime.setParameter('threshold', threshold);
      assert.equal(diags.length, 0, `setParameter(threshold=${threshold}) produced diagnostics`);
    }
    const allIds = runtime.evaluate("map(samples, item['id'])");
    const keptIds = runtime.evaluate("map(kept, item['id'])");
    const keptValues = runtime.evaluate('values');
    const mean = keptIds.length > 0 ? runtime.evaluate('average(values)') : null;
    const fieldNameCheck = runtime.evaluate("map(samples, item['数值'])");
    return {
      schemaKind: schema && typeof schema === 'object' ? schema.kind ?? typeof schema : typeof schema,
      allIds,
      fieldValuesZh: fieldNameCheck,
      keptIds,
      keptValues,
      mean,
    };
  } finally {
    runtime.dispose();
  }
}

async function runPart1WorkerBenchmark() {
  const sources = {
    sliderFormula: readFileSync(EXAMPLES.sliderFormula, 'utf8'),
    budgetMacro: readFileSync(EXAMPLES.budgetMacro, 'utf8'),
    structuredSamples: readFileSync(EXAMPLES.structuredSamples, 'utf8'),
    longLecture: readFileSync(EXAMPLES.longLecture, 'utf8'),
  };

  let peakRssBytes = process.memoryUsage().rss;
  const trackRss = () => {
    const current = process.memoryUsage().rss;
    if (current > peakRssBytes) peakRssBytes = current;
  };

  // Cold-start spawn + first compile.
  const coldStartBegin = performance.now();
  const client = new WorkerClient(WORKER_ENTRY);
  const spawnDoneAt = performance.now();
  const workerSpawnMs = spawnDoneAt - coldStartBegin;

  const coldDocId = {
    uri: pathToFileURL(EXAMPLES.sliderFormula).href,
    openInstanceId: 'cold-1',
    revision: 1,
    configKey: 'default',
  };
  let workerExitCode = 0;
  try {
  const firstAnalyze = await client.request({
    kind: 'analyze',
    doc: coldDocId,
    source: sources.sliderFormula,
    options: { backend: 'auto' },
    strict: true,
  });
  const totalColdStartMs = performance.now() - coldStartBegin;
  trackRss();

  assert.equal(firstAnalyze.response.ok, true, 'Cold-start analyze failed');
  const coldCompileMs = firstAnalyze.response.payload.timingMs;
  const coldTransferMs = Math.max(0, firstAnalyze.roundTripMs - coldCompileMs);

  // Dispose cold doc so benchmark starts clean.
  await client.request({ kind: 'disposeDocument', uri: coldDocId.uri, openInstanceId: coldDocId.openInstanceId });

  // Measure all 4 examples.
  const compiledDocuments = {};
  const exampleMetrics = {};

  for (const [name, source] of Object.entries(sources)) {
    const filePath = EXAMPLES[name];
    const doc = {
      uri: pathToFileURL(filePath).href,
      openInstanceId: `bench-${name}`,
      revision: 1,
      configKey: 'default',
    };
    const { response, roundTripMs } = await client.request({
      kind: 'analyze',
      doc,
      source,
      options: { backend: 'auto' },
      strict: true,
    });
    trackRss();

    assert.equal(response.ok, true, `Example ${name} failed in worker`);
    const { document, diagnostics, stats, timingMs } = response.payload;
    assert.ok(document, `Example ${name} did not return a compiled document`);
    const errors = diagnostics.filter((d) => d.severity === 'error');
    assert.equal(errors.length, 0, `Example ${name} produced errors: ${JSON.stringify(errors)}`);

    compiledDocuments[name] = document;
    exampleMetrics[name] = {
      bytes: Buffer.byteLength(source, 'utf8'),
      compileMs: roundMs(timingMs),
      transferMs: roundMs(Math.max(0, roundTripMs - timingMs)),
      roundTripMs: roundMs(roundTripMs),
      backend: stats.backend,
      route: stats.route ?? null,
      fallbackReason: stats.fallbackReason ?? null,
      diagnosticCount: diagnostics.length,
      errorCount: errors.length,
      reusedBlocks: stats.reusedBlocks ?? null,
      compiledBlocks: stats.compiledBlocks ?? null,
      totalBlocks: stats.totalBlocks ?? null,
    };

    await client.request({ kind: 'disposeDocument', uri: doc.uri, openInstanceId: doc.openInstanceId });
  }

  // Broken-then-fixed source sequence.
  const brokenUri = 'file:///virtual/broken-then-fixed.rmd';
  const brokenDocBase = {
    uri: brokenUri,
    openInstanceId: 'broken-seq-1',
    configKey: 'default',
  };
  const brokenSource = [
    '# Broken Example',
    '',
    '<number bind="x" initial="10">',
    '<toggle bind="x" initial="true">',
    '',
    'Missing ref: {{ doesNotExist }}',
    '',
  ].join('\n');
  const fixedSource = [
    '# Fixed Example',
    '',
    '<number bind="count" initial="10" label="Count">',
    '<toggle bind="enabled" initial="true" label="Enabled">',
    '',
    'Value: {{ count }} / Enabled: {{ enabled }}',
    '',
  ].join('\n');

  const brokenRes = await client.request({
    kind: 'analyze',
    doc: { ...brokenDocBase, revision: 1 },
    source: brokenSource,
    options: { backend: 'auto' },
    strict: true,
  });
  assert.equal(brokenRes.response.ok, true, 'Broken analyze request should return structured diagnostics');
  const brokenErrors = brokenRes.response.payload.diagnostics.filter((d) => d.severity === 'error');
  assert.ok(brokenErrors.length > 0, 'Expected broken source to report at least one error diagnostic');

  const fixedRes = await client.request({
    kind: 'analyze',
    doc: { ...brokenDocBase, revision: 2 },
    source: fixedSource,
    options: { backend: 'auto' },
    strict: true,
  });
  assert.equal(fixedRes.response.ok, true, 'Fixed analyze request failed');
  const fixedErrors = fixedRes.response.payload.diagnostics.filter((d) => d.severity === 'error');
  assert.equal(fixedErrors.length, 0, `Fixed source still had errors: ${JSON.stringify(fixedErrors)}`);
  assert.ok(fixedRes.response.payload.document, 'Fixed source must return a valid compiled document');

  const brokenThenFixed = {
    brokenCompileMs: roundMs(brokenRes.response.payload.timingMs),
    brokenRoundTripMs: roundMs(brokenRes.roundTripMs),
    brokenErrorCount: brokenErrors.length,
    brokenCodes: brokenErrors.map((d) => d.code),
    fixedCompileMs: roundMs(fixedRes.response.payload.timingMs),
    fixedRoundTripMs: roundMs(fixedRes.roundTripMs),
    fixedErrorCount: fixedErrors.length,
    recovered: fixedErrors.length === 0 && Boolean(fixedRes.response.payload.document),
  };
  await client.request({ kind: 'disposeDocument', uri: brokenUri, openInstanceId: brokenDocBase.openInstanceId });

  // 20 sequential incremental edits on long-lecture.rmd and structured-samples.rmd.
  async function benchmarkIncrementalEdits(label, baseSource, makeEdit, uri) {
    const openInstanceId = `inc-${label}`;
    const baseDoc = { uri, openInstanceId, configKey: 'default' };

    // Warm-up revision 1.
    const warmup = await client.request({
      kind: 'analyze',
      doc: { ...baseDoc, revision: 1 },
      source: baseSource,
      options: { backend: 'auto' },
      strict: true,
    });
    assert.equal(warmup.response.ok, true, `Warmup failed for ${label}`);

    const roundTripSamples = [];
    const compileSamples = [];
    let lastStats = null;

    for (let i = 1; i <= 20; i += 1) {
      const editedSource = makeEdit(baseSource, i);
      const { response, roundTripMs } = await client.request({
        kind: 'analyze',
        doc: { ...baseDoc, revision: i + 1 },
        source: editedSource,
        options: { backend: 'auto' },
        strict: true,
      });
      trackRss();
      assert.equal(response.ok, true, `Incremental edit ${i} failed for ${label}`);
      const errors = response.payload.diagnostics.filter((d) => d.severity === 'error');
      assert.equal(errors.length, 0, `Incremental edit ${i} produced errors for ${label}`);
      roundTripSamples.push(roundTripMs);
      compileSamples.push(response.payload.timingMs);
      lastStats = response.payload.stats;
    }

    await client.request({ kind: 'disposeDocument', uri, openInstanceId });

    return {
      edits: 20,
      roundTrip: summarizeLatencies(roundTripSamples),
      compile: summarizeLatencies(compileSamples),
      backend: lastStats?.backend ?? 'unknown',
      route: lastStats?.route ?? null,
      lastReusedBlocks: lastStats?.reusedBlocks ?? null,
      lastCompiledBlocks: lastStats?.compiledBlocks ?? null,
      lastTotalBlocks: lastStats?.totalBlocks ?? null,
    };
  }

  const incrementalLongLecture = await benchmarkIncrementalEdits(
    'long-lecture',
    sources.longLecture,
    (src, i) =>
      src.replace(
        'Adjust any parameter at the top of the document to re-evaluate the entire lecture instantly.',
        `Adjust any parameter at the top of the document to re-evaluate the entire lecture instantly. (edit #${i})`,
      ),
    pathToFileURL(EXAMPLES.longLecture).href,
  );

  const incrementalStructuredSamples = await benchmarkIncrementalEdits(
    'structured-samples',
    sources.structuredSamples,
    (src, i) => src.replace('# Sample report', `# Sample report (rev ${i})`),
    pathToFileURL(EXAMPLES.structuredSamples).href,
  );

  // Compare Wasm V3 (`backend: 'auto'`) vs simulated Wasm-missing JS fallback.
  const parityUri = `${pathToFileURL(EXAMPLES.structuredSamples).href}?parity=1`;
  const wasmDoc = { uri: parityUri, openInstanceId: 'parity-wasm', revision: 1, configKey: 'default' };
  const jsDoc = { uri: parityUri, openInstanceId: 'parity-js', revision: 1, configKey: 'default' };

  const wasmRes = await client.request({
    kind: 'analyze',
    doc: wasmDoc,
    source: sources.structuredSamples,
    options: { backend: 'auto' },
    strict: true,
  });
  const jsRes = await client.request({
    kind: 'analyze',
    doc: jsDoc,
    source: sources.structuredSamples,
    options: { backend: 'auto', simulateWasmUnavailable: true },
    strict: true,
  });
  trackRss();

  assert.equal(wasmRes.response.ok, true, 'Wasm analyze failed');
  assert.equal(jsRes.response.ok, true, 'Simulated JS fallback analyze failed');

  const wasmStats = wasmRes.response.payload.stats;
  const jsStats = jsRes.response.payload.stats;
  assert.equal(wasmStats.backend, 'wasm', `Expected Wasm backend 'wasm', got '${wasmStats.backend}'`);
  assert.equal(jsStats.backend, 'js', `Expected fallback backend 'js', got '${jsStats.backend}'`);
  assert.ok(wasmStats.route, 'Expected Wasm stats.route to be recorded');
  assert.ok(jsStats.route, 'Expected fallback stats.route to be recorded');
  assert.ok(jsStats.fallbackReason, 'Expected fallback stats.fallbackReason to be recorded');

  const wasmDiags = normalizeDiagnostics(wasmRes.response.payload.diagnostics);
  const jsDiags = normalizeDiagnostics(jsRes.response.payload.diagnostics);
  assert.deepEqual(jsDiags, wasmDiags, 'Diagnostics differ between Wasm V3 and JS fallback');

  const wasmEval = evaluateStructuredSamples(wasmRes.response.payload.document, 20);
  const jsEval = evaluateStructuredSamples(jsRes.response.payload.document, 20);

  assert.deepEqual(wasmEval.allIds, ['A', 'B', 'C']);
  assert.deepEqual(wasmEval.fieldValuesZh, [10, 20, 30]);
  assert.deepEqual(wasmEval.keptIds, ['B', 'C']);
  assert.equal(wasmEval.mean, 25);
  assert.deepEqual(jsEval, wasmEval, 'Wasm V3 and JS fallback evaluation diverged on structured-samples');

  await client.request({ kind: 'disposeDocument', uri: parityUri, openInstanceId: wasmDoc.openInstanceId });
  await client.request({ kind: 'disposeDocument', uri: parityUri, openInstanceId: jsDoc.openInstanceId });

  const statsAfterDispose = await client.request({ kind: 'stats' });
  assert.equal(statsAfterDispose.response.ok, true, 'Stats query after dispose failed');
  assert.equal(
    statsAfterDispose.response.payload.activeSessions,
    0,
    `Expected activeSessions === 0 after dispose, got ${statsAfterDispose.response.payload.activeSessions}`,
  );

  workerExitCode = await client.terminate();
  trackRss();

  const backendParity = {
    ok: true,
    wasm: {
      backend: wasmStats.backend,
      route: wasmStats.route,
      fallbackReason: wasmStats.fallbackReason ?? null,
      compileMs: roundMs(wasmRes.response.payload.timingMs),
      roundTripMs: roundMs(wasmRes.roundTripMs),
      diagnostics: wasmDiags,
      evaluation: wasmEval,
    },
    jsFallback: {
      backend: jsStats.backend,
      route: jsStats.route,
      fallbackReason: jsStats.fallbackReason,
      compileMs: roundMs(jsRes.response.payload.timingMs),
      roundTripMs: roundMs(jsRes.roundTripMs),
      diagnostics: jsDiags,
      evaluation: jsEval,
    },
  };

  return {
    compiledDocuments,
    sources,
    report: {
      ok: true,
      coldStart: {
        workerSpawnMs: roundMs(workerSpawnMs),
        firstCompileMs: roundMs(coldCompileMs),
        firstTransferMs: roundMs(coldTransferMs),
        firstRoundTripMs: roundMs(firstAnalyze.roundTripMs),
        totalColdStartMs: roundMs(totalColdStartMs),
      },
      examples: exampleMetrics,
      brokenThenFixed,
      incrementalEdits: {
        longLecture: incrementalLongLecture,
        structuredSamples: incrementalStructuredSamples,
      },
      backendParity,
      peakRssMiB: bytesToMiB(peakRssBytes),
      activeSessionsAfterDispose: statsAfterDispose.response.payload.activeSessions,
      workerTerminateExitCode: workerExitCode,
    },
  };
  } finally {
    await client.terminate().catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* Browser harness helpers                                             */
/* ------------------------------------------------------------------ */

function isAllowedOfflineUrl(url) {
  return (
    url.startsWith('file:') ||
    url.startsWith('data:') ||
    url.startsWith('blob:') ||
    url.startsWith('about:')
  );
}

async function createOfflineContext(browser) {
  const context = await browser.newContext({
    offline: true,
    viewport: { width: 1280, height: 900 },
  });
  const blockedRequests = [];
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    if (isAllowedOfflineUrl(url)) {
      await route.continue();
      return;
    }
    blockedRequests.push(url);
    await route.abort();
  });
  return { context, blockedRequests };
}

function attachPageErrorCollectors(page) {
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(String(err));
  });
  return { consoleErrors, pageErrors };
}

function createWebviewHarnessHtml({ cssHref, previewScriptHref, projectScriptHref }) {
  const projectScriptTag = projectScriptHref
    ? `\n  <script src="${projectScriptHref}"></script>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Rhemlet VS Code Webview Harness</title>
  <link rel="stylesheet" href="${cssHref}" />
</head>
<body>
  <div id="root"></div>
  <script>
    (function () {
      let savedState = undefined;
      window.__rhmPostedMessages = [];
      window.acquireVsCodeApi = function () {
        return {
          postMessage: function (message) {
            window.__rhmPostedMessages.push(structuredClone(message));
          },
          getState: function () { return savedState; },
          setState: function (state) { savedState = state; }
        };
      };
    })();
  </script>
  <script src="${previewScriptHref}"></script>${projectScriptTag}
</body>
</html>
`;
}

async function setNumberInput(locator, value) {
  await locator.click();
  await locator.fill(String(value));
  await locator.blur();
}

async function setRangeInput(page, sliderIndex, targetValue) {
  const thumb = page.locator('[role="slider"]').nth(sliderIndex);
  await thumb.waitFor({ state: 'visible' });
  await thumb.focus();
  for (let i = 0; i < 120; i += 1) {
    const current = Number(await thumb.getAttribute('aria-valuenow'));
    if (current === targetValue) return;
    await page.keyboard.press(current < targetValue ? 'ArrowRight' : 'ArrowLeft');
  }
  const finalValue = Number(await thumb.getAttribute('aria-valuenow'));
  assert.equal(finalValue, targetValue, `Slider ${sliderIndex} reached ${finalValue}, expected ${targetValue}`);
}

async function readSampleTableRowIds(page, tableSelector = 'table') {
  return page.locator(`${tableSelector} tbody tr`).evaluateAll((rows) => {
    const ids = [];
    for (const row of rows) {
      const firstCell = row.querySelector('td');
      if (!firstCell) continue;
      if (firstCell.hasAttribute('colspan')) continue;
      const text = (firstCell.textContent ?? '').trim();
      if (text) ids.push(text);
    }
    return ids;
  });
}

async function verifyNumberInputStepHint(page, label) {
  const control = page
    .locator('.local-number[data-rhm-component="number"]')
    .filter({ has: page.getByLabel(label) })
    .first();
  const hintLocator = control.locator('.md-hint');
  await hintLocator.waitFor({ state: 'visible' });
  const hintText = (await hintLocator.innerText()).trim();
  assert.equal(hintText, 'Step 1', `Expected numeric hint "Step 1", got "${hintText}"`);
  assert.ok(!/^[·•]/.test(hintText), `Numeric hint must not start with separator dot: "${hintText}"`);
  return hintText;
}

async function verifyChartIdleAndInteractiveReadout(page, chartIndex = 0) {
  const chart = page.locator('.rhm-chart[data-rhm-component="chart"]').nth(chartIndex);
  await chart.waitFor({ state: 'visible' });

  // 1. Idle state: readout must remain visually hidden (sr-only), no tooltip visible.
  const idleReadout = chart.locator('[data-rhm-part="readout"]');
  const idleClass = (await idleReadout.getAttribute('class')) ?? '';
  assert.ok(
    idleClass.includes('local-visual-sr-only') && !idleClass.includes('rhm-chart-readout'),
    `Expected idle chart readout to be sr-only, got class="${idleClass}"`,
  );
  const idleTooltipCount = await chart.locator('.rhm-chart-tooltip').count();
  assert.equal(idleTooltipCount, 0, 'Expected no chart tooltip while idle');

  // Verify no visible hover/keyboard hint text clutter in chart outside sr-only.
  const visibleChartText = await chart.evaluate((root) => {
    const clone = root.cloneNode(true);
    for (const sr of clone.querySelectorAll('.local-visual-sr-only')) {
      sr.remove();
    }
    return clone.textContent ?? '';
  });
  assert.ok(
    !/arrow keys|hover to inspect|悬停|方向键/i.test(visibleChartText),
    `Unexpected idle chart operation hint clutter: "${visibleChartText.trim()}"`,
  );

  // 2. Hover readout check.
  await chart.scrollIntoViewIfNeeded();
  const plot = chart.locator('[data-rhm-part="plot"]');
  const hitTargets = chart.locator('[data-rhm-part="hit"], [data-rhm-part="bar"], [data-rhm-part="slice"]');
  const hitCount = await hitTargets.count();
  assert.ok(hitCount > 0, 'Expected at least one interactive chart mark');

  const firstBox = await hitTargets.first().boundingBox();
  assert.ok(firstBox, 'Expected bounding box for first chart mark');
  await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);

  await chart.locator('.rhm-chart-readout, .rhm-chart-tooltip').first().waitFor({ state: 'visible', timeout: 5000 });
  const hoverReadoutText = (await idleReadout.innerText()).trim();
  const hoverTooltipText = (await chart.locator('.rhm-chart-tooltip').first().innerText().catch(() => '')).trim();
  assert.ok(
    hoverReadoutText.length > 0 || hoverTooltipText.length > 0,
    'Expected visible readout/tooltip details on chart hover',
  );

  // 3. Keyboard focus + ArrowRight check.
  const plotBox = await plot.boundingBox();
  if (plotBox) {
    // Move mouse away so pointer hover doesn't mask keyboard readout.
    await page.mouse.move(Math.max(0, plotBox.x - 30), Math.max(0, plotBox.y - 30));
  }
  await hitTargets.first().focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(
    (idx) => {
      const charts = document.querySelectorAll('.rhm-chart[data-rhm-component="chart"]');
      const c = charts[idx];
      if (!c) return false;
      const readout = c.querySelector('[data-rhm-part="readout"]');
      return Boolean(readout && readout.classList.contains('rhm-chart-readout') && (readout.textContent ?? '').trim().length > 0);
    },
    chartIndex,
    { timeout: 5000 },
  );
  const keyboardReadoutText = (await idleReadout.innerText()).trim();
  assert.ok(keyboardReadoutText.length > 0, 'Expected visible readout after keyboard focus + ArrowRight');

  return {
    idleClass,
    idleTooltipCount,
    hoverReadoutText,
    hoverTooltipText,
    keyboardReadoutText,
    markCount: hitCount,
  };
}

/* ------------------------------------------------------------------ */
/* V-Project fixture helper (discount-selector + sci-fi)               */
/* ------------------------------------------------------------------ */

async function prepareDiscountSciFiProject(tempRoot) {
  const projectRoot = path.join(tempRoot, 'vproject');
  const cacheDir = path.join(tempRoot, 'vproject-cache');
  const pluginDir = path.join(projectRoot, 'plugin', 'discount-selector');
  const themeDir = path.join(projectRoot, 'theme', 'sci-fi');

  await mkdir(pluginDir, { recursive: true });
  await mkdir(path.dirname(themeDir), { recursive: true });
  await mkdir(cacheDir, { recursive: true });

  await cp(path.join(DISCOUNT_FIXTURE_DIR, 'src'), path.join(pluginDir, 'src'), { recursive: true });
  await writeFile(
    path.join(pluginDir, 'index.tsx'),
    `export { reactPreset as default, reactPreset } from './src/react.js';\n`,
    'utf8',
  );
  materializeSciFiTheme(themeDir);

  const built = await buildLocalProjectHost({
    projectRoot,
    pluginDir: 'plugin',
    themeDir: 'theme',
    defaultPreset: true,
    cacheDir,
    includeWebviewBundle: true,
    includeStandaloneBundle: true,
  });

  assert.ok(built.webviewBundle, 'buildLocalProjectHost did not emit webviewBundle');
  assert.ok(built.standaloneBundle, 'buildLocalProjectHost did not emit standaloneBundle');

  return { projectRoot, cacheDir, built };
}

/* ------------------------------------------------------------------ */
/* Part 2: Real Chromium Browser Verification of Built Webview         */
/* ------------------------------------------------------------------ */

async function verifyProseNavigation(page) {
  const first = '山间的风吹过树梢。'.repeat(16);
  const second = '这里是**第二行**，没有空行。';
  const last = '最后一行。';
  const source = `${first}\r\n${second}\r\n\r\n${'远山。\n\n'.repeat(210)}天亮了。\n${last}`;
  const compiled = compileLocal(source, { markdownBreaks: true });
  assert.ok(compiled.ok);
  const doc = { uri: 'file:///prose.md', openInstanceId: 'prose', revision: 1, configKey: 'prose' };
  await page.evaluate(message => window.postMessage(message, '*'), {
    type: 'renderSnapshot', doc, source, compiled: compiled.document, colorScheme: 'light', locale: 'zh',
  });
  await page.getByText('第二行', { exact: true }).waitFor();

  for (const [line, text] of [[first, first], [second, '第二行'], [last, last]]) {
    const start = source.indexOf(line);
    const range = { start, end: start + line.length };
    const target = page.getByText(text, { exact: true });
    await target.click();
    await page.waitForFunction(expected => window.__rhmPostedMessages.some(message =>
      message.type === 'sourceNavigate' && message.doc.openInstanceId === 'prose'
      && message.range.start === expected.start && message.range.end === expected.end
    ), range);
  }

  for (const [line, text] of [[second, '第二行'], [last, last], [first, first]]) {
    const offset = source.indexOf(line) + 1;
    await page.evaluate(message => window.postMessage(message, '*'), {
      type: 'revealSourceRange', doc, range: { start: offset, end: offset },
    });
    const highlight = page.locator('p .rhm-source-reveal-highlight').filter({ hasText: text });
    await highlight.waitFor({ state: 'visible' });
    const rect = await highlight.boundingBox();
    assert.ok(rect && rect.y < page.viewportSize().height && rect.y + rect.height > 0);
  }
}

async function runPart2WebviewTests(browser, tempDir, compiledDocuments, sources, vproject) {
  const cssHref = pathToFileURL(WEBVIEW_CSS).href;
  const previewScriptHref = pathToFileURL(WEBVIEW_JS).href;

  // --- Test A: structured-samples.rmd ---
  const testAHtmlPath = path.join(tempDir, 'webview-test-a.html');
  await writeFile(
    testAHtmlPath,
    createWebviewHarnessHtml({ cssHref, previewScriptHref }),
    'utf8',
  );

  const testAResult = await (async () => {
    const { context, blockedRequests } = await createOfflineContext(browser);
    try {
      const page = await context.newPage();
      const { consoleErrors, pageErrors } = attachPageErrorCollectors(page);
      await page.goto(pathToFileURL(testAHtmlPath).href, { waitUntil: 'load' });

      await page.waitForFunction(() =>
        Array.isArray(window.__rhmPostedMessages) &&
        window.__rhmPostedMessages.some((m) => m?.type === 'ready' && m?.protocolVersion === 1),
      );

      const docA = {
        uri: pathToFileURL(EXAMPLES.structuredSamples).href,
        openInstanceId: 'webview-a',
        revision: 1,
        configKey: 'default',
      };

      await page.evaluate(
        ({ doc, compiled, source }) => {
          window.postMessage(
            {
              type: 'renderSnapshot',
              doc,
              compiled,
              source,
              colorScheme: 'light',
              locale: 'en',
            },
            '*',
          );
        },
        {
          doc: docA,
          compiled: compiledDocuments.structuredSamples,
          source: sources.structuredSamples,
        },
      );

      await page.getByText('Mean: 25').waitFor({ state: 'visible' });
      const initialRows = await readSampleTableRowIds(page);
      assert.deepEqual(initialRows, ['B', 'C'], `Expected initial rows [B, C], got ${JSON.stringify(initialRows)}`);

      const hintText = await verifyNumberInputStepHint(page, 'Threshold');
      const chartCheck = await verifyChartIdleAndInteractiveReadout(page, 0);

      // Threshold 20 -> 30
      const thresholdInput = page.getByLabel('Threshold');
      await setNumberInput(thresholdInput, 30);
      await page.getByText('Mean: 30').waitFor({ state: 'visible' });
      const rowsAt30 = await readSampleTableRowIds(page);
      assert.deepEqual(rowsAt30, ['C'], `Expected rows [C] at threshold 30, got ${JSON.stringify(rowsAt30)}`);

      // Request live state snapshot while threshold === 30!
      await page.evaluate((doc) => {
        window.postMessage(
          {
            type: 'requestStateSnapshot',
            requestId: 'snap-a-30',
            doc,
          },
          '*',
        );
      }, docA);
      await page.waitForFunction(() =>
        window.__rhmPostedMessages.some((m) => m?.type === 'stateSnapshot' && m?.requestId === 'snap-a-30'),
      );
      const snapshotMsg = await page.evaluate(() =>
        window.__rhmPostedMessages.find((m) => m?.type === 'stateSnapshot' && m?.requestId === 'snap-a-30'),
      );
      assert.deepEqual(snapshotMsg.doc, docA, 'stateSnapshot doc identity mismatch');
      assert.equal(snapshotMsg.state.parameters.threshold, 30, 'stateSnapshot must capture live threshold=30');

      // Threshold 30 -> 31 (empty state)
      await setNumberInput(thresholdInput, 31);
      await page.getByText('No valid samples').waitFor({ state: 'visible' });
      const rowsAt31 = await readSampleTableRowIds(page);
      assert.deepEqual(rowsAt31, [], `Expected empty rows at threshold 31, got ${JSON.stringify(rowsAt31)}`);
      await page.locator('.rhm-chart-empty').waitFor({ state: 'visible' });

      // Threshold 31 -> 20 (recovery)
      await setNumberInput(thresholdInput, 20);
      await page.getByText('Mean: 25').waitFor({ state: 'visible' });
      const rowsRecovered = await readSampleTableRowIds(page);
      assert.deepEqual(rowsRecovered, ['B', 'C'], `Expected recovered rows [B, C], got ${JSON.stringify(rowsRecovered)}`);

      // Click a rendered prose block to verify sourceNavigate postMessage.
      const proseTarget = page
        .locator('[data-rhm-source-start][data-rhm-source-end]')
        .filter({ hasText: 'Mean: 25' })
        .first();
      await proseTarget.click();
      await page.waitForFunction(() =>
        window.__rhmPostedMessages.some((m) => m?.type === 'sourceNavigate'),
      );
      const navMsg = await page.evaluate(() =>
        window.__rhmPostedMessages.find((m) => m?.type === 'sourceNavigate'),
      );
      assert.deepEqual(navMsg.doc, docA, 'sourceNavigate doc identity mismatch');
      assert.ok(
        Number.isInteger(navMsg.range?.start) &&
        Number.isInteger(navMsg.range?.end) &&
        navMsg.range.end >= navMsg.range.start,
        `Invalid sourceNavigate range: ${JSON.stringify(navMsg.range)}`,
      );

      await verifyProseNavigation(page);
      assert.equal(consoleErrors.length, 0, `Test A console errors: ${consoleErrors.join('; ')}`);
      assert.equal(pageErrors.length, 0, `Test A page errors: ${pageErrors.join('; ')}`);
      assert.equal(blockedRequests.length, 0, `Test A blocked external requests: ${blockedRequests.join('; ')}`);

      return {
        ok: true,
        initialRows,
        rowsAt30,
        rowsAt31,
        rowsRecovered,
        stepHint: hintText,
        chartCheck,
        sourceNavigateRange: navMsg.range,
        stateSnapshotThreshold: snapshotMsg.state.parameters.threshold,
        consoleErrors,
        pageErrors,
        blockedRequests,
      };
    } finally {
      await context.close();
    }
  })();

  // --- Test B: slider-formula.rmd preserves slider across prose edit ---
  const testBResult = await (async () => {
    const { context, blockedRequests } = await createOfflineContext(browser);
    try {
      const page = await context.newPage();
      const { consoleErrors, pageErrors } = attachPageErrorCollectors(page);
      await page.goto(pathToFileURL(testAHtmlPath).href, { waitUntil: 'load' });
      await page.waitForFunction(() =>
        window.__rhmPostedMessages.some((m) => m?.type === 'ready' && m?.protocolVersion === 1),
      );

      const baseDoc = {
        uri: pathToFileURL(EXAMPLES.sliderFormula).href,
        openInstanceId: 'webview-b',
        configKey: 'default',
      };

      await page.evaluate(
        ({ doc, compiled, source }) => {
          window.postMessage(
            {
              type: 'renderSnapshot',
              doc,
              compiled,
              source,
              colorScheme: 'light',
              locale: 'en',
            },
            '*',
          );
        },
        {
          doc: { ...baseDoc, revision: 1 },
          compiled: compiledDocuments.sliderFormula,
          source: sources.sliderFormula,
        },
      );

      const sliderThumb = page.locator('[role="slider"]').first();
      await sliderThumb.waitFor({ state: 'visible' });
      const initialSliderValue = await sliderThumb.getAttribute('aria-valuenow');
      assert.equal(initialSliderValue, '12', `Expected initial slider value 12, got ${initialSliderValue}`);

      await setRangeInput(page, 0, 42);
      await page.getByText('$840.00').first().waitFor({ state: 'visible' });
      assert.equal(await sliderThumb.getAttribute('aria-valuenow'), '42');

      // Update prose only and compile revision 2.
      const updatedSource = sources.sliderFormula.replace(
        'Adjust the parameters below to watch the computed total, unit cost, and projection update in real time.',
        'Prose updated live — slider position must stay preserved.',
      );
      const rev2Compiled = compileLocal(updatedSource, { strict: true, sourcePhase: 'final' });
      assert.equal(rev2Compiled.ok, true, 'Failed to compile updated slider-formula revision');

      await page.evaluate(
        ({ doc, compiled, source }) => {
          window.postMessage(
            {
              type: 'renderSnapshot',
              doc,
              compiled,
              source,
              colorScheme: 'light',
              locale: 'en',
            },
            '*',
          );
        },
        {
          doc: { ...baseDoc, revision: 2 },
          compiled: structuredClone(rev2Compiled.document),
          source: updatedSource,
        },
      );

      await page.getByText('Prose updated live — slider position must stay preserved.').waitFor({ state: 'visible' });
      const preservedValue = await sliderThumb.getAttribute('aria-valuenow');
      assert.equal(preservedValue, '42', `Expected slider value preserved at 42, got ${preservedValue}`);
      await page.getByText('$840.00').first().waitFor({ state: 'visible' });

      assert.equal(consoleErrors.length, 0, `Test B console errors: ${consoleErrors.join('; ')}`);
      assert.equal(pageErrors.length, 0, `Test B page errors: ${pageErrors.join('; ')}`);
      assert.equal(blockedRequests.length, 0, `Test B blocked external requests: ${blockedRequests.join('; ')}`);

      return {
        ok: true,
        initialSliderValue,
        updatedSliderValue: '42',
        preservedSliderValue: preservedValue,
        consoleErrors,
        pageErrors,
        blockedRequests,
      };
    } finally {
      await context.close();
    }
  })();

  // --- Test C: V-Project discount-selector + sci-fi theme in Webview ---
  const projectScriptPath = path.join(tempDir, 'project-host-bundle.js');
  await writeFile(projectScriptPath, vproject.built.webviewBundle, 'utf8');
  const testCHtmlPath = path.join(tempDir, 'webview-test-c.html');
  await writeFile(
    testCHtmlPath,
    createWebviewHarnessHtml({
      cssHref,
      previewScriptHref,
      projectScriptHref: pathToFileURL(projectScriptPath).href,
    }),
    'utf8',
  );

  const testCResult = await (async () => {
    const { context, blockedRequests } = await createOfflineContext(browser);
    try {
      const page = await context.newPage();
      const { consoleErrors, pageErrors } = attachPageErrorCollectors(page);
      await page.goto(pathToFileURL(testCHtmlPath).href, { waitUntil: 'load' });

      await page.waitForFunction(() =>
        window.__rhmPostedMessages.some((m) => m?.type === 'ready' && m?.protocolVersion === 1),
      );

      const compiledC = compileLocal(DISCOUNT_SCIFI_SOURCE, {
        config: vproject.built.host.config,
        strict: true,
        sourcePhase: 'final',
      });
      assert.equal(compiledC.ok, true, 'Failed to compile discount-selector + sci-fi document');

      const docC = {
        uri: pathToFileURL(path.join(vproject.projectRoot, 'quote.rmd')).href,
        openInstanceId: 'webview-c',
        revision: 1,
        configKey: vproject.built.host.config.key,
      };

      await page.evaluate(
        ({ doc, compiled, source }) => {
          window.postMessage(
            {
              type: 'renderSnapshot',
              doc,
              compiled,
              source,
              colorScheme: 'light',
              locale: 'en',
            },
            '*',
          );
        },
        {
          doc: docC,
          compiled: structuredClone(compiledC.document),
          source: DISCOUNT_SCIFI_SOURCE,
        },
      );

      const themedRoot = page.locator('[data-rhm-theme="sci-fi"]').first();
      await themedRoot.waitFor({ state: 'visible' });

      const widget = page.locator('[data-discount="vip"]');
      await widget.waitFor({ state: 'visible' });
      const initialOutput = (await widget.locator('output').innerText()).trim();
      assert.equal(initialOutput, '15%', `Expected initial discount output 15%, got ${initialOutput}`);
      await page.getByText('Selected rate: 15%').waitFor({ state: 'visible' });

      // Click 20% button and verify interactive update + comparison history button.
      await widget.getByRole('button', { name: '20%' }).click();
      await page.getByText('Selected rate: 20%').waitFor({ state: 'visible' });
      assert.equal((await widget.locator('output').innerText()).trim(), '20%');

      const compareBtn = widget.locator('[data-discount-previous]');
      await compareBtn.waitFor({ state: 'visible' });
      await compareBtn.click();
      await page.getByText('Selected rate: 15%').waitFor({ state: 'visible' });

      assert.equal(consoleErrors.length, 0, `Test C console errors: ${consoleErrors.join('; ')}`);
      assert.equal(pageErrors.length, 0, `Test C page errors: ${pageErrors.join('; ')}`);
      assert.equal(blockedRequests.length, 0, `Test C blocked external requests: ${blockedRequests.join('; ')}`);

      return {
        ok: true,
        themeAttribute: 'sci-fi',
        configKey: vproject.built.host.config.key,
        initialOutput,
        afterClick20: '20%',
        afterCompareClick: '15%',
        consoleErrors,
        pageErrors,
        blockedRequests,
      };
    } finally {
      await context.close();
    }
  })();

  return {
    ok: testAResult.ok && testBResult.ok && testCResult.ok,
    testA_structuredSamples: testAResult,
    testB_sliderPreservation: testBResult,
    testC_projectDiscountSciFi: testCResult,
  };
}

/* ------------------------------------------------------------------ */
/* Part 3: Offline Interactive HTML Export Verification                */
/* ------------------------------------------------------------------ */

function buildInteractiveHtmlFromDist({
  source,
  title,
  host,
  standaloneBundle,
  projectCss,
  projectNotices,
  initialThreshold,
  locale = 'en',
}) {
  const finalCompileOptions = {
    config: host.config,
    strict: true,
    sourcePhase: 'final',
  };
  const compiled = compileLocal(source, finalCompileOptions);
  assert.equal(compiled.ok, true, `Strict export compile failed for "${title}"`);
  const compileErrors = compiled.diagnostics.filter((d) => d.severity === 'error');
  assert.equal(compileErrors.length, 0, `Export compile errors for "${title}": ${JSON.stringify(compileErrors)}`);

  const runtime = createLocalRuntime(compiled.document, {
    configKey: host.config.key,
    legacyConfigKeys: host.config.legacyKeys.map((entry) => entry.key),
  });

  let stateFile;
  let staticMarkup;
  try {
    if (typeof initialThreshold === 'number') {
      const diags = runtime.setParameter('threshold', initialThreshold);
      assert.equal(diags.length, 0, `Failed to set export snapshot threshold=${initialThreshold}`);
    }
    stateFile = createLocalStateFile(compiled.document, runtime.getParameters());
    if (typeof initialThreshold === 'number') {
      const applyDiags = applyLocalState(runtime, stateFile);
      assert.equal(applyDiags.filter((d) => d.severity === 'error').length, 0);
    }

    const rendered = renderLocalStaticDocument({
      document: compiled.document,
      runtime,
      reactConfig: host.reactConfig,
      locale,
      colorScheme: 'auto',
      resources: host.resources,
    });
    assert.equal(rendered.ok, true, `Static render failed for "${title}"`);
    staticMarkup = rendered.markup;
  } finally {
    runtime.dispose();
  }

  const baseCss = readFileSync(STYLES_CSS, 'utf8');
  const printCss = readFileSync(PRINT_CSS, 'utf8');
  const baseNotices = existsSync(NOTICES_MD) ? readFileSync(NOTICES_MD, 'utf8') : '';
  const standaloneJs = readFileSync(STANDALONE_JS, 'utf8');

  const cssParts = [baseCss, printCss];
  if (projectCss) cssParts.push(projectCss);
  if (standaloneBundle?.css) cssParts.push(standaloneBundle.css);

  const noticeParts = [baseNotices];
  if (projectNotices) noticeParts.push(projectNotices);
  if (standaloneBundle?.notices) noticeParts.push(standaloneBundle.notices);

  const bundle = standaloneBundle ?? defineLocalStandaloneBundle(standaloneJs, host.config);

  const html = createLocalShareableHtml({
    title,
    source,
    document: compiled.document,
    config: host.config,
    state: stateFile,
    staticMarkup,
    css: cssParts.join('\n'),
    mode: 'interactive',
    bundle,
    locale,
    colorScheme: 'auto',
    assets: 'inline',
    imageCount: 0,
    images: {},
    notices: noticeParts.filter((part) => part.trim().length > 0).join('\n\n'),
    compileOptions: finalCompileOptions,
    resources: host.resources,
    compiled: {
      ok: true,
      document: compiled.document,
      diagnostics: compiled.diagnostics,
    },
  });

  return { html, state: stateFile };
}

async function runPart3OfflineExportTests(browser, tempDir, sources, vproject) {
  const defaultHost = createReactHost();
  const exportDir = path.join(tempDir, 'exports');
  await mkdir(exportDir, { recursive: true });

  const specs = [
    {
      id: 'structuredSamplesInitial20',
      fileName: 'structured-samples-20.html',
      built: buildInteractiveHtmlFromDist({
        source: sources.structuredSamples,
        title: 'Structured Samples (Initial 20)',
        host: defaultHost,
      }),
      verify: async (page) => {
        await page.getByText('Mean: 25').waitFor({ state: 'visible' });
        assert.deepEqual(await readSampleTableRowIds(page), ['B', 'C']);
        const stepHint = await verifyNumberInputStepHint(page, 'Threshold');
        const chartCheck = await verifyChartIdleAndInteractiveReadout(page, 0);

        const input = page.getByLabel('Threshold');
        await setNumberInput(input, 30);
        await page.getByText('Mean: 30').waitFor({ state: 'visible' });
        assert.deepEqual(await readSampleTableRowIds(page), ['C']);

        await setNumberInput(input, 31);
        await page.getByText('No valid samples').waitFor({ state: 'visible' });
        assert.deepEqual(await readSampleTableRowIds(page), []);

        await setNumberInput(input, 20);
        await page.getByText('Mean: 25').waitFor({ state: 'visible' });
        assert.deepEqual(await readSampleTableRowIds(page), ['B', 'C']);

        return { stepHint, chartCheck, transitions: ['20->30', '30->31', '31->20'] };
      },
    },
    {
      id: 'structuredSamplesSnapshot30',
      fileName: 'structured-samples-30.html',
      built: buildInteractiveHtmlFromDist({
        source: sources.structuredSamples,
        title: 'Structured Samples (Snapshot 30)',
        host: defaultHost,
        initialThreshold: 30,
      }),
      verify: async (page) => {
        await page.getByText('Mean: 30').waitFor({ state: 'visible' });
        assert.deepEqual(await readSampleTableRowIds(page), ['C']);
        const stepHint = await verifyNumberInputStepHint(page, 'Threshold');
        const chartCheck = await verifyChartIdleAndInteractiveReadout(page, 0);

        const input = page.getByLabel('Threshold');
        await setNumberInput(input, 20);
        await page.getByText('Mean: 25').waitFor({ state: 'visible' });
        assert.deepEqual(await readSampleTableRowIds(page), ['B', 'C']);

        await setNumberInput(input, 31);
        await page.getByText('No valid samples').waitFor({ state: 'visible' });
        assert.deepEqual(await readSampleTableRowIds(page), []);

        await setNumberInput(input, 20);
        await page.getByText('Mean: 25').waitFor({ state: 'visible' });
        assert.deepEqual(await readSampleTableRowIds(page), ['B', 'C']);

        return { initialThreshold: 30, stepHint, chartCheck, transitions: ['30->20', '20->31', '31->20'] };
      },
    },
    {
      id: 'sliderFormula',
      fileName: 'slider-formula.html',
      built: buildInteractiveHtmlFromDist({
        source: sources.sliderFormula,
        title: 'Slider & Formula Quickstart',
        host: defaultHost,
      }),
      verify: async (page) => {
        await page.getByText('$240.00').first().waitFor({ state: 'visible' });
        const chartCheck = await verifyChartIdleAndInteractiveReadout(page, 0);

        await setRangeInput(page, 0, 42);
        await page.getByText('$840.00').first().waitFor({ state: 'visible' });

        const toggle = page.getByLabel('Apply 15% annual discount');
        await toggle.click();
        await page.getByText('$714.00').first().waitFor({ state: 'visible' });

        return { initialTotal: '$240.00', slider42Total: '$840.00', discountedTotal: '$714.00', chartCheck };
      },
    },
    {
      id: 'budgetMacro',
      fileName: 'budget-macro.html',
      built: buildInteractiveHtmlFromDist({
        source: sources.budgetMacro,
        title: 'Quarterly Team Budget',
        host: defaultHost,
      }),
      verify: async (page) => {
        await page.getByText('$137,900').first().waitFor({ state: 'visible' });
        await page.getByText('$84,600').first().waitFor({ state: 'visible' });

        // Change Engineering active months slider (first slider) from 3 -> 2.
        await setRangeInput(page, 0, 2);
        await page.getByText('$59,400').first().waitFor({ state: 'visible' });
        await page.getByText('$112,700').first().waitFor({ state: 'visible' });
        await page.getByText('$7,300').first().waitFor({ state: 'visible' });

        return { initialGrandTotal: '$137,900', updatedGrandTotal: '$112,700', remainingHeadroom: '$7,300' };
      },
    },
    {
      id: 'projectDiscountSciFi',
      fileName: 'discount-scifi.html',
      built: buildInteractiveHtmlFromDist({
        source: DISCOUNT_SCIFI_SOURCE,
        title: 'VIP Quote (Sci-Fi)',
        host: vproject.built.host,
        standaloneBundle: vproject.built.standaloneBundle,
        projectCss: vproject.built.standaloneBundle?.css ?? vproject.built.host.css,
        projectNotices: vproject.built.standaloneBundle?.notices,
      }),
      verify: async (page) => {
        await page.locator('[data-rhm-theme="sci-fi"]').first().waitFor({ state: 'visible' });
        const widget = page.locator('[data-discount="vip"]');
        await widget.waitFor({ state: 'visible' });
        await page.getByText('Selected rate: 15%').waitFor({ state: 'visible' });

        await widget.getByRole('button', { name: '25%' }).click();
        await page.getByText('Selected rate: 25%').waitFor({ state: 'visible' });
        assert.equal((await widget.locator('output').innerText()).trim(), '25%');

        const compareBtn = widget.locator('[data-discount-previous]');
        await compareBtn.waitFor({ state: 'visible' });
        await compareBtn.click();
        await page.getByText('Selected rate: 15%').waitFor({ state: 'visible' });

        return { themeAttribute: 'sci-fi', initialRate: '15%', clickedRate: '25%', restoredRate: '15%' };
      },
    },
  ];

  const results = {};
  for (const spec of specs) {
    const htmlPath = path.join(exportDir, spec.fileName);
    await writeFile(htmlPath, spec.built.html, 'utf8');

    const { context, blockedRequests } = await createOfflineContext(browser);
    try {
      const page = await context.newPage();
      const { consoleErrors, pageErrors } = attachPageErrorCollectors(page);
      await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
      // Allow standalone hydration bundle to boot.
      await page.waitForTimeout(150);

      const details = await spec.verify(page);
      assert.equal(consoleErrors.length, 0, `${spec.id} console errors: ${consoleErrors.join('; ')}`);
      assert.equal(pageErrors.length, 0, `${spec.id} page errors: ${pageErrors.join('; ')}`);
      assert.equal(blockedRequests.length, 0, `${spec.id} blocked external requests: ${blockedRequests.join('; ')}`);

      results[spec.id] = {
        ok: true,
        htmlBytes: Buffer.byteLength(spec.built.html, 'utf8'),
        htmlMiB: bytesToMiB(Buffer.byteLength(spec.built.html, 'utf8')),
        details,
        consoleErrors,
        pageErrors,
        blockedRequests,
      };
    } finally {
      await context.close();
    }
  }

  return {
    ok: Object.values(results).every((item) => item.ok),
    exports: results,
  };
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  assertBuiltArtifactsExist();

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'rhm-vscode-verify-'));
  let browser;
  try {
    // Part 1: V0 Worker Thread benchmark.
    const part1 = await runPart1WorkerBenchmark();

    // Load Playwright dynamically (local or ../Rhemlet/node_modules/playwright).
    const { api: playwright, resolvedFrom } = await loadPlaywright();
    const playwrightVersion = getPlaywrightVersion(resolvedFrom);
    browser = await playwright.chromium.launch({ headless: true });
    const chromiumVersion = browser.version();

    // Build shared V-Project fixture (discount-selector + sci-fi) for Part 2 & Part 3.
    const vproject = await prepareDiscountSciFiProject(tempDir);

    // Part 2: Built Webview in real headless Chromium.
    const part2 = await runPart2WebviewTests(
      browser,
      tempDir,
      part1.compiledDocuments,
      part1.sources,
      vproject,
    );

    // Part 3: Offline Interactive HTML export in real headless Chromium.
    const part3 = await runPart3OfflineExportTests(browser, tempDir, part1.sources, vproject);

    const report = {
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      playwrightVersion,
      playwrightResolvedFrom: resolvedFrom,
      chromiumVersion,
      overallOk: part1.report.ok && part2.ok && part3.ok,
      part1Worker: part1.report,
      part2Webview: part2,
      part3OfflineExport: part3,
    };

    await mkdir(path.dirname(REPORT_PATH), { recursive: true });
    await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    process.stdout.write(`Verification report written to: ${REPORT_PATH}\n`);
    process.stdout.write(
      [
        `Part 1 (Worker): coldStart=${part1.report.coldStart.totalColdStartMs}ms`,
        `longLecture p50=${part1.report.incrementalEdits.longLecture.roundTrip.p50Ms}ms / p95=${part1.report.incrementalEdits.longLecture.roundTrip.p95Ms}ms`,
        `structuredSamples p50=${part1.report.incrementalEdits.structuredSamples.roundTrip.p50Ms}ms / p95=${part1.report.incrementalEdits.structuredSamples.roundTrip.p95Ms}ms`,
        `peakRSS=${part1.report.peakRssMiB}MiB`,
        `parity=${part1.report.backendParity.wasm.backend}/${part1.report.backendParity.jsFallback.backend}`,
      ].join(' | ') + '\n',
    );
    process.stdout.write(`Part 2 (Webview): ok=${part2.ok}\n`);
    process.stdout.write(`Part 3 (Offline Export): ok=${part3.ok}\n`);
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  process.stderr.write(`Verification failed: ${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
