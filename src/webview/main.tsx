/**
 * Rhemlet VS Code preview Webview entrypoint.
 *
 * Registers the shared React/Rhemlet module bridge before mounting so any
 * V-Project `webviewBundle` script loaded via `<script nonce>` reuses the exact
 * same module instances.
 */

import { installWebviewModuleBridge } from './project-bridge';

// Must run before React mounts or project host scripts initialize.
installWebviewModuleBridge();

import { StrictMode, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { LocalDocumentView, type LocalSourceTarget } from '@rhemlet/engine/react';
import {
  isHostToWebviewMessage,
  sameDocumentSession,
  type DocumentIdentity,
  type WebviewToHostMessage,
} from '../core/protocol';
import {
  PreviewController,
  clickedProseRange,
  createAssetResolvers,
  isAllowedLinkScheme,
  isSafeRelativeLink,
  revealSourceRange,
  type PreviewDiagnosticItem,
  type PreviewState,
} from './preview-controller';
import {
  applyProjectHostCss,
  extractProjectHostWarning,
  getActiveProjectHost,
  subscribeProjectHost,
  type ProjectHostPayload,
} from './project-bridge';

interface VsCodeWebviewApi<TState = unknown> {
  postMessage(message: WebviewToHostMessage): void;
  getState(): TState | undefined;
  setState(state: TState): void;
}

declare global {
  // eslint-disable-next-line no-var
  var acquireVsCodeApi: (<TState = unknown>() => VsCodeWebviewApi<TState>) | undefined;
}

function getVsCodeApi(): VsCodeWebviewApi | null {
  if (typeof globalThis.acquireVsCodeApi === 'function') {
    return globalThis.acquireVsCodeApi();
  }
  return null;
}

function DiagnosticList({
  diagnostics,
  doc,
  onNavigate,
}: {
  diagnostics: readonly PreviewDiagnosticItem[];
  doc: DocumentIdentity | null;
  onNavigate: (item: PreviewDiagnosticItem) => void;
}) {
  if (diagnostics.length === 0) return null;
  return (
    <ul className="rhm-vscode-diagnostics" role="list">
      {diagnostics.map((item, idx) => {
        const clickable = Boolean(item.range && doc);
        return (
          <li
            key={`${item.code}-${idx}-${item.range?.start ?? 'none'}`}
            className={`rhm-vscode-diagnostic rhm-vscode-diagnostic--${item.severity}`}
          >
            {clickable ? (
              <button
                type="button"
                className="rhm-vscode-diagnostic-button"
                onClick={() => onNavigate(item)}
              >
                <span className="rhm-vscode-diagnostic-code">{item.code}</span>
                <span className="rhm-vscode-diagnostic-message">{item.message}</span>
              </button>
            ) : (
              <div className="rhm-vscode-diagnostic-static">
                <span className="rhm-vscode-diagnostic-code">{item.code}</span>
                <span className="rhm-vscode-diagnostic-message">{item.message}</span>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function PreviewApp({ vscode }: { vscode: VsCodeWebviewApi | null }) {
  const controller = useMemo(() => new PreviewController(), []);
  const [state, setState] = useState<PreviewState>(() => controller.getState());
  const [projectHost, setProjectHost] = useState<ProjectHostPayload | null>(() =>
    getActiveProjectHost(),
  );
  const [projectScriptNotice, setProjectScriptNotice] = useState<string | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const contentClick = useRef<MouseEvent | null>(null);
  const readySentRef = useRef(false);

  const postToHost = useMemo(
    () => (message: WebviewToHostMessage) => {
      vscode?.postMessage(message);
    },
    [vscode],
  );

  // Subscribe to PreviewController state updates.
  useEffect(() => {
    const unsubscribe = controller.subscribe(() => {
      setState(controller.getState());
    });
    return () => {
      unsubscribe();
      controller.dispose();
    };
  }, [controller]);

  // Hook V-Project host bundle updates & CSS injection.
  useEffect(() => {
    return subscribeProjectHost((payload) => {
      setProjectHost(payload);
      setProjectScriptNotice(extractProjectHostWarning(payload));
    });
  }, []);

  // Register message listener and notify host that Webview is ready.
  useEffect(() => {
    const handleMessage = (event: MessageEvent<unknown>) => {
      if (!isHostToWebviewMessage(event.data)) {
        return;
      }
      const message = event.data;
      switch (message.type) {
        case 'renderSnapshot':
          controller.applyRenderSnapshot(message);
          break;
        case 'requestStateSnapshot': {
          const snapshot = controller.captureStateSnapshot(message);
          if (snapshot) {
            postToHost(snapshot);
          }
          break;
        }
        case 'revealSourceRange': {
          const current = controller.getState();
          if (current.doc && sameDocumentSession(current.doc, message.doc)) {
            revealSourceRange(contentRef.current, message.range, current.document?.source ?? '');
          }
          break;
        }
        case 'themeChanged':
          controller.setColorScheme(message.colorScheme);
          break;
        case 'projectHostScript': {
          if (message.styles !== undefined) {
            applyProjectHostCss(message.styles);
          }
          const latestHost = getActiveProjectHost();
          if (latestHost) {
            setProjectHost(latestHost);
            setProjectScriptNotice(extractProjectHostWarning(latestHost));
          } else if (message.code) {
            setProjectScriptNotice(
              'Project extension script requires reload through a CSP-approved script tag.',
            );
          }
          break;
        }
        case 'error':
          controller.setHostError(message.error, message.doc);
          break;
        case 'applyDocumentPatch':
          // Full compiled snapshots drive preview updates via `renderSnapshot`.
          break;
      }
    };

    window.addEventListener('message', handleMessage);
    if (!readySentRef.current) {
      readySentRef.current = true;
      postToHost({ type: 'ready', protocolVersion: 1 });
    }
    return () => {
      window.removeEventListener('message', handleMessage);
    };
  }, [controller, postToHost]);

  const assetResolvers = useMemo(
    () => createAssetResolvers(state.assetUris, { maxParentDepth: state.maxParentDepth }),
    [state.assetUris, state.maxParentDepth],
  );

  const handleContentClick = useMemo(
    () => (event: ReactMouseEvent<HTMLElement>) => {
      contentClick.current = null;
      if (event.defaultPrevented || event.button !== 0) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest('a[href]');
      if (!anchor) return;
      const rawHref = anchor.getAttribute('href')?.trim();
      if (!rawHref || rawHref.startsWith('#') || isAllowedLinkScheme(rawHref)) {
        return;
      }
      event.preventDefault();
      const current = controller.getState();
      if (!current.doc || !isSafeRelativeLink(rawHref, current.maxParentDepth)) {
        return;
      }
      postToHost({
        type: 'openRelativeLink',
        doc: current.doc,
        href: rawHref,
      });
    },
    [controller, postToHost],
  );

  const handleSourceNavigate = useMemo(
    () => (target: LocalSourceTarget) => {
      const current = controller.getState();
      if (!current.doc) return;
      const line = target.nodeType === 'paragraph' && contentClick.current && current.document
        ? clickedProseRange(contentClick.current, current.document.source)
        : undefined;
      postToHost({
        type: 'sourceNavigate',
        doc: current.doc,
        range: line ?? target.range,
      });
    },
    [controller, postToHost],
  );

  const handleDiagnosticNavigate = (item: PreviewDiagnosticItem) => {
    const activeDoc = controller.getState().doc;
    if (!activeDoc || !item.range) return;
    postToHost({
      type: 'sourceNavigate',
      doc: activeDoc,
      range: item.range,
    });
  };

  const hasRenderable = state.document !== null && state.runtime !== null;
  const activeReactConfig = projectHost?.reactConfig;
  const showStaleBanner = state.renderState === 'stale-previous' && hasRenderable;
  const showRecoveredBanner = state.renderState === 'recovered' && hasRenderable;
  const showHostNotice = projectScriptNotice !== null;

  return (
    <div
      className="rhm-vscode-root"
      data-rhm-color-scheme={state.colorScheme}
      data-rhm-render-state={state.renderState}
    >
      {(showStaleBanner || showRecoveredBanner || showHostNotice) && (
        <aside className="rhm-vscode-banner-stack" aria-live="polite">
          {showRecoveredBanner && (
            <div className="rhm-vscode-banner rhm-vscode-banner--recovered" role="status">
              <div className="rhm-vscode-banner-title">
                {state.locale === 'zh'
                  ? '恢复预览 — 源文件包含错误'
                  : 'Recovered preview — source contains errors'}
              </div>
              <DiagnosticList
                diagnostics={state.diagnostics}
                doc={state.doc}
                onNavigate={handleDiagnosticNavigate}
              />
            </div>
          )}
          {showStaleBanner && (
            <div className="rhm-vscode-banner rhm-vscode-banner--stale" role="status">
              <div className="rhm-vscode-banner-title">
                {state.locale === 'zh'
                  ? '正在显示上次有效预览 — 源文件包含错误'
                  : 'Showing last valid preview — source contains errors'}
              </div>
              <DiagnosticList
                diagnostics={state.diagnostics}
                doc={state.doc}
                onNavigate={handleDiagnosticNavigate}
              />
            </div>
          )}
          {showHostNotice && (
            <div className="rhm-vscode-banner rhm-vscode-banner--notice" role="status">
              {projectScriptNotice}
            </div>
          )}
        </aside>
      )}

      {state.hostError && !hasRenderable && (
        <main className="rhm-vscode-state-card rhm-vscode-state-card--error" role="alert">
          <h2 className="rhm-vscode-state-title">
            {state.locale === 'zh' ? '预览加载失败' : 'Preview unavailable'}
          </h2>
          <p className="rhm-vscode-state-message">{state.hostError.message}</p>
          <DiagnosticList
            diagnostics={state.diagnostics}
            doc={state.doc}
            onNavigate={handleDiagnosticNavigate}
          />
        </main>
      )}

      {!hasRenderable && !state.hostError && state.doc === null && (
        <main className="rhm-vscode-state-card rhm-vscode-state-card--loading" role="status">
          <div className="rhm-vscode-loading-spinner" aria-hidden="true" />
          <p className="rhm-vscode-state-message">Loading Rhemlet preview...</p>
        </main>
      )}

      {!hasRenderable && !state.hostError && state.doc !== null && (
        <main className="rhm-vscode-state-card rhm-vscode-state-card--error" role="alert">
          <h2 className="rhm-vscode-state-title">
            {state.locale === 'zh' ? '无法编译文档' : 'Unable to compile document'}
          </h2>
          <p className="rhm-vscode-state-message">
            {state.locale === 'zh'
              ? '请修复以下诊断问题以显示预览。'
              : 'Fix the diagnostics below to render the preview.'}
          </p>
          <DiagnosticList
            diagnostics={state.diagnostics}
            doc={state.doc}
            onNavigate={handleDiagnosticNavigate}
          />
        </main>
      )}

      {hasRenderable && state.document && state.runtime && (
        <main
          className="rhm-vscode-content"
          ref={contentRef}
          onClickCapture={event => { contentClick.current = event.nativeEvent; }}
          onClick={handleContentClick}
        >
          <LocalDocumentView
            key={state.runtimeGeneration}
            document={state.document}
            runtime={state.runtime}
            mode="interactive"
            colorScheme={state.colorScheme}
            locale={state.locale}
            stableComponentKeys={true}
            recoverRenderErrors={true}
            urlPolicy={assetResolvers.urlPolicy}
            imageResolver={assetResolvers.imageResolver}
            inlineImageBlobs
            onSourceNavigate={handleSourceNavigate}
            {...(activeReactConfig ? { reactConfig: activeReactConfig } : {})}
          />
        </main>
      )}
    </div>
  );
}

const container = document.getElementById('root') ?? document.body.firstElementChild;
if (container) {
  const vscode = getVsCodeApi();
  const root = createRoot(container);
  root.render(
    <StrictMode>
      <PreviewApp vscode={vscode} />
    </StrictMode>,
  );
}
