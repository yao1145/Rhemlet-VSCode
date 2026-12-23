/**
 * Workspace-scoped V-Project custom component & theme manager.
 *
 * Strictly enforces Workspace Trust (`canUseProjectExtensions`) and explicit
 * per-workspace opt-in (`enabled === true`). Maintains multi-root isolation,
 * writes CSP-friendly content-addressed webview scripts into an extension-owned
 * cache directory, extracts per-component capability reports, and retains the
 * last-known-good build on reload failures or conflicts.
 *
 * Node-only module.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Diagnostic, LocalCompileOptions } from 'reactive-md';
import {
  buildLocalProjectHost,
  discoverLocalProjectExtensions,
  LocalBuildError,
  type LocalProjectDiscovery,
  type LocalProjectHostBuild,
  type LocalStandaloneBuild,
  type LocalViteApi,
  type LocalViteSource,
} from 'reactive-md/build';
import type { LocalComponentCapabilities } from 'reactive-md/sdk';
import type { LocalReactHost } from 'reactive-md/react';
import { canUseProjectExtensions } from '../core/security';
import { writeFileAtomically, type ExportProjectHost } from '../export/html-exporter';

export interface WorkspaceProjectConfig {
  readonly root: string;
  readonly isTrusted: boolean;
  readonly enabled: boolean;
  readonly pluginDir?: string;
  readonly themeDir?: string;
  readonly extensionsEntry?: string;
  readonly defaultPreset?: 'default' | 'minimal' | 'none';
  readonly vite?: LocalViteSource;
}

export interface ProjectComponentCapabilitySummary {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly capabilities: LocalComponentCapabilities;
}

export interface ProjectThemeSummary {
  readonly id: string;
  readonly name: string;
  readonly version: string;
}

export interface ProjectCapabilityReport {
  readonly components: readonly ProjectComponentCapabilitySummary[];
  readonly themes: readonly ProjectThemeSummary[];
  readonly standaloneAvailable: boolean;
  readonly standaloneDiagnostics: readonly Diagnostic[];
}

export interface ProjectConflictEntry {
  readonly kind: 'component-id' | 'component-tag' | 'theme-id' | 'theme-name' | 'unknown';
  readonly identifier: string;
  readonly message: string;
}

export interface ActiveProjectBuildState {
  readonly mode: 'directories' | 'manual';
  readonly projectRoot: string;
  readonly configKey: string;
  readonly host: LocalReactHost;
  readonly discovery?: LocalProjectDiscovery;
  readonly watchFiles: readonly string[];
  readonly webviewScriptPath?: string;
  readonly webviewBundleHash?: string;
  readonly standaloneBundle?: LocalStandaloneBuild;
  readonly standaloneDiagnostics: readonly Diagnostic[];
  readonly capabilities: ProjectCapabilityReport;
  readonly builtAt: number;
}

export interface WorkspaceProjectState {
  readonly root: string;
  readonly normalizedRoot: string;
  readonly status: 'disabled' | 'blocked-untrusted' | 'active' | 'error';
  readonly isTrusted: boolean;
  readonly enabled: boolean;
  readonly active?: ActiveProjectBuildState;
  readonly hasError: boolean;
  readonly stalePreviousVersion: boolean;
  readonly lastError?: string;
  readonly lastDiagnostics: readonly Diagnostic[];
  readonly conflicts: readonly ProjectConflictEntry[];
}

export type ProjectStateListener = (state: WorkspaceProjectState) => void;

export interface ProjectManagerOptions {
  /** Extension-managed cache directory; `projectRoot` is never modified. */
  readonly cacheDir: string;
}

function normalizeRootKey(root: string): string {
  const abs = path.resolve(root);
  let canonical = abs;
  try {
    canonical = fs.realpathSync(abs);
  } catch {
    // Keep resolved absolute path if directory does not exist yet.
  }
  const slashes = canonical.replaceAll('\\', '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(slashes) ? `${slashes[0].toLowerCase()}${slashes.slice(1)}` : slashes;
}

function hashKey(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 16);
}

