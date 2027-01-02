import type { CaptionStyle, CaptionStyleSpan, PunctuationSpacing } from '../project/model';
import { getAvailableFontWeights, getFontFamilyStack, normalizeFontWeight } from '../utils/fonts';

interface TextRange {
  start: number;
  end: number;
}

const graphemeSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const wrapSpace = /^[ \t\u1680\u2000-\u2006\u2008-\u200b\u205f\u3000]$/u;
const noBreak = /^[\u00a0\u2007\u2011\u202f\u2060\ufeff]/u;
const eastAsian = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}！，．？：；％…‥]/u;
const keepWithNext = /^[\p{Ps}\p{Pi}]/u;
const keepWithPrevious = /^[\p{Pe}\p{Pf}\p{Terminal_Punctuation}%％…‥・･々〻ゝゞヽヾーｰぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶㇰ-ㇿ]/u;
const longDash = /^[\u2013\u2014]/u;
const breakableHyphen = /^[-\u2010]/u;
const apostrophe = /^['\u2019\u02bc]/u;
const latinWord = /^[\p{scx=Latin}\p{N}]/u;
const latinLetter = /^\p{Script=Latin}$/u;
const compactablePunctuation = /['"‘’“”«»‹›,.!?;:、。，．！？；：]/gu;

export function hasCompactablePunctuation(text: string): boolean {
  return text.search(compactablePunctuation) !== -1;
}

/** The offset is in the authored text; both apostrophe forms have the same length. */
export function compactApostrophes(text: string, useNarrowGlyph: (offset: number) => boolean): string {
  return text.replace(/(\p{L})(\p{M}*)’(?=(\p{L}))/gu, (original, left: string, marks: string, right: string, offset: number) =>
    latinLetter.test(left) && latinLetter.test(right) && useNarrowGlyph(offset + original.length - 1) ? `${left}${marks}ʼ` : original);
}

export function fontNeedsNarrowApostrophe(ctx: CanvasRenderingContext2D): boolean {
  return ctx.measureText('’').width > 1.25 * ctx.measureText('ʼ').width;
}

/** Remove the extra leading bearing of a quote, down to the bearing of the next visible glyph. */
export function opticalQuoteOffset(ctx: CanvasRenderingContext2D, text: string): number {
  const opening = /^[“‘"«‹「『《〈〝]+/u.exec(text);
  if (!opening) return 0;
  const rest = text.slice(opening[0].length).trimStart();
  if (!rest) return 0;
  const quote = ctx.measureText(opening[0]).actualBoundingBoxLeft;
  const following = ctx.measureText(rest).actualBoundingBoxLeft;
  return Number.isFinite(quote) && Number.isFinite(following) ? Math.max(0, following - quote) : 0;
}

export function wrapStoryText(text: string, maxWidth: number, measure: (start: number, end: number) => number,
  allowGraphemeFallback = true): TextRange[] {
  const paragraphs: TextRange[] = [];
  let start = 0;
  for (const separator of text.matchAll(/\r\n?|[\n\u2028\u2029]/gu)) {
    paragraphs.push({ start, end: separator.index });
    start = separator.index + separator[0].length;
  }
  paragraphs.push({ start, end: text.length });
  return paragraphs.flatMap(range => {
    const paragraph = text.slice(range.start, range.end);
    const fits = (from: number, to: number) => measure(range.start + from, range.start + to) <= maxWidth;
    if (fits(0, paragraph.length)) return [range];

    const graphemes = graphemeSegmenter
      ? Array.from(graphemeSegmenter.segment(paragraph), part => part.segment)
      : Array.from(paragraph);
    const breaks: Array<{ end: number; nextStart: number; preferred: boolean }> = [];
    let previous = '';
    let firstText = 0;
    let textEnd = 0;
    let offset = 0;
    for (const grapheme of graphemes) {
      const start = offset;
      offset += grapheme.length;
      if (wrapSpace.test(grapheme)) continue;
      if (!previous) {
        firstText = start;
      } else {
        const spaceBetween = textEnd < start;
        const joinedApostrophe = !spaceBetween && (apostrophe.test(previous) && latinWord.test(grapheme)
          || latinWord.test(previous) && apostrophe.test(grapheme));
        const joinedDash = !spaceBetween && longDash.test(previous) && longDash.test(grapheme);
        const beforeHyphen = !spaceBetween && breakableHyphen.test(grapheme);
        if (!keepWithNext.test(previous) && !keepWithPrevious.test(grapheme)
          && !noBreak.test(previous) && !noBreak.test(grapheme)
          && !joinedApostrophe && !joinedDash && !beforeHyphen) {
          // Spaces stay inside a line and drop out at its soft break. Long
          // dashes allow a break on either side and ordinary hyphens after.
          const preferred = spaceBetween || eastAsian.test(previous) || eastAsian.test(grapheme)
            || longDash.test(previous) || longDash.test(grapheme) || breakableHyphen.test(previous);
          if (preferred || allowGraphemeFallback) breaks.push({ end: textEnd, nextStart: start, preferred });
        }
      }
      previous = grapheme;
      textEnd = offset;
    }
    if (!textEnd) return [{ start: range.start, end: range.start }];
    breaks.push({ end: textEnd, nextStart: paragraph.length, preferred: true });

    const lines: TextRange[] = [];
    let start = 0;
    let firstBreak = 0;
    while (firstBreak < breaks.length) {
      let next = firstBreak;
      let preferred = -1;
      while (next < breaks.length && fits(start, breaks[next].end)) {
        if (breaks[next].preferred) preferred = next;
        next += 1;
      }
      if (preferred === -1 && start < firstText) {
        start = firstText;
        continue;
      }
      // Legacy text can use an emergency grapheme boundary for a truly wide
      // token. Explicit boxes contain only natural breaks here, so an overwide
      // word survives intact and lets the box's adaptive font sizing fit it.
      const chosen = preferred === -1 ? Math.max(firstBreak, next - 1) : preferred;
      const { end, nextStart } = breaks[chosen];
      const keepTrailingSpace = chosen === breaks.length - 1 && end < paragraph.length && fits(start, paragraph.length);
      lines.push({ start: range.start + start, end: range.start + (keepTrailingSpace ? paragraph.length : end) });
      start = nextStart;
      firstBreak = chosen + 1;
    }

    return lines;
  });
}

export interface StoryTextRun {
  text: string;
  /** Left edge and alphabetic baseline, in the same coordinate space as its line. */
  x: number;
  y: number;
  direction: 'ltr' | 'rtl';
  fontFamily: string;
  fontFamilyStack: string;
  fontSize: number;
  fontWeight: number;
  boldStroke: number;
  color?: string;
}

interface RunFont {
  fontFamily: string;
  fontFamilyStack: string;
  fontSize: number;
  fontWeight: number;
  shift: number;
  boldStroke: number;
  color?: string;
}

export function simulatedBoldStroke(fontSize: number): number {
  return fontSize * .045;
}

function runFont(base: { fontFamily: string; fontSize: number; fontWeight: number; simulateBold?: boolean },
  scale: number, style: CaptionStyle = {}): RunFont {
  const family = style.font_family || base.fontFamily;
  const fontSize = Math.max(.25, (style.font_size ?? base.fontSize) * scale);
  const boldWeight = getAvailableFontWeights(family).find(weight => weight >= 600);
  const simulate = style.bold === undefined && base.simulateBold === true;
  const bold = style.bold ?? (!simulate && base.fontWeight >= 600);
  const fontWeight = bold ? boldWeight ?? normalizeFontWeight(family, 400)
    : normalizeFontWeight(family, style.bold === false ? 400 : base.fontWeight);
  return {
    fontFamily: family, fontFamilyStack: getFontFamilyStack(family), fontSize, fontWeight,
    shift: (style.baseline_shift ?? 0) * fontSize,
    boldStroke: simulate || bold && !boldWeight ? simulatedBoldStroke(fontSize) : 0,
    color: style.text_color,
  };
}

function textDirection(text: string, fallback: 'ltr' | 'rtl' = 'ltr'): 'ltr' | 'rtl' {
  const letter = /\p{L}/u.exec(text)?.[0];
  return letter ? /[\p{sc=Arabic}\p{sc=Hebrew}\p{sc=Syriac}\p{sc=Thaana}\p{sc=Nko}\p{sc=Adlam}]/u.test(letter) ? 'rtl' : 'ltr' : fallback;
}

function selectFont(ctx: CanvasRenderingContext2D, font: RunFont) {
  ctx.font = `${font.fontWeight} ${font.fontSize}px ${font.fontFamilyStack}`;
}

function sameRunFont(a: RunFont, b: RunFont) {
  return a.fontFamily === b.fontFamily && a.fontSize === b.fontSize && a.fontWeight === b.fontWeight
    && a.shift === b.shift && a.boldStroke === b.boldStroke && a.color === b.color;
}

function punctuationTrim(ctx: CanvasRenderingContext2D, text: string, fontAt: (offset: number) => RunFont) {
  const measured = new Map<string, { before: number; after: number } | undefined>();
  ctx.direction = 'ltr';
  return [...text.matchAll(compactablePunctuation)].flatMap(({ 0: glyph, index }) => {
    const font = fontAt(index);
    selectFont(ctx, font);
    const key = JSON.stringify([ctx.font, font.boldStroke, glyph]);
    if (!measured.has(key)) {
      const { width, actualBoundingBoxLeft: left, actualBoundingBoxRight: right } = ctx.measureText(glyph);
      // Trim side bearings only. Leave space around the ink and cap the amount
      // removed so an intentionally roomy mark can still breathe.
      const inset = font.fontSize * .08 + font.boldStroke / 2;
      const limit = font.fontSize * .35;
      const before = Math.min(limit, Math.max(0, -left - inset));
      const after = Math.min(limit, Math.max(0, width - right - inset));
      measured.set(key, left + right > 0 && before + after >= font.fontSize * .18 ? { before, after } : undefined);
    }
    const trim = measured.get(key);
    return trim ? [{ index, ...trim }] : [];
  });
}

export interface ShapedCaptionLine {
  text: string;
  width: number;
  baseline: number;
  descent: number;
  opticalOffset: number;
  runs: StoryTextRun[];
}

export function shapeCaption(
  ctx: CanvasRenderingContext2D,
  caption: { text: string; spans?: CaptionStyleSpan[]; fontFamily: string; fontSize: number; fontWeight: number;
    punctuationSpacing?: PunctuationSpacing; opticalQuoteAlignment?: boolean; simulateBold?: boolean },
  scaledSize: number, lineHeight: number, maxWidth: number, allowGraphemeFallback: boolean,
) {
  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const ratio = scaledSize / Math.max(1, caption.fontSize);
  const defaults = runFont(caption, ratio);
  const styles: Array<TextRange & { font: RunFont }> = [];
  const append = (start: number, end: number, font: RunFont) => {
    if (start >= end) return;
    const previous = styles[styles.length - 1];
    if (previous && sameRunFont(previous.font, font)) previous.end = end;
    else styles.push({ start, end, font });
  };
  let cursor = 0;
  for (const style of caption.spans ?? []) {
    append(cursor, style.start, defaults);
    append(style.start, style.end, runFont(caption, ratio, style));
    cursor = style.end;
  }
  append(cursor, caption.text.length, defaults);

  const fontAt = (offset: number) => styles.find(style => style.start <= offset && style.end > offset)?.font ?? defaults;
  const apostrophes = new Map<string, boolean>();
  const displayText = caption.punctuationSpacing !== 'font' && caption.text.includes('’')
    ? compactApostrophes(caption.text, offset => {
      const font = fontAt(offset);
      let narrow = apostrophes.get(font.fontFamily);
      if (narrow === undefined) {
        selectFont(ctx, font);
        narrow = fontNeedsNarrowApostrophe(ctx);
        apostrophes.set(font.fontFamily, narrow);
      }
      return narrow;
    }) : caption.text;
  const trims = caption.punctuationSpacing === 'compact' ? punctuationTrim(ctx, displayText, fontAt) : [];
  let punctuationTrimmed = false;

  const measure = (start: number, end: number, shape = false) => {
    const lineText = displayText.slice(start, end);
    const direction = textDirection(lineText);
    const runs: StoryTextRun[] = [];
    let width = 0;
    let ascent = scaledSize * .75;
    let descent = scaledSize * .25;
    let opticalOffset = 0;
    const visible = styles.filter(style => style.start < end && style.end > start);
    const sequence = direction === 'rtl' ? visible.reverse() : visible;
    for (const [index, { start: from, end: to, font }] of sequence.entries()) {
      const left = Math.max(start, from);
      const right = Math.min(end, to);
      selectFont(ctx, font);
      const runDirection = textDirection(displayText.slice(left, right), direction);
      ctx.direction = runDirection;
      const border = font.boldStroke / 2;
      const measureRun = (from: number, to: number, before = 0, after = 0) => {
        if (from >= to) return;
        const text = displayText.slice(from, to);
        const metrics = ctx.measureText(text);
        if (shape) {
          ascent = Math.max(ascent, font.shift + (metrics.fontBoundingBoxAscent || font.fontSize * .75),
            font.shift + (metrics.actualBoundingBoxAscent || 0) + border);
          descent = Math.max(descent, -font.shift + (metrics.fontBoundingBoxDescent || font.fontSize * .25),
            -font.shift + (metrics.actualBoundingBoxDescent || 0) + border);
          if (!runs.length && direction === 'ltr' && caption.opticalQuoteAlignment) {
            opticalOffset = Math.max(0, opticalQuoteOffset(ctx, lineText) - before - border);
          }
          runs.push({ text, direction: runDirection, x: width - before, y: -font.shift, fontFamily: font.fontFamily,
            fontFamilyStack: font.fontFamilyStack, fontSize: font.fontSize, fontWeight: font.fontWeight,
            boldStroke: font.boldStroke, color: font.color });
        }
        width += metrics.width - before - after;
      };
      let cursor = left;
      // Preserve the shaping of right-to-left runs.
      if (direction === 'ltr' && runDirection === 'ltr') {
        for (const trim of trims) {
          if (trim.index < left) continue;
          if (trim.index >= right) break;
          measureRun(cursor, trim.index);
          measureRun(trim.index, trim.index + 1, trim.before, trim.after);
          cursor = trim.index + 1;
          if (shape) punctuationTrimmed = true;
        }
      }
      measureRun(cursor, right);
      if (index === sequence.length - 1) width += border;
    }
    return { width, ascent, descent, opticalOffset, runs };
  };
  let height = 0;
  const lines = wrapStoryText(displayText, maxWidth, (start, end) => measure(start, end).width, allowGraphemeFallback)
    .map(({ start, end }): ShapedCaptionLine => {
      const { width, ascent, descent, opticalOffset, runs } = measure(start, end, true);
      const padding = Math.max(0, lineHeight - (ascent + descent));
      const baseline = height + padding / 2 + ascent;
      height += ascent + descent + padding;
      return { text: displayText.slice(start, end), width, baseline, descent, opticalOffset, runs };
    });
  ctx.restore();
  return { displayText, lines, height, punctuationTrimmed };
}
