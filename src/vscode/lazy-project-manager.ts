/**
 * Thin zero-dependency proxy that defers loading `dist/project-manager.cjs`
 * (and avoids startup `rm(cacheDir)` disk I/O) until a trusted workspace
 * actually enables project extensions.
 */

import * as path from 'node:path';
import { loadProjectManagerModule } from '../core/lazy-chunks';
import { canUseProjectExtensions } from '../core/security';
import type { ExportProjectHost } from '../export/html-exporter';
import type {
  ProjectManager,
  ProjectManagerOptions,
  WorkspaceProjectConfig,
  WorkspaceProjectState,
} from '../project/project-manager';

export interface ProjectManagerLike {
  getState(root: string): WorkspaceProjectState | undefined;
  listStates(): readonly WorkspaceProjectState[];
  getProjectHost(root: string): ExportProjectHost | undefined;
  loadWorkspace(config: WorkspaceProjectConfig): Promise<WorkspaceProjectState>;
  disable(root: string): Promise<WorkspaceProjectState>;
  dispose(): Promise<void>;
}

function makeInactiveSnapshot(
  root: string,
  isTrusted: boolean,
  enabled: boolean,
): WorkspaceProjectState {
  const resolvedRoot = path.resolve(root);
  const slashes = resolvedRoot.replaceAll('\\', '/').replace(/\/+$/, '');
  const normalizedRoot = /^[A-Za-z]:/.test(slashes)
    ? `${slashes[0].toLowerCase()}${slashes.slice(1)}`
    : slashes;
  return Object.freeze({
    root: resolvedRoot,
    normalizedRoot,
    status: isTrusted ? 'disabled' : 'blocked-untrusted',
    isTrusted,
    enabled,
    ...(!isTrusted ? { lastError: 'Project extensions are disabled in Restricted Mode.' } : {}),
    hasError: false,
    stalePreviousVersion: false,
    lastDiagnostics: Object.freeze([]),
    conflicts: Object.freeze([]),
  });
}

export class LazyProjectManager implements ProjectManagerLike {
  private readonly options: ProjectManagerOptions;
  private instance?: ProjectManager;
  private loading?: Promise<ProjectManager>;

  constructor(options: ProjectManagerOptions) {
    this.options = options;
  }

  get isLoaded(): boolean {
    return this.instance !== undefined;
  }

  private async ensureLoaded(): Promise<ProjectManager> {
    if (this.instance) return this.instance;
    if (!this.loading) {
      this.loading = loadProjectManagerModule().then((mod) => {
        const created = new mod.ProjectManager(this.options);
        this.instance = created;
        return created;
      });
      this.loading.catch(() => {
        this.loading = undefined;
      });
    }
    return this.loading;
  }

  getState(root: string): WorkspaceProjectState | undefined {
    return this.instance?.getState(root);
  }

  listStates(): readonly WorkspaceProjectState[] {
    return this.instance?.listStates() ?? Object.freeze([]);
  }

  getProjectHost(root: string): ExportProjectHost | undefined {
    return this.instance?.getProjectHost(root);
  }

  async loadWorkspace(config: WorkspaceProjectConfig): Promise<WorkspaceProjectState> {
    if (!this.instance && !this.loading && (!canUseProjectExtensions(config.isTrusted) || !config.enabled)) {
      return makeInactiveSnapshot(config.root, config.isTrusted, config.enabled);
    }
    const manager = await this.ensureLoaded();
    return manager.loadWorkspace(config);
  }

  async disable(root: string): Promise<WorkspaceProjectState> {
    if (!this.instance && !this.loading) {
      return makeInactiveSnapshot(root, true, false);
    }
    const manager = await this.ensureLoaded();
    return manager.disable(root);
  }

  async dispose(): Promise<void> {
    if (!this.instance && !this.loading) return;
    const manager = await this.ensureLoaded();
    await manager.dispose();
  }
}