function mapDefaultPreset(
  preset: WorkspaceProjectConfig['defaultPreset'],
): boolean | 'minimal' | undefined {
  if (preset === 'none') return false;
  if (preset === 'minimal') return 'minimal';
  if (preset === 'default') return true;
  return undefined;
}

function extractConflicts(message: string, diagnostics: readonly Diagnostic[]): ProjectConflictEntry[] {
  const conflicts: ProjectConflictEntry[] = [];
  const texts = [message, ...diagnostics.map((d) => d.message)];
  const seen = new Set<string>();

  const patterns: ReadonlyArray<{ kind: ProjectConflictEntry['kind']; re: RegExp }> = [
    { kind: 'component-id', re: /component id\s+"([^"]+)"/gi },
    { kind: 'component-tag', re: /component tag\s+<([^>]+)>/gi },
    { kind: 'theme-id', re: /theme id\s+"([^"]+)"/gi },
    { kind: 'theme-name', re: /theme name\s+"([^"]+)"/gi },
  ];

  for (const text of texts) {
    if (!/declared by|conflict|duplicate|already/i.test(text)) continue;
    for (const { kind, re } of patterns) {
      re.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(text)) !== null) {
        const identifier = match[1];
        const dedup = `${kind}:${identifier}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        conflicts.push({ kind, identifier, message: text });
      }
    }
  }

  return Object.freeze(conflicts) as ProjectConflictEntry[];
}

function buildCapabilityReport(build: LocalProjectHostBuild): ProjectCapabilityReport {
  const components: ProjectComponentCapabilitySummary[] = build.host.config.registry.map(
    (def) =>
      Object.freeze({
        id: def.id,
        name: def.name,
        version: def.version,
        capabilities: Object.freeze({ ...def.capabilities }),
      }),
  );

  const themes: ProjectThemeSummary[] = build.host.config.themes.map((theme) =>
    Object.freeze({
      id: theme.id,
      name: theme.name,
      version: theme.version,
    }),
  );

  const standaloneDiagnostics = Object.freeze([...(build.standaloneDiagnostics ?? [])]);

  return Object.freeze({
    components: Object.freeze(components),
    themes: Object.freeze(themes),
    standaloneAvailable: Boolean(build.standaloneBundle),
    standaloneDiagnostics,
  });
}

function extractViteBuildFacade(mod: unknown): LocalViteApi | undefined {
  if (!mod || typeof mod !== 'object') return undefined;
  const candidate = mod as {
    readonly build?: unknown;
    readonly default?: { readonly build?: unknown };
  };
  if (typeof candidate.build === 'function') {
    return { build: candidate.build.bind(candidate) as LocalViteApi['build'] };
  }
  if (candidate.default && typeof candidate.default.build === 'function') {
    return { build: candidate.default.build.bind(candidate.default) as LocalViteApi['build'] };
  }
  return undefined;
}

function locateViteFromWorkspace(projectRoot: string): string | undefined {
  let current = path.resolve(projectRoot);
  while (true) {
    try {
      const req = createRequire(path.join(current, 'package.json'));
      return req.resolve('vite');
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

/**
 * Resolve Vite starting from `projectRoot/package.json` and walking up parent
 * directories to the filesystem root. Returns `undefined` if Vite cannot be
 * located or does not expose a `build` function.
 */
export async function resolveTrustedProjectVite(
  projectRoot: string,
): Promise<LocalViteApi | undefined> {
  const resolved = locateViteFromWorkspace(projectRoot);
  if (!resolved) return undefined;
  try {
    const mod = await import(pathToFileURL(resolved).href);
    return extractViteBuildFacade(mod);
  } catch {
    return undefined;
  }
}

export class ProjectManager {
  private readonly cacheBaseDir: string;
  private readonly states = new Map<string, WorkspaceProjectState>();
  private readonly generations = new Map<string, number>();
  private readonly listeners = new Set<ProjectStateListener>();

  constructor(options: ProjectManagerOptions) {
    this.cacheBaseDir = path.resolve(options.cacheDir);
  }

  private nextGeneration(normalizedRoot: string): number {
    const next = (this.generations.get(normalizedRoot) ?? 0) + 1;
    this.generations.set(normalizedRoot, next);
    return next;
  }

  private isLatestGeneration(normalizedRoot: string, gen: number): boolean {
    return this.generations.get(normalizedRoot) === gen;
  }

  private currentOrDisabledSnapshot(
    normalizedRoot: string,
    root: string,
    config?: WorkspaceProjectConfig,
  ): WorkspaceProjectState {
    return (
      this.states.get(normalizedRoot) ??
      Object.freeze({
        root: path.resolve(root),
        normalizedRoot,
        status: 'disabled',
        isTrusted: config?.isTrusted ?? true,
        enabled: config?.enabled ?? false,
        hasError: false,
        stalePreviousVersion: false,
        lastDiagnostics: Object.freeze([]),
        conflicts: Object.freeze([]),
      })
    );
  }

  onDidChange(listener: ProjectStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(state: WorkspaceProjectState): void {
    this.states.set(state.normalizedRoot, state);
    for (const listener of this.listeners) {
      listener(state);
    }
  }

  private rootCacheDir(normalizedRoot: string): string {
    return path.join(this.cacheBaseDir, hashKey(normalizedRoot));
  }

  private async cleanupRootCache(normalizedRoot: string): Promise<void> {
    const dir = this.rootCacheDir(normalizedRoot);
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }

  private async pruneOldWebviewScripts(cacheDir: string, keepFile: string): Promise<void> {
    try {
      const entries = await readdir(cacheDir);
      for (const entry of entries) {
        if (entry.startsWith('project-host-') && entry.endsWith('.js') && entry !== keepFile) {
          await rm(path.join(cacheDir, entry), { force: true });
        }
      }
    } catch {
      // Best-effort pruning.
    }
  }

  getState(root: string): WorkspaceProjectState | undefined {
    return this.states.get(normalizeRootKey(root));
  }

  listStates(): readonly WorkspaceProjectState[] {
    return Object.freeze([...this.states.values()]);
  }

  getProjectHost(root: string): ExportProjectHost | undefined {
    const active = this.getState(root)?.active;
    if (!active) return undefined;
    return {
      host: active.host,
      ...(active.standaloneBundle ? { standaloneBundle: active.standaloneBundle } : {}),
      css: active.standaloneBundle?.css ?? active.host.css,
      notices: active.standaloneBundle?.notices ?? undefined,
    };
  }

  getCompileOptions(root: string): Pick<LocalCompileOptions, 'config'> | undefined {
    const active = this.getState(root)?.active;
    if (!active) return undefined;
    return { config: active.host.config };
  }

  /**
   * Load or reload project extensions for a single workspace root.
   *
   * - Refuses to discover, build, or execute workspace code when
   *   `isTrusted !== true` or `enabled !== true`.
   * - Retains any previous last-known-good build when a reload fails.
   */
  async loadWorkspace(config: WorkspaceProjectConfig): Promise<WorkspaceProjectState> {
    const normalizedRoot = normalizeRootKey(config.root);
    const gen = this.nextGeneration(normalizedRoot);
    const previous = this.states.get(normalizedRoot);

    if (!canUseProjectExtensions(config.isTrusted)) {
      await this.cleanupRootCache(normalizedRoot);
      if (!this.isLatestGeneration(normalizedRoot, gen)) {
        return this.currentOrDisabledSnapshot(normalizedRoot, config.root, config);
      }
      const blocked: WorkspaceProjectState = Object.freeze({
        root: path.resolve(config.root),
        normalizedRoot,
        status: 'blocked-untrusted',
        isTrusted: false,
        enabled: config.enabled,
        hasError: false,
        stalePreviousVersion: false,
        lastError: 'Project extensions are disabled in Restricted Mode. Trust this workspace to enable them.',
        lastDiagnostics: Object.freeze([]),
        conflicts: Object.freeze([]),
      });
      this.emit(blocked);
      return blocked;
    }

    if (config.enabled !== true) {
      await this.cleanupRootCache(normalizedRoot);
      if (!this.isLatestGeneration(normalizedRoot, gen)) {
        return this.currentOrDisabledSnapshot(normalizedRoot, config.root, config);
      }
      const disabled: WorkspaceProjectState = Object.freeze({
        root: path.resolve(config.root),
        normalizedRoot,
        status: 'disabled',
        isTrusted: true,
        enabled: false,
        hasError: false,
        stalePreviousVersion: false,
        lastDiagnostics: Object.freeze([]),
        conflicts: Object.freeze([]),
      });
      this.emit(disabled);
      return disabled;
    }

    const cacheDir = this.rootCacheDir(normalizedRoot);
    await mkdir(cacheDir, { recursive: true });
    if (!this.isLatestGeneration(normalizedRoot, gen)) {
      return this.currentOrDisabledSnapshot(normalizedRoot, config.root, config);
    }

    try {
      let vite: LocalViteSource | undefined = config.vite;
      if (!vite) {
        vite = await resolveTrustedProjectVite(config.root);
        if (!this.isLatestGeneration(normalizedRoot, gen)) {
          return this.currentOrDisabledSnapshot(normalizedRoot, config.root, config);
        }
      }
      if (!vite) {
        try {
          const runtimeVite = await import('vite');
          vite = extractViteBuildFacade(runtimeVite);
        } catch {
          vite = undefined;
        }
        if (!this.isLatestGeneration(normalizedRoot, gen)) {
          return this.currentOrDisabledSnapshot(normalizedRoot, config.root, config);
        }
      }
      if (!vite) {
        throw new Error(
          `Vite could not be resolved for workspace "${path.resolve(config.root)}". Install Vite in your project workspace (npm install -D vite) and reload project extensions.`,
        );
      }

      const hasManualEntry =
        typeof config.extensionsEntry === 'string' && config.extensionsEntry.trim().length > 0;

      let discovery: LocalProjectDiscovery | undefined;
      let built: LocalProjectHostBuild;

      if (hasManualEntry) {
        built = await buildLocalProjectHost({
          projectRoot: config.root,
          extensions: config.extensionsEntry!.trim(),
          cacheDir,
          includeWebviewBundle: true,
          includeStandaloneBundle: true,
          vite,
        });
        if (!this.isLatestGeneration(normalizedRoot, gen)) {
          return this.currentOrDisabledSnapshot(normalizedRoot, config.root, config);
        }
      } else {
        const pluginDir = config.pluginDir?.trim() || 'plugin';
        const themeDir = config.themeDir?.trim() || 'theme';
        const defaultPreset = mapDefaultPreset(config.defaultPreset);

        discovery = await discoverLocalProjectExtensions(config.root, {
          pluginDir,
          themeDir,
        });
        if (!this.isLatestGeneration(normalizedRoot, gen)) {
          return this.currentOrDisabledSnapshot(normalizedRoot, config.root, config);
        }

        built = await buildLocalProjectHost({
          projectRoot: config.root,
          pluginDir,
          themeDir,
          ...(defaultPreset !== undefined ? { defaultPreset } : {}),
          cacheDir,
          includeWebviewBundle: true,
          includeStandaloneBundle: true,
          vite,
        });
        if (!this.isLatestGeneration(normalizedRoot, gen)) {
          return this.currentOrDisabledSnapshot(normalizedRoot, config.root, config);
        }
      }

      let webviewScriptPath: string | undefined;
      let webviewBundleHash: string | undefined;
      if (built.webviewBundle !== undefined) {
        webviewBundleHash = hashKey(built.webviewBundle);
        const fileName = `project-host-${webviewBundleHash}.js`;
        webviewScriptPath = path.join(cacheDir, fileName);
        await writeFileAtomically(webviewScriptPath, built.webviewBundle);
        if (!this.isLatestGeneration(normalizedRoot, gen)) {
          const activePath = this.states.get(normalizedRoot)?.active?.webviewScriptPath;
          if (activePath !== webviewScriptPath) {
            await rm(webviewScriptPath, { force: true }).catch(() => undefined);
          }
          return this.currentOrDisabledSnapshot(normalizedRoot, config.root, config);
        }
        await this.pruneOldWebviewScripts(cacheDir, fileName);
        if (!this.isLatestGeneration(normalizedRoot, gen)) {
          return this.currentOrDisabledSnapshot(normalizedRoot, config.root, config);
        }
      }

      const capabilities = buildCapabilityReport(built);

      const active: ActiveProjectBuildState = Object.freeze({
        mode: built.mode,
        projectRoot: built.projectRoot,
        configKey: built.host.config.key,
        host: built.host,
        ...(built.discovery ?? discovery ? { discovery: built.discovery ?? discovery } : {}),
        watchFiles: built.watchFiles,
        ...(webviewScriptPath ? { webviewScriptPath } : {}),
        ...(webviewBundleHash ? { webviewBundleHash } : {}),
        ...(built.standaloneBundle ? { standaloneBundle: built.standaloneBundle } : {}),
        standaloneDiagnostics: capabilities.standaloneDiagnostics,
        capabilities,
        builtAt: Date.now(),
      });

      const next: WorkspaceProjectState = Object.freeze({
        root: path.resolve(config.root),
        normalizedRoot,
        status: 'active',
        isTrusted: true,
        enabled: true,
        active,
        hasError: false,
        stalePreviousVersion: false,
        lastDiagnostics: capabilities.standaloneDiagnostics,
        conflicts: Object.freeze([]),
      });
      this.emit(next);
      return next;
    } catch (error) {
      if (!this.isLatestGeneration(normalizedRoot, gen)) {
        return this.currentOrDisabledSnapshot(normalizedRoot, config.root, config);
      }
      const diagnostics: readonly Diagnostic[] =
        error instanceof LocalBuildError ? Object.freeze([...error.diagnostics]) : Object.freeze([]);
      const message = error instanceof Error ? error.message : String(error);
      const conflicts = extractConflicts(message, diagnostics);
      const previousActive = previous?.active;

      const failed: WorkspaceProjectState = Object.freeze({
        root: path.resolve(config.root),
        normalizedRoot,
        status: previousActive ? 'active' : 'error',
        isTrusted: true,
        enabled: true,
        ...(previousActive ? { active: previousActive } : {}),
        hasError: true,
        stalePreviousVersion: Boolean(previousActive),
        lastError: message,
        lastDiagnostics: diagnostics,
        conflicts,
      });
      this.emit(failed);
      return failed;
    }
  }

  /**
   * Disable project extensions for a workspace root and delete its cached scripts.
   */
  async disable(root: string): Promise<WorkspaceProjectState> {
    const normalizedRoot = normalizeRootKey(root);
    const gen = this.nextGeneration(normalizedRoot);
    const previous = this.states.get(normalizedRoot);
    await this.cleanupRootCache(normalizedRoot);
    if (!this.isLatestGeneration(normalizedRoot, gen)) {
      return this.currentOrDisabledSnapshot(normalizedRoot, root);
    }
    const disabled: WorkspaceProjectState = Object.freeze({
      root: path.resolve(root),
      normalizedRoot,
      status: 'disabled',
      isTrusted: previous?.isTrusted ?? true,
      enabled: false,
      hasError: false,
      stalePreviousVersion: false,
      lastDiagnostics: Object.freeze([]),
      conflicts: Object.freeze([]),
    });
    this.emit(disabled);
    return disabled;
  }

  /**
   * Clear all workspace states, remove cached script directories, and drop listeners.
   */
  async dispose(): Promise<void> {
    const roots = new Set([...this.states.keys(), ...this.generations.keys()]);
    for (const normalizedRoot of roots) {
      this.nextGeneration(normalizedRoot);
    }
    this.states.clear();
    await Promise.all([...roots].map((normalizedRoot) => this.cleanupRootCache(normalizedRoot)));
    this.listeners.clear();
  }
}
