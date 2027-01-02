import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const distDir = path.join(root, 'dist');
const workerDir = path.join(distDir, 'worker');
const webviewDir = path.join(distDir, 'webview');
const assetsDir = path.join(distDir, 'assets');

const require = createRequire(import.meta.url);

/**
 * Resolve a file exposed by `@rhemlet/engine` package exports without hardcoding
 * internal package paths.
 */
function resolvePackageAsset(specifier) {
  try {
    return require.resolve(specifier, { paths: [root] });
  } catch {
    const pkgPath = require.resolve('@rhemlet/engine/package.json', { paths: [root] });
    const pkgDir = path.dirname(pkgPath);
    const pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const subpath = specifier === '@rhemlet/engine' ? '.' : `./${specifier.slice('@rhemlet/engine/'.length)}`;
    const entry = pkgJson.exports?.[subpath];
    const target = typeof entry === 'string' ? entry : entry?.default ?? entry?.import;
    if (typeof target !== 'string') {
      throw new Error(`Could not resolve @rhemlet/engine export: ${specifier}`);
    }
    return path.resolve(pkgDir, target);
  }
}

function readEngineVersion() {
  const pkgPath = resolvePackageAsset('@rhemlet/engine/package.json');
  const pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (typeof pkgJson.version !== 'string' || pkgJson.version.length === 0) {
    throw new Error('Could not read version from @rhemlet/engine/package.json');
  }
  return pkgJson.version;
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

function copyIfExists(src, dest) {
  if (!existsSync(src)) return false;
  ensureDir(path.dirname(dest));
  cpSync(src, dest, { recursive: true });
  return true;
}

/**
 * Rewrite relative font URLs inside bundled CSS to `./fonts/<file>` while
 * leaving `data:` URIs and absolute URLs untouched.
 */
function rewriteCssFontUrls(cssText) {
  return cssText.replace(
    /url\(\s*(['"]?)(?!data:|https?:|\/|\.\.?\/fonts\/)(?:\.\/)?fonts\/([^'")]+)\1\s*\)/g,
    'url("./fonts/$2")',
  );
}

const minify = process.env.RHM_NO_MINIFY !== '1';
const sourcemap = process.env.RHM_SOURCEMAP === '1';

const NODE_EXTERNALS = ['vscode', 'playwright', 'playwright-core', 'vite', 'esbuild', 'fsevents'];

async function buildExtensionHost(engineVersion) {
  const entry = path.join(root, 'src', 'extension.ts');
  const exportEntry = path.join(root, 'src', 'export', 'index.ts');
  const projectEntry = path.join(root, 'src', 'project', 'project-manager.ts');

  for (const [label, filePath] of [
    ['extension host', entry],
    ['export chunk', exportEntry],
    ['project-manager chunk', projectEntry],
  ]) {
    if (!existsSync(filePath)) {
      throw new Error(`Missing ${label} entry: ${path.relative(root, filePath)}`);
    }
  }

  const shared = {
    bundle: true,
    minify,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
    sourcemap,
    logLevel: 'info',
  };

  await Promise.all([
    esbuild.build({
      ...shared,
      entryPoints: [entry],
      outfile: path.join(distDir, 'extension.cjs'),
      external: [...NODE_EXTERNALS, './export.cjs', './project-manager.cjs'],
      define: {
        __RHM_USE_LAZY_CHUNKS__: 'true',
        __RHM_ENGINE_VERSION__: JSON.stringify(engineVersion),
      },
    }),
    esbuild.build({
      ...shared,
      entryPoints: [exportEntry],
      outfile: path.join(distDir, 'export.cjs'),
      external: NODE_EXTERNALS,
      define: {
        __RHM_ENGINE_VERSION__: JSON.stringify(engineVersion),
      },
    }),
    esbuild.build({
      ...shared,
      entryPoints: [projectEntry],
      outfile: path.join(distDir, 'project-manager.cjs'),
      external: NODE_EXTERNALS,
      define: {
        __RHM_ENGINE_VERSION__: JSON.stringify(engineVersion),
      },
    }),
  ]);
}

async function buildAnalysisWorker() {
  const entry = path.join(root, 'src', 'worker', 'analysis-worker.ts');
  if (!existsSync(entry)) {
    throw new Error(`Missing analysis worker entry: ${path.relative(root, entry)}`);
  }

  ensureDir(workerDir);
  await esbuild.build({
    entryPoints: [entry],
    outfile: path.join(workerDir, 'analysis-worker.mjs'),
    bundle: true,
    minify,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    sourcemap,
    banner: {
      js: 'import { createRequire as __rhmCreateRequire } from "node:module"; const require = __rhmCreateRequire(import.meta.url);',
    },
    external: ['playwright', 'playwright-core', 'vite', 'esbuild', 'fsevents'],
    logLevel: 'info',
  });

  // Copy Wasm artifact next to the worker so Wasm V3 loads offline with zero node_modules.
  try {
    const wasmSrc = resolvePackageAsset('@rhemlet/engine/compiler/v3.wasm');
    copyIfExists(wasmSrc, path.join(workerDir, 'rhemlet-compiler-v3.wasm'));
  } catch (error) {
    process.stderr.write(`Warning: could not copy v3.wasm: ${error.message}\n`);
  }
}

async function buildWebview() {
  const entry = path.join(root, 'src', 'webview', 'main.tsx');
  if (!existsSync(entry)) {
    throw new Error(`Missing webview entry: ${path.relative(root, entry)}`);
  }

  ensureDir(webviewDir);
  await esbuild.build({
    entryPoints: [entry],
    outfile: path.join(webviewDir, 'preview.js'),
    bundle: true,
    minify,
    format: 'iife',
    platform: 'browser',
    target: ['es2022', 'chrome128'],
    jsx: 'automatic',
    sourcemap,
    define: {
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV === 'development' ? 'development' : 'production'),
    },
    loader: {
      '.woff2': 'file',
      '.woff': 'file',
      '.ttf': 'file',
      '.svg': 'dataurl',
    },
    assetNames: 'fonts/[name]',
    logLevel: 'info',
  });

  // Copy & normalize Rhemlet preview stylesheet and KaTeX font files.
  const stylesSrc = resolvePackageAsset('@rhemlet/engine/styles.css');
  const distLibDir = path.dirname(stylesSrc);
  const rawCss = readFileSync(stylesSrc, 'utf8');
  const normalizedCss = rewriteCssFontUrls(rawCss);

  const webviewCssPath = path.join(webviewDir, 'preview.css');
  const localCssPath = path.join(root, 'src', 'webview', 'preview.css');
  const extraCss = existsSync(localCssPath) ? `\n${readFileSync(localCssPath, 'utf8')}` : '';
  writeFileSync(webviewCssPath, `${normalizedCss}${extraCss}`, 'utf8');

  const fontsSrcDir = path.join(distLibDir, 'fonts');
  copyIfExists(fontsSrcDir, path.join(webviewDir, 'fonts'));
}

function copyOfflineAssets() {
  ensureDir(assetsDir);

  const copies = [
    ['@rhemlet/engine/assets/standalone.js', 'standalone.js'],
    ['@rhemlet/engine/styles.css', 'styles.css'],
    ['@rhemlet/engine/print.css', 'print.css'],
  ];

  for (const [specifier, destName] of copies) {
    const src = resolvePackageAsset(specifier);
    copyIfExists(src, path.join(assetsDir, destName));
  }

  // Always refresh the single canonical THIRD_PARTY_NOTICES.md at the repo root.
  const noticesSrc = resolvePackageAsset('@rhemlet/engine/notices');
  const rootNotices = path.join(root, 'THIRD_PARTY_NOTICES.md');
  cpSync(noticesSrc, rootNotices);
}

async function main() {
  rmSync(distDir, { recursive: true, force: true });
  ensureDir(distDir);

  const engineVersion = readEngineVersion();
  await buildExtensionHost(engineVersion);
  await buildAnalysisWorker();
  await buildWebview();
  copyOfflineAssets();

  process.stdout.write(`Rhemlet VS Code build complete (dist/, @rhemlet/engine ${engineVersion}).\n`);
}

main().catch((error) => {
  process.stderr.write(`Build failed: ${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
