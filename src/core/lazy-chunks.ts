/**
 * Lazy loaders for heavy Node-only feature bundles (`dist/export.cjs` and
 * `dist/project-manager.cjs`). In production esbuild builds,
 * `__RHM_USE_LAZY_CHUNKS__` is defined as `true` so `dist/extension.cjs`
 * loads the sibling CJS chunks on demand without bundling them. In source/test
 * runs (Vitest), standard dynamic `import()` resolves the TypeScript modules.
 */

declare const __RHM_USE_LAZY_CHUNKS__: boolean | undefined;

export type ExportModule = typeof import('../export/index');
export type ProjectManagerModule = typeof import('../project/project-manager');

let exportModulePromise: Promise<ExportModule> | undefined;
let projectManagerModulePromise: Promise<ProjectManagerModule> | undefined;

export function loadExportModule(): Promise<ExportModule> {
  if (!exportModulePromise) {
    if (typeof __RHM_USE_LAZY_CHUNKS__ === 'boolean' && __RHM_USE_LAZY_CHUNKS__) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      exportModulePromise = Promise.resolve(require('./export.cjs') as ExportModule);
    } else {
      exportModulePromise = import('../export/index');
    }
    exportModulePromise.catch(() => {
      exportModulePromise = undefined;
    });
  }
  return exportModulePromise;
}

export function loadProjectManagerModule(): Promise<ProjectManagerModule> {
  if (!projectManagerModulePromise) {
    if (typeof __RHM_USE_LAZY_CHUNKS__ === 'boolean' && __RHM_USE_LAZY_CHUNKS__) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      projectManagerModulePromise = Promise.resolve(
        require('./project-manager.cjs') as ProjectManagerModule,
      );
    } else {
      projectManagerModulePromise = import('../project/project-manager');
    }
    projectManagerModulePromise.catch(() => {
      projectManagerModulePromise = undefined;
    });
  }
  return projectManagerModulePromise;
}
