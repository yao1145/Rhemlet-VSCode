import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);

export function resolveSiblingRepo(candidates: readonly string[]): string {
  for (const name of candidates) {
    const candidate = path.resolve(REPO_ROOT, '..', name);
    if (existsSync(candidate)) return candidate;
  }
  return path.resolve(REPO_ROOT, '..', candidates[0]);
}

export function resolveEngineExamplePath(...segments: string[]): string {
  const direct = path.resolve(REPO_ROOT, 'node_modules', '@rhemlet', 'engine', 'examples', ...segments);
  if (existsSync(direct)) return direct;
  try {
    const pkgDir = path.dirname(require.resolve('@rhemlet/engine/package.json', { paths: [REPO_ROOT] }));
    const installed = path.resolve(pkgDir, 'examples', ...segments);
    if (existsSync(installed)) return installed;
  } catch {
    // Fall back to sibling engine checkout if installed package examples are unavailable.
  }
  return path.resolve(resolveSiblingRepo(['Rhemlet', 'ReactiveMD']), 'examples', ...segments);
}

export function linkProjectPackages(root: string, packages = ['vite', '@rhemlet/engine', 'react', 'react-dom']) {
  const modules = path.join(root, 'node_modules');
  mkdirSync(modules, { recursive: true });
  for (const name of packages) {
    const installed = fileURLToPath(new URL(`../node_modules/${name}`, import.meta.url));
    const linkPath = path.join(modules, name);
    mkdirSync(path.dirname(linkPath), { recursive: true });
    symlinkSync(installed, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  }
}
