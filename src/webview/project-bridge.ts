/**
 * Webview module bridge & V-Project host registration.
 *
 * Exposes the Webview's single React and ReactiveMD module instances on
 * `globalThis.__RMD_WEBVIEW_MODULES__` so V-Project `webviewBundle` scripts
 * built by `buildLocalProjectHost({ includeWebviewBundle: true })` share one
 * React instance and one ReactiveMD runtime without duplicating packages.
 */

import * as React from 'react';
import * as ReactDom from 'react-dom';
import * as ReactDomClient from 'react-dom/client';
import * as ReactJsxRuntime from 'react/jsx-runtime';
import * as ReactiveMd from 'reactive-md';
import * as ReactiveMdContracts from 'reactive-md/contracts';
import * as ReactiveMdPresetDefault from 'reactive-md/presets/default';
import * as ReactiveMdPresetMinimal from 'reactive-md/presets/minimal';
import * as ReactiveMdReact from 'reactive-md/react';
import * as ReactiveMdReactRuntime from 'reactive-md/react/runtime';
import * as ReactiveMdRuntime from 'reactive-md/runtime';
import * as ReactiveMdRuntimeBrowser from 'reactive-md/runtime/browser';
import * as ReactiveMdSdk from 'reactive-md/sdk';
import type { LocalReactConfig, LocalReactHost } from 'reactive-md/react';

export const REQUIRED_WEBVIEW_MODULE_KEYS = Object.freeze([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  'reactive-md',
  'reactive-md/react',
  'reactive-md/react/runtime',
  'reactive-md/sdk',
  'reactive-md/contracts',
  'reactive-md/presets/default',
  'reactive-md/presets/minimal',
  'reactive-md/runtime',
  'reactive-md/runtime/browser',
] as const);

export type WebviewModuleKey = (typeof REQUIRED_WEBVIEW_MODULE_KEYS)[number];
export type WebviewModuleRegistry = Readonly<Record<WebviewModuleKey, unknown>>;

export interface ProjectHostPayload {
  readonly host?: LocalReactHost;
  readonly config?: unknown;
  readonly reactConfig?: LocalReactConfig;
  readonly resources?: readonly unknown[];
  readonly css?: string;
  readonly notices?: unknown;
}

const PROJECT_CSS_ATTR = 'data-rmd-project-css';

declare global {
  // eslint-disable-next-line no-var
  var __RMD_WEBVIEW_MODULES__: Readonly<Record<string, unknown>> | undefined;
  // eslint-disable-next-line no-var
  var __RMD_PROJECT_HOST__: ProjectHostPayload | undefined;
  // eslint-disable-next-line no-var
  var __RMD_ON_PROJECT_HOST__: ((payload: ProjectHostPayload) => void) | undefined;
}

let cachedRegistry: WebviewModuleRegistry | undefined;

function buildWebviewModuleRegistry(): WebviewModuleRegistry {
  return Object.freeze({
    react: React,
    'react/jsx-runtime': ReactJsxRuntime,
    'react-dom': ReactDom,
    'react-dom/client': ReactDomClient,
    'reactive-md': ReactiveMd,
    'reactive-md/react': ReactiveMdReact,
    'reactive-md/react/runtime': ReactiveMdReactRuntime,
    'reactive-md/sdk': ReactiveMdSdk,
    'reactive-md/contracts': ReactiveMdContracts,
    'reactive-md/presets/default': ReactiveMdPresetDefault,
    'reactive-md/presets/minimal': ReactiveMdPresetMinimal,
    'reactive-md/runtime': ReactiveMdRuntime,
    'reactive-md/runtime/browser': ReactiveMdRuntimeBrowser,
  });
}

/**
 * Populate `globalThis.__RMD_WEBVIEW_MODULES__` idempotently before React mounts
 * or any V-Project `webviewBundle` executes.
 */
export function installWebviewModuleBridge(): WebviewModuleRegistry {
  if (!cachedRegistry) {
    cachedRegistry = buildWebviewModuleRegistry();
  }
  globalThis.__RMD_WEBVIEW_MODULES__ = cachedRegistry;
  return cachedRegistry;
}

export function isProjectHostPayload(value: unknown): value is ProjectHostPayload {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read the currently registered V-Project host payload, if a `<script nonce>`
 * bundle has set `globalThis.__RMD_PROJECT_HOST__`.
 */
export function getActiveProjectHost(): ProjectHostPayload | null {
  const candidate = globalThis.__RMD_PROJECT_HOST__;
  return isProjectHostPayload(candidate) ? candidate : null;
}

/**
 * Create, update, or remove the `<style data-rmd-project-css>` element that
 * carries V-Project host styles (including custom themes like `sci-fi`).
 */
export function applyProjectHostCss(
  css: string | undefined,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): void {
  if (!doc || !doc.head) return;
  const existing = doc.head.querySelector(`style[${PROJECT_CSS_ATTR}]`);
  if (typeof css !== 'string' || css.trim().length === 0) {
    existing?.remove();
    return;
  }
  if (existing) {
    if (existing.textContent !== css) {
      existing.textContent = css;
    }
    return;
  }
  const style = doc.createElement('style');
  style.setAttribute(PROJECT_CSS_ATTR, 'true');
  style.textContent = css;
  doc.head.appendChild(style);
}

/**
 * Read a human-readable notice summary when a project host carries a version or
 * compatibility notice array; returns `null` when there is nothing to surface.
 */
export function extractProjectHostWarning(payload: ProjectHostPayload | null): string | null {
  if (!payload || !payload.notices) return null;
  if (typeof payload.notices === 'string' && payload.notices.trim().length > 0) {
    return payload.notices.trim();
  }
  if (Array.isArray(payload.notices) && payload.notices.length > 0) {
    const messages = payload.notices
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (typeof item === 'object' && item !== null && 'message' in item) {
          const msg = (item as { message?: unknown }).message;
          return typeof msg === 'string' ? msg.trim() : '';
        }
        return '';
      })
      .filter((msg) => msg.length > 0);
    return messages.length > 0 ? messages.join(' · ') : null;
  }
  return null;
}

/**
 * Hook `globalThis.__RMD_ON_PROJECT_HOST__` and immediately read any already-
 * loaded `globalThis.__RMD_PROJECT_HOST__`. Automatically keeps the project
 * host `<style data-rmd-project-css>` tag synchronized.
 */
export function subscribeProjectHost(
  listener: (payload: ProjectHostPayload | null) => void,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): () => void {
  const previousHook = globalThis.__RMD_ON_PROJECT_HOST__;

  const handlePayload = (payload: ProjectHostPayload) => {
    if (isProjectHostPayload(payload)) {
      applyProjectHostCss(payload.css, doc);
      listener(payload);
    }
    if (typeof previousHook === 'function' && previousHook !== handlePayload) {
      previousHook(payload);
    }
  };

  globalThis.__RMD_ON_PROJECT_HOST__ = handlePayload;

  const current = getActiveProjectHost();
  if (current) {
    applyProjectHostCss(current.css, doc);
    listener(current);
  }

  return () => {
    if (globalThis.__RMD_ON_PROJECT_HOST__ === handlePayload) {
      globalThis.__RMD_ON_PROJECT_HOST__ = previousHook;
    }
  };
}
