/**
 * Typed configuration reader with Workspace Trust enforcement for Rhemlet.
 */

import * as vscode from 'vscode';
import type {
  CompilerBackendPreference,
  PreviewColorScheme,
  PreviewLocale,
  WorkerRuntimeOptions,
} from '../core/protocol';
import {
  canUseCustomPdfExecutable,
  canUseProjectExtensions,
} from '../core/security';
import type { HtmlAssetMode, HtmlStateSource } from '../export/html-exporter';
import type { WorkspaceProjectConfig } from '../project/project-manager';

export type ColorSchemePreference = 'auto' | 'light' | 'dark';
export type LocalePreference = 'auto' | 'en' | 'zh';
export type PdfFormat = 'A4' | 'Letter';
export type ProjectDefaultPreset = 'default' | 'minimal' | 'none';

export interface ProjectExtensionsSettings {
  readonly enabled: boolean;
  readonly pluginDir: string;
  readonly themeDir: string;
  readonly extensionsEntry?: string;
  readonly defaultPreset: ProjectDefaultPreset;
  readonly blockedByTrust: boolean;
}

export interface RhemletConfig {
  readonly compilerBackend: CompilerBackendPreference;
  readonly colorSchemePreference: ColorSchemePreference;
  readonly colorScheme: PreviewColorScheme;
  readonly localePreference: LocalePreference;
  readonly locale: PreviewLocale;
  readonly syncScroll: boolean;
  readonly exportDefaultStateSource: HtmlStateSource;
  readonly exportAssets: HtmlAssetMode;
  readonly pdfFormat: PdfFormat;
  /** Always `undefined` in Restricted Mode (`!vscode.workspace.isTrusted`). */
  readonly pdfExecutablePath?: string;
  readonly pdfExecutableBlockedByTrust: boolean;
  readonly projectExtensions: ProjectExtensionsSettings;
  readonly isTrusted: boolean;
}

function normalizeBackend(value: unknown): CompilerBackendPreference {
  if (value === 'wasm' || value === 'js' || value === 'auto') {
    return value;
  }
  return 'auto';
}

function normalizeColorSchemePreference(value: unknown): ColorSchemePreference {
  if (value === 'light' || value === 'dark' || value === 'auto') {
    return value;
  }
  return 'auto';
}

function normalizeLocalePreference(value: unknown): LocalePreference {
  if (value === 'en' || value === 'zh' || value === 'auto') {
    return value;
  }
  return 'auto';
}

function normalizeStateSource(value: unknown): HtmlStateSource {
  return value === 'preview' ? 'preview' : 'initial';
}

function normalizeAssetMode(value: unknown): HtmlAssetMode {
  return value === 'omit' ? 'omit' : 'inline';
}

function normalizePdfFormat(value: unknown): PdfFormat {
  return value === 'Letter' ? 'Letter' : 'A4';
}

