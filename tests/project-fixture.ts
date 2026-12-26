import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
