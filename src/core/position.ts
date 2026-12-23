/**
 * UTF-16 offset <-> 0-based line/character mapping shared across the host,
 * analysis worker, and webview. Zero `vscode` or Node dependencies.
 *
 * Handles LF (`\n`), CRLF (`\r\n`), standalone CR (`\r`), CJK characters, and
 * emoji surrogate pairs using JavaScript UTF-16 code-unit indices.
 */

export interface SourceRange {
  readonly start: number;
  readonly end: number;
}

export interface LineCharacter {
  readonly line: number;
  readonly character: number;
}

export interface LineCharacterRange {
  readonly start: LineCharacter;
  readonly end: LineCharacter;
}

export interface LineIndex {
  readonly textLength: number;
  /** UTF-16 offset of the first code unit on each 0-based line. */
  readonly lineStarts: readonly number[];
  /** Length of the line terminator (`0`, `1`, or `2`) ending each line. */
  readonly lineBreakLengths: readonly number[];
}

export function clampOffset(offset: number, textLength: number): number {
  if (!Number.isFinite(offset) || offset <= 0) return 0;
  if (offset >= textLength) return textLength;
  return Math.trunc(offset);
}

/**
 * Clamp a half-open UTF-16 range `[start, end)` to `[0, textLength]`.
 */
export function normalizeSourceRange(range: SourceRange, textLength: number): SourceRange {
  const max = Math.max(0, Math.trunc(textLength));
  const start = clampOffset(range.start, max);
  const rawEnd = clampOffset(range.end, max);
  return { start, end: rawEnd < start ? start : rawEnd };
}

/**
 * Precompute UTF-16 line starts for fast bidirectional mapping.
 */
export function buildLineIndex(text: string): LineIndex {
  const lineStarts: number[] = [0];
  const lineBreakLengths: number[] = [];

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 13 /* \r */) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10 /* \n */) {
        lineBreakLengths.push(2);
        lineStarts.push(i + 2);
        i += 1;
      } else {
        lineBreakLengths.push(1);
        lineStarts.push(i + 1);
      }
    } else if (ch === 10 /* \n */) {
      lineBreakLengths.push(1);
      lineStarts.push(i + 1);
    }
  }
  lineBreakLengths.push(0);

  return {
    textLength: text.length,
    lineStarts,
    lineBreakLengths,
  };
}

/**
 * Convert a UTF-16 offset into a 0-based `{ line, character }` coordinate.
 */
export function positionAt(index: LineIndex, offset: number): LineCharacter {
  const target = clampOffset(offset, index.textLength);
  const starts = index.lineStarts;

  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (starts[mid] <= target) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  return {
    line: lo,
    character: target - starts[lo],
  };
}

/**
 * Convert a 0-based `{ line, character }` coordinate into a UTF-16 offset.
 * Characters beyond the line content (before its line terminator) are clamped
 * to the end of that line's content so CRLF never splits `\r` and `\n`.
 */
export function offsetAt(index: LineIndex, position: LineCharacter): number {
  const lineCount = index.lineStarts.length;
  const line = Number.isFinite(position.line)
    ? Math.max(0, Math.min(Math.trunc(position.line), lineCount - 1))
    : 0;
  const lineStart = index.lineStarts[line];
  const nextLineStart = line + 1 < lineCount ? index.lineStarts[line + 1] : index.textLength;
  const contentEnd = Math.max(lineStart, nextLineStart - index.lineBreakLengths[line]);
  const character = Number.isFinite(position.character) ? Math.max(0, Math.trunc(position.character)) : 0;
  return Math.min(lineStart + character, contentEnd);
}

export function rangeToLineCharacters(index: LineIndex, range: SourceRange): LineCharacterRange {
  const normalized = normalizeSourceRange(range, index.textLength);
  return {
    start: positionAt(index, normalized.start),
    end: positionAt(index, normalized.end),
  };
}

export function lineCharactersToRange(index: LineIndex, range: LineCharacterRange): SourceRange {
  const start = offsetAt(index, range.start);
  const end = offsetAt(index, range.end);
  return start <= end ? { start, end } : { start: end, end: start };
}

/**
 * Convenience helpers for one-off conversions without caching a `LineIndex`.
 */
export function offsetToLineCharacter(text: string, offset: number): LineCharacter {
  return positionAt(buildLineIndex(text), offset);
}

export function lineCharacterToOffset(text: string, position: LineCharacter): number {
  return offsetAt(buildLineIndex(text), position);
}
