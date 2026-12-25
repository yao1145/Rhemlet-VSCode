/**
 * Direct VS Code language providers for `reactive-md` documents (supporting
 * both `file` and `untitled` schemes) backed by `ReactiveMdLanguageService`.
 */

import * as vscode from 'vscode';
import type { AuthorCompletionWithFunctions } from 'reactive-md/authoring';
import type { UnifiedDiagnostic } from '../core/diagnostics';
import type { SourceRange } from '../core/position';
import type { ReactiveMdLanguageService } from '../service/language-service';
import { readReactiveMdConfig, resolveWorkspaceRoot, toWorkerRuntimeOptions } from './config';

export const REACTIVE_MD_LANGUAGE_ID = 'reactive-md';
export const REACTIVE_MD_CUSTOM_EDITOR_VIEW_TYPE = 'reactiveMd.editor';

export const REACTIVE_MD_SELECTOR: vscode.DocumentSelector = [
  { language: REACTIVE_MD_LANGUAGE_ID },
];

export function isReactiveMdDocument(doc: vscode.TextDocument | undefined): doc is vscode.TextDocument {
  return doc !== undefined && doc.languageId === REACTIVE_MD_LANGUAGE_ID;
}

export function sourceRangeToVsCodeRange(
  document: vscode.TextDocument,
  range: SourceRange,
): vscode.Range {
  const textLength = document.getText().length;
  const startOffset = Math.max(0, Math.min(Math.trunc(range.start), textLength));
  const rawEnd = Math.max(0, Math.min(Math.trunc(range.end), textLength));
  const endOffset = rawEnd < startOffset ? startOffset : rawEnd;
  return new vscode.Range(document.positionAt(startOffset), document.positionAt(endOffset));
}

function escapeSnippetText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\$/g, '\\$').replace(/}/g, '\\}');
}

function mapCompletionKind(kind: AuthorCompletionWithFunctions['kind']): vscode.CompletionItemKind {
  switch (kind) {
    case 'tag':
      return vscode.CompletionItemKind.Keyword;
    case 'attribute':
      return vscode.CompletionItemKind.Property;
    case 'binding':
      return vscode.CompletionItemKind.Variable;
    case 'value':
      return vscode.CompletionItemKind.Value;
    case 'function':
      return vscode.CompletionItemKind.Function;
  }
}

function mapSymbolKind(kind: 'binding' | 'macro' | 'function' | 'heading'): vscode.SymbolKind {
  switch (kind) {
    case 'heading':
      return vscode.SymbolKind.String;
    case 'macro':
      return vscode.SymbolKind.Struct;
    case 'function':
      return vscode.SymbolKind.Function;
    case 'binding':
      return vscode.SymbolKind.Variable;
  }
}

/**
 * Sync normalized ReactiveMD diagnostics into a VS Code DiagnosticCollection
 * using exact UTF-16 offset mapping and macro related-range chains.
 */
export function syncDiagnostics(
  collection: vscode.DiagnosticCollection,
  document: vscode.TextDocument,
  diagnostics: readonly UnifiedDiagnostic[],
): void {
  if (diagnostics.length === 0) {
    collection.set(document.uri, []);
    return;
  }

  const mapped = diagnostics.map((diag) => {
    const severity =
      diag.severity === 'error'
        ? vscode.DiagnosticSeverity.Error
        : vscode.DiagnosticSeverity.Warning;
    const item = new vscode.Diagnostic(
      sourceRangeToVsCodeRange(document, diag.range),
      diag.message,
      severity,
    );
    item.source = 'ReactiveMD';
    item.code = diag.code;

    if (diag.relatedInformation.length > 0) {
      item.relatedInformation = diag.relatedInformation.map(
        (info) =>
          new vscode.DiagnosticRelatedInformation(
            new vscode.Location(document.uri, sourceRangeToVsCodeRange(document, info.range)),
            info.message,
          ),
      );
    }
    return item;
  });

  collection.set(document.uri, mapped);
}

export function clearDiagnostics(
  collection: vscode.DiagnosticCollection,
  uri: vscode.Uri,
): void {
  collection.delete(uri);
}

export function createCompletionProvider(
  languageService: ReactiveMdLanguageService,
): vscode.CompletionItemProvider {
  return {
    async provideCompletionItems(document, position, token) {
      const cfg = readReactiveMdConfig(document.uri);
      const workspaceRoot = resolveWorkspaceRoot(document.uri);
      const offset = document.offsetAt(position);
      const items = await languageService.getCompletions(
        document.uri.toString(),
        document.getText(),
        document.version,
        offset,
        workspaceRoot,
        toWorkerRuntimeOptions(cfg),
      );
      if (token.isCancellationRequested) return undefined;

      return items.map((entry) => {
        const item = new vscode.CompletionItem(entry.label, mapCompletionKind(entry.kind));
        item.range = sourceRangeToVsCodeRange(document, entry.range);
        if (entry.detail) {
          item.detail = entry.detail;
        }
        if (
          entry.cursorOffset !== undefined &&
          Number.isFinite(entry.cursorOffset) &&
          entry.cursorOffset >= 0 &&
          entry.cursorOffset <= entry.insertText.length
        ) {
          const split = Math.trunc(entry.cursorOffset);
          const before = escapeSnippetText(entry.insertText.slice(0, split));
          const after = escapeSnippetText(entry.insertText.slice(split));
          item.insertText = new vscode.SnippetString(`${before}$0${after}`);
        } else {
          item.insertText = entry.insertText;
        }
        return item;
      });
    },
  };
}