function normalizeDefaultPreset(value: unknown): ProjectDefaultPreset {
  if (value === 'minimal' || value === 'none' || value === 'default') {
    return value;
  }
  return 'default';
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveColorScheme(preference: ColorSchemePreference): PreviewColorScheme {
  if (preference === 'light' || preference === 'dark') {
    return preference;
  }
  const kind = vscode.window.activeColorTheme?.kind;
  if (
    kind === vscode.ColorThemeKind.Dark ||
    kind === vscode.ColorThemeKind.HighContrast
  ) {
    return 'dark';
  }
  return 'light';
}

export function resolveLocale(preference: LocalePreference): PreviewLocale {
  if (preference === 'en' || preference === 'zh') {
    return preference;
  }
  const envLang = (vscode.env?.language ?? 'en').toLowerCase();
  return envLang.startsWith('zh') ? 'zh' : 'en';
}

export function resolveWorkspaceRoot(uri: vscode.Uri): string | undefined {
  return vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
}

// A registered default is not an explicit choice. An explicitly configured
// Rhemlet value wins even when it equals the default, is false or is empty.
function hasUserValue<T>(cfg: vscode.WorkspaceConfiguration, key: string): boolean {
  const value = cfg.inspect<T>(key);
  return value !== undefined && [
    value.workspaceFolderLanguageValue, value.workspaceLanguageValue, value.globalLanguageValue,
    value.workspaceFolderValue, value.workspaceValue, value.globalValue,
  ].some((entry) => entry !== undefined);
}

export function affectsRhemletConfiguration(
  event: vscode.ConfigurationChangeEvent, key = '', scope?: vscode.Uri,
): boolean {
  const suffix = key ? `.${key}` : '';
  return event.affectsConfiguration('rhemlet' + suffix, scope) || event.affectsConfiguration('reactiveMd' + suffix, scope);
}

/**
 * Read `rhemlet.*` settings for `resource` while enforcing Workspace Trust
 * via `canUseProjectExtensions` and `canUseCustomPdfExecutable`.
 */
export function readRhemletConfig(resource?: vscode.Uri): RhemletConfig {
  const cfg = vscode.workspace.getConfiguration('rhemlet', resource);
  const legacy = vscode.workspace.getConfiguration('reactiveMd', resource);
  const getPreference = <T>(key: string, fallback: T): T => {
    // Editing and cursor motion both read settings. Most workspaces have no
    // legacy keys: avoid inspecting VS Code's configuration layers on that path.
    const old = legacy.get<T>(key);
    if (old !== undefined && !hasUserValue<T>(cfg, key) && hasUserValue<T>(legacy, key)) return old;
    return cfg.get<T>(key, fallback);
  };
  const isTrusted = vscode.workspace.isTrusted === true;

  const compilerBackend = normalizeBackend(getPreference<string>('compiler.backend', 'auto'));
  const colorSchemePreference = normalizeColorSchemePreference(
    getPreference<string>('preview.colorScheme', 'auto'),
  );
  const localePreference = normalizeLocalePreference(getPreference<string>('preview.locale', 'auto'));
  const syncScroll = getPreference<boolean>('preview.syncScroll', true) !== false;
  const exportDefaultStateSource = normalizeStateSource(
    getPreference<string>('export.defaultStateSource', 'initial'),
  );
  const exportAssets = normalizeAssetMode(getPreference<string>('export.assets', 'inline'));
  const pdfFormat = normalizePdfFormat(getPreference<string>('pdf.format', 'A4'));

  const rawPdfExecutable = nonEmptyTrimmed(cfg.get<string>('pdf.executablePath', ''));
  const pdfTrusted = canUseCustomPdfExecutable(isTrusted);
  const pdfExecutablePath = pdfTrusted ? rawPdfExecutable : undefined;
  const pdfExecutableBlockedByTrust = !pdfTrusted && rawPdfExecutable !== undefined;

  const rawProjectEnabled = cfg.get<boolean>('projectExtensions.enabled', false) === true;
  const rawPluginDir = nonEmptyTrimmed(cfg.get<string>('projectExtensions.pluginDir', 'plugin')) ?? 'plugin';
  const rawThemeDir = nonEmptyTrimmed(cfg.get<string>('projectExtensions.themeDir', 'theme')) ?? 'theme';
  const rawExtensionsEntry = nonEmptyTrimmed(cfg.get<string>('projectExtensions.extensionsEntry', ''));
  const defaultPreset = normalizeDefaultPreset(
    getPreference<string>('projectExtensions.defaultPreset', 'default'),
  );

  const projectTrusted = canUseProjectExtensions(isTrusted);
  const projectExtensions: ProjectExtensionsSettings = {
    enabled: projectTrusted && rawProjectEnabled,
    pluginDir: projectTrusted ? rawPluginDir : 'plugin',
    themeDir: projectTrusted ? rawThemeDir : 'theme',
    ...(projectTrusted && rawExtensionsEntry ? { extensionsEntry: rawExtensionsEntry } : {}),
    defaultPreset,
    blockedByTrust: !projectTrusted && rawProjectEnabled,
  };

  return {
    compilerBackend,
    colorSchemePreference,
    colorScheme: resolveColorScheme(colorSchemePreference),
    localePreference,
    locale: resolveLocale(localePreference),
    syncScroll,
    exportDefaultStateSource,
    exportAssets,
    pdfFormat,
    ...(pdfExecutablePath ? { pdfExecutablePath } : {}),
    pdfExecutableBlockedByTrust,
    projectExtensions,
    isTrusted,
  };
}

export function toWorkerRuntimeOptions(config: RhemletConfig): WorkerRuntimeOptions {
  return {
    backend: config.compilerBackend,
    locale: config.locale,
  };
}

export function buildWorkspaceProjectConfig(folder: vscode.WorkspaceFolder): WorkspaceProjectConfig {
  const cfg = readRhemletConfig(folder.uri);
  return {
    root: folder.uri.fsPath,
    isTrusted: cfg.isTrusted,
    enabled: cfg.projectExtensions.enabled,
    pluginDir: cfg.projectExtensions.pluginDir,
    themeDir: cfg.projectExtensions.themeDir,
    ...(cfg.projectExtensions.extensionsEntry
      ? { extensionsEntry: cfg.projectExtensions.extensionsEntry }
      : {}),
    defaultPreset: cfg.projectExtensions.defaultPreset,
  };
}
