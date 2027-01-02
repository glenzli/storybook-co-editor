import type { CaptionFormatting, CaptionStyle, CaptionStyleSpan } from '../project/model';

export interface CaptionSelection {
  text: string;
  start: number;
  end: number;
}

export const MIN_CAPTION_FONT_SIZE = 8;
export const MAX_CAPTION_FONT_SIZE = 240;
export const MAX_CAPTION_BASELINE_SHIFT = 1;
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

function boundary(text: string, offset: number): number {
  if (offset <= 0 || offset >= text.length) return offset;
  if (segmenter) return segmenter.segment(text).containing(offset)?.index ?? offset;
  const code = text.charCodeAt(offset);
  return code >= 0xDC00 && code <= 0xDFFF ? offset - 1 : offset;
}

export function validCaptionSelection({ text, start, end }: CaptionSelection): boolean {
  return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= text.length
    && boundary(text, start) === start && boundary(text, end) === end;
}

function equalStyle(a: CaptionStyle, b: CaptionStyle): boolean {
  return a.font_family === b.font_family && a.font_size === b.font_size && a.bold === b.bold
    && a.text_color === b.text_color && a.baseline_shift === b.baseline_shift;
}

function styleOnly(style?: CaptionStyle): CaptionStyle {
  if (!style) return {};
  const { font_family, font_size, bold, text_color, baseline_shift } = style;
  return {
    ...(typeof font_family === 'string' && font_family.trim() && font_family.length <= 128 && { font_family }),
    ...(typeof font_size === 'number' && font_size >= MIN_CAPTION_FONT_SIZE && font_size <= MAX_CAPTION_FONT_SIZE && { font_size }),
    ...(typeof bold === 'boolean' && { bold }),
    ...(typeof text_color === 'string' && /^#[0-9a-f]{6}$/i.test(text_color) && { text_color: text_color.toLowerCase() }),
    ...(typeof baseline_shift === 'number' && Math.abs(baseline_shift) <= MAX_CAPTION_BASELINE_SHIFT && baseline_shift !== 0 && { baseline_shift }),
  };
}

function addSpan(target: CaptionStyleSpan[], start: number, end: number, style: CaptionStyle) {
  if (end <= start || !Object.keys(style).length) return;
  const previous = target[target.length - 1];
  if (previous?.end === start && equalStyle(previous, style)) previous.end = end;
  else target.push({ ...style, start, end });
}

/** Preserve formatting on the unchanged sides of any plain-text edit. */
export function resolveCaptionSpans(formatting: CaptionFormatting | undefined, text: string): CaptionStyleSpan[] {
  if (!formatting || typeof formatting.source !== 'string' || !Array.isArray(formatting.spans)) return [];
  const { source, spans } = formatting;
  const limit = Math.min(source.length, text.length);
  let prefix = 0;
  while (prefix < limit && source[prefix] === text[prefix]) prefix += 1;
  prefix = Math.min(boundary(source, prefix), boundary(text, prefix));
  let suffix = 0;
  while (suffix < limit - prefix && source[source.length - suffix - 1] === text[text.length - suffix - 1]) suffix += 1;
  // A matching final code unit must also begin a grapheme in both strings.
  while (suffix && (boundary(source, source.length - suffix) !== source.length - suffix
    || boundary(text, text.length - suffix) !== text.length - suffix)) suffix -= 1;
  const result: CaptionStyleSpan[] = [];
  let lastEnd = 0;
  for (const span of spans) {
    if (!span || span.start < lastEnd || !validCaptionSelection({ text: source, start: span.start, end: span.end })) continue;
    const style = styleOnly(span);
    const tail = source.length - suffix;
    const delta = text.length - source.length;
    addSpan(result, span.start, Math.min(span.end, prefix), style);
    addSpan(result, Math.max(span.start, tail) + delta, span.end + delta, style);
    lastEnd = span.end;
  }
  return result;
}

/** Apply only the changed properties, retaining other styles on overlapping selections. */
export function applyCaptionStyle(spans: CaptionStyleSpan[], start: number, end: number, patch: CaptionStyle | null): CaptionStyleSpan[] {
  const boundaries = [...new Set([start, end, ...spans.flatMap(span => [span.start, span.end])])].sort((a, b) => a - b);
  const result: CaptionStyleSpan[] = [];
  let index = 0;
  boundaries.slice(0, -1).forEach((left, boundaryIndex) => {
    while (index < spans.length && spans[index].end <= left) index += 1;
    const span = spans[index];
    const previous = span && span.start <= left ? span : undefined;
    const style = left >= start && left < end ? patch && { ...previous, ...patch } : previous;
    addSpan(result, left, boundaries[boundaryIndex + 1], styleOnly(style ?? undefined));
  });
  return result;
}

export function sliceCaptionFormatting(spans: CaptionStyleSpan[], text: string, start: number): CaptionFormatting | undefined {
  const result: CaptionStyleSpan[] = [];
  for (const span of spans) addSpan(result, Math.max(0, span.start - start), Math.min(text.length, span.end - start), styleOnly(span));
  return result.length ? { source: text, spans: result } : undefined;
}