export function createHoverProvider(
  languageService: ReactiveMdLanguageService,
): vscode.HoverProvider {
  return {
    provideHover(document, position) {
      const cfg = readReactiveMdConfig(document.uri);
      const hover = languageService.getHover(
        document.uri.toString(),
        document.offsetAt(position),
        cfg.locale,
      );
      if (!hover) return undefined;

      const md = new vscode.MarkdownString();
      if (hover.kind === 'function' || hover.kind === 'macro' || hover.kind === 'binding') {
        md.appendCodeblock(hover.contents, 'text');
        if (hover.detail) {
          md.appendMarkdown(`\n\n*${hover.detail}*`);
        }
      } else {
        const heading = hover.title ? `**${hover.title}** (\`${hover.name}\`)` : `\`${hover.name}\``;
        md.appendMarkdown(heading);
        if (hover.contents) {
          md.appendMarkdown(`\n\n${hover.contents}`);
        }
        if (hover.detail) {
          md.appendMarkdown(`\n\n*${hover.detail}*`);
        }
      }

      return new vscode.Hover(md, sourceRangeToVsCodeRange(document, hover.range));
    },
  };
}

export function createSignatureHelpProvider(
  languageService: ReactiveMdLanguageService,
): vscode.SignatureHelpProvider {
  return {
    provideSignatureHelp(document, position) {
      const help = languageService.getSignatureHelp(
        document.uri.toString(),
        document.offsetAt(position),
      );
      if (!help) return undefined;

      const sigInfo = new vscode.SignatureInformation(
        help.declaration.signature,
        new vscode.MarkdownString(`Host function \`${help.declaration.name}\` (v${help.declaration.version})`),
      );
      sigInfo.parameters = help.declaration.parameters.map(
        (param) => new vscode.ParameterInformation(`${param.name}: ${param.kind}`),
      );

      const result = new vscode.SignatureHelp();
      result.signatures = [sigInfo];
      result.activeSignature = 0;
      if (help.activeParameter !== null && help.activeParameter >= 0) {
        result.activeParameter = help.activeParameter;
      } else {
        result.activeParameter = 0;
      }
      return result;
    },
  };
}

export function createDefinitionProvider(
  languageService: ReactiveMdLanguageService,
): vscode.DefinitionProvider {
  return {
    provideDefinition(document, position) {
      const loc = languageService.getDefinition(
        document.uri.toString(),
        document.offsetAt(position),
      );
      if (!loc) return undefined;
      return new vscode.Location(
        document.uri,
        sourceRangeToVsCodeRange(document, loc.selectionRange ?? loc.range),
      );
    },
  };
}

export function createReferenceProvider(
  languageService: ReactiveMdLanguageService,
): vscode.ReferenceProvider {
  return {
    provideReferences(document, position, context) {
      const refs = languageService.getReferences(
        document.uri.toString(),
        document.offsetAt(position),
        context.includeDeclaration,
      );
      if (refs.length === 0) return [];
      return refs.map(
        (ref) => new vscode.Location(document.uri, sourceRangeToVsCodeRange(document, ref.range)),
      );
    },
  };
}

export function createRenameProvider(
  languageService: ReactiveMdLanguageService,
): vscode.RenameProvider {
  return {
    prepareRename(document, position) {
      const target = languageService.prepareRename(
        document.uri.toString(),
        document.offsetAt(position),
      );
      if (!target) {
        throw new Error('Cannot rename this symbol.');
      }
      return {
        range: sourceRangeToVsCodeRange(document, target.range),
        placeholder: target.name,
      };
    },
    async provideRenameEdits(document, position, newName, token) {
      const startVersion = document.version;
      const cfg = readReactiveMdConfig(document.uri);
      const workspaceRoot = resolveWorkspaceRoot(document.uri);
      const result = await languageService.rename(
        document.uri.toString(),
        document.getText(),
        startVersion,
        document.offsetAt(position),
        newName,
        workspaceRoot,
        toWorkerRuntimeOptions(cfg),
      );
      if (token.isCancellationRequested) return undefined;
      // Re-check document version before returning edits so stale edits never apply.
      if (document.version !== startVersion) return undefined;
      if (!result.ok) {
        throw new Error(result.error.message);
      }

      const edit = new vscode.WorkspaceEdit();
      for (const item of result.payload.edits) {
        edit.replace(
          document.uri,
          sourceRangeToVsCodeRange(document, item.range),
          item.text,
        );
      }
      return edit;
    },
  };
}

export function createCodeActionProvider(
  languageService: ReactiveMdLanguageService,
): vscode.CodeActionProvider {
  return {
    provideCodeActions(document, range, context) {
      const currentVersion = document.version;
      const snapshot = languageService.getDocument(document.uri.toString());
      if (!snapshot || snapshot.doc.revision !== currentVersion) {
        return [];
      }

      const startOffset = document.offsetAt(range.start);
      const endOffset = document.offsetAt(range.end);
      const fixes = languageService.getQuickFixes(
        document.uri.toString(),
        startOffset,
        endOffset,
      );

      // Re-check version before returning edits.
      if (document.version !== currentVersion) {
        return [];
      }

      return fixes.map((entry) => {
        const action = new vscode.CodeAction(entry.title, vscode.CodeActionKind.QuickFix);
        const edit = new vscode.WorkspaceEdit();
        edit.replace(
          document.uri,
          sourceRangeToVsCodeRange(document, entry.fix.range),
          entry.fix.text,
        );
        action.edit = edit;

        const matchingDiags = context.diagnostics.filter((d) => {
          const codeMatches =
            d.code === entry.diagnostic.code ||
            (typeof d.code === 'object' && d.code?.value === entry.diagnostic.code);
          if (!codeMatches) return false;
          const diagRange = sourceRangeToVsCodeRange(document, entry.diagnostic.range);
          return d.range.intersection(diagRange) !== undefined || d.range.isEqual(diagRange);
        });
        if (matchingDiags.length > 0) {
          action.diagnostics = matchingDiags;
        }
        action.isPreferred = true;
        return action;
      });
    },
  };
}

export function createFormattingProvider(
  languageService: ReactiveMdLanguageService,
): vscode.DocumentFormattingEditProvider {
  return {
    async provideDocumentFormattingEdits(document, _options, token) {
      const startVersion = document.version;
      const source = document.getText();
      const cfg = readReactiveMdConfig(document.uri);
      const workspaceRoot = resolveWorkspaceRoot(document.uri);

      const result = await languageService.formatDocument(
        document.uri.toString(),
        source,
        startVersion,
        workspaceRoot,
        toWorkerRuntimeOptions(cfg),
      );
      if (token.isCancellationRequested || document.version !== startVersion) {
        return [];
      }
      if (!result.ok || !result.changed) {
        return [];
      }

      const fullRange = new vscode.Range(
        document.positionAt(0),
        document.positionAt(source.length),
      );
      return [vscode.TextEdit.replace(fullRange, result.formatted)];
    },
  };
}

export function createDocumentSymbolProvider(
  languageService: ReactiveMdLanguageService,
): vscode.DocumentSymbolProvider {
  return {
    provideDocumentSymbols(document) {
      const symbols = languageService.getDocumentSymbols(document.uri.toString());
      return symbols.map((sym) => {
        const range = sourceRangeToVsCodeRange(document, sym.range);
        const rawSelection = sourceRangeToVsCodeRange(document, sym.selectionRange);
        // VS Code requires selectionRange to be contained within range.
        const selectionRange = range.contains(rawSelection) ? rawSelection : range;
        const detail = sym.detail ?? (sym.level !== undefined ? `H${sym.level}` : '');
        return new vscode.DocumentSymbol(
          sym.name,
          detail,
          mapSymbolKind(sym.kind),
          range,
          selectionRange,
        );
      });
    },
  };
}

export function registerLanguageProviders(
  context: vscode.ExtensionContext,
  languageService: ReactiveMdLanguageService,
): void {
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      REACTIVE_MD_SELECTOR,
      createCompletionProvider(languageService),
      '<',
      ' ',
      '"',
      '{',
    ),
    vscode.languages.registerHoverProvider(
      REACTIVE_MD_SELECTOR,
      createHoverProvider(languageService),
    ),
    vscode.languages.registerSignatureHelpProvider(
      REACTIVE_MD_SELECTOR,
      createSignatureHelpProvider(languageService),
      '(',
      ',',
    ),
    vscode.languages.registerDefinitionProvider(
      REACTIVE_MD_SELECTOR,
      createDefinitionProvider(languageService),
    ),
    vscode.languages.registerReferenceProvider(
      REACTIVE_MD_SELECTOR,
      createReferenceProvider(languageService),
    ),
    vscode.languages.registerRenameProvider(
      REACTIVE_MD_SELECTOR,
      createRenameProvider(languageService),
    ),
    vscode.languages.registerCodeActionsProvider(
      REACTIVE_MD_SELECTOR,
      createCodeActionProvider(languageService),
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
    vscode.languages.registerDocumentFormattingEditProvider(
      REACTIVE_MD_SELECTOR,
      createFormattingProvider(languageService),
    ),
    vscode.languages.registerDocumentSymbolProvider(
      REACTIVE_MD_SELECTOR,
      createDocumentSymbolProvider(languageService),
    ),
  );
}
