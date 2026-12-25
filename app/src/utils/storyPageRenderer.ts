import { createPigmentWash, drawPigmentWash, type PigmentPass } from '../text-design/pigment';
import { getStoryTextReadabilityPaint, normalizeStoryTextWidthPercent, normalizeTextReadabilityStrength, resolveTextReadabilityMode, createAdaptiveWashPath, createSoftWashPath, effectsFromLegacyMode } from '../text-design/effects';
export { getStoryTextReadabilityPaint, normalizeStoryTextWidthPercent, normalizeTextReadabilityStrength, resolveTextReadabilityMode, getStrokeColor, getBackdropColor } from '../text-design/effects';
import type {
  ImageAdjustments,
  RegionRect,
  TextEffects,
  PageTextOverride,
  ProjectState,
  TextAlignment,
  TextReadabilityMode,
  TextSettings,
} from '../project/model';
import i18n from '../i18n';
import { applyProAdjustments, type ProAdjustments } from './imageProcessor';
import { getFontFamilyStack, normalizeFontWeight } from './fonts';
import { getStoryPageRole, getStoryTags, parseStoryScript, type StoryPageRole } from '../story/script';
import { normalizeStoryTextLineHeight, normalizeTextAlignment, STORY_TEXT_BOTTOM } from '../story/textLayout';
import { getStoryboard } from '../project/storyboard';
import { canMakeLegacyTextGeometryAutomatic, getPageComposition, getPageRegionText, getPageRegionTextStyle, requiresPageComposition } from '../project/pageComposition';
import { isPageTextHidden } from '../project/pageSettings';
export { STORY_TEXT_BOTTOM, STORY_TEXT_LINE_HEIGHT } from '../story/textLayout';
export const STORY_TEXT_DEFAULT_WIDTH_PERCENT = 90;
export const STORY_TEXT_MIN_WIDTH_PERCENT = 30;
export const STORY_TEXT_MAX_WIDTH_PERCENT = 96;
export const STORY_TEXT_DEFAULT_READABILITY_STRENGTH = 55;
const MIN_AUTO_REGION_HEIGHT = 0.01;

export interface StoryTextLayer {
  id: string;
  slot?: number;
  role?: 'author';
  rect?: RegionRect;
  autoHeight?: boolean;
  /** An older edition override has a fixed box and shares the height setting. */
  legacyFixedFrame?: true;
  effects?: TextEffects;
  text: string;
  fontFamily: string;
  fontWeight: number;
  fontSize: number;
  lineHeightFactor?: number;
  color: string;
  alignment?: TextAlignment;
  readabilityMode: TextReadabilityMode;
  readabilityStrength: number;
  maxWidthPercent: number;
  offsetX: number;
  offsetY: number;
}

export interface StoryImageLayer {
  id?: string;
  rect?: RegionRect;
  fit?: 'cover' | 'contain';
  source: string;
  scale: number;
  offsetX: number;
  offsetY: number;
  backgroundColor: string;
  adjustments: ProAdjustments;
}

export interface StoryPage {
  index: number;
  role: StoryPageRole;
  width: number;
  height: number;
  image: StoryImageLayer;
  /** Present when the page is composited from independently placed image regions. */
  imageLayers?: StoryImageLayer[];
  backgroundColor?: string;
  textLayers: StoryTextLayer[];
  /** Retained for editor measurement, never drawn or included in publication. */
  hiddenTextLayers?: StoryTextLayer[];
  /** Empty legacy slots have no publishing layer but still need a selectable frame. */
  emptyLegacyTextLayers?: StoryTextLayer[];
}

export interface StoryPageViewport {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StoryTextLineLayout {
  text: string;
  x: number;
  y: number;
  width: number;
}

export interface StoryTextLayout {
  id: StoryTextLayer['id'];
  sourceText: string;
  fontFamily: string;
  fontFamilyStack: string;
  fontWeight: number;
  fontSize: number;
  lineHeight: number;
  color: string;
  alignment: TextAlignment;
  baseline: 'bottom';
  maxWidth: number;
  lines: StoryTextLineLayout[];
  bounds: StoryPageViewport;
  region?: StoryPageViewport;
  regionOverflow?: boolean;
  stroke: { color: string; width: number; lineJoin: 'round' } | null;
  shadow: { color: string; blur: number; spread: number } | null;
  backdrop: {
    kind: 'panel' | 'wash';
    color: string;
    x: number;
    y: number;
    width: number;
    height: number;
    paddingX: number;
    paddingY: number;
    radius: number;
    feather: number;
    path: string | null;
    pigment?: PigmentPass[];
  } | null;
}

export interface StoryTextReadabilityPaint {
  stroke: StoryTextLayout['stroke'];
  shadow: StoryTextLayout['shadow'];
  backdrop: null | {
    kind: 'panel' | 'wash';
    color: string;
    paddingX: number;
    paddingY: number;
    radius: number;
    feather: number;
  };
}

export function getProAdjustments(adjustments?: ImageAdjustments): ProAdjustments {
  return {
    brightness: adjustments?.brightness ?? 0,
    exposure: adjustments?.exposure ?? 0,
    highlights: adjustments?.highlights ?? 0,
    shadows: adjustments?.shadows ?? 0,
    contrast: adjustments?.contrast ?? 0,
    saturate: adjustments?.saturate ?? 0,
    temperature: adjustments?.temperature ?? 0,
    tint: adjustments?.tint ?? 0,
    selective_colors: adjustments?.selective_colors || [],
    remove_white_bg: adjustments?.remove_white_bg ?? 0,
    remove_bg_color: adjustments?.remove_bg_color,
  };
}

export interface StoryTextTypography {
  fontFamily: string;
  fontWeight: number;
  fontSize: number;
  lineHeightFactor: number;
}

export function resolveStoryTextTypography(
  settings: TextSettings | undefined,
  defaultFontSize: number,
  overrides?: PageTextOverride,
): StoryTextTypography {
  const fontFamily = overrides?.font_family || settings?.font_family || 'serif';
  return {
    fontFamily,
    fontWeight: normalizeFontWeight(fontFamily, overrides?.font_weight ?? settings?.font_weight),
    fontSize: overrides?.font_size || settings?.font_size || defaultFontSize,
    lineHeightFactor: normalizeStoryTextLineHeight(overrides?.line_height ?? settings?.line_height),
  };
}

function buildTextLayer(
  id: StoryTextLayer['id'],
  text: string,
  settings: TextSettings | undefined,
  defaultFontSize: number,
  overrides?: PageTextOverride,
): StoryTextLayer {
  const readabilityMode = overrides?.readability_mode ?? resolveTextReadabilityMode(settings);
  return {
    id,
    text,
    ...resolveStoryTextTypography(settings, defaultFontSize, overrides),
    color: (overrides?.text_color ?? settings?.text_color) || '#ffffff',
    alignment: normalizeTextAlignment(overrides?.text_align ?? settings?.text_align),
    readabilityMode,
    effects: overrides?.text_effects ?? settings?.text_effects,
    readabilityStrength: normalizeTextReadabilityStrength(
      overrides?.readability_strength ?? settings?.readability_strength,
    ),
    maxWidthPercent: normalizeStoryTextWidthPercent(
      overrides?.max_width_percent ?? settings?.max_width_percent,
    ),
    offsetX: overrides?.offset_x ?? settings?.offset_x ?? 0,
    offsetY: overrides?.offset_y ?? settings?.offset_y ?? 0,
  };
}

function buildImageLayer(source: string, imageAdjustments?: ImageAdjustments): StoryImageLayer {
  return {
    source,
    scale: imageAdjustments?.scale ?? 1,
    offsetX: imageAdjustments?.offset_x ?? 0,
    offsetY: imageAdjustments?.offset_y ?? 0,
    backgroundColor: imageAdjustments?.bg_color || 'transparent',
    adjustments: getProAdjustments(imageAdjustments),
  };
}

export function buildStoryPages(
  projectState: ProjectState,
  imageSources?: string[],
  resolveImageSource?: (source: string) => string,
): StoryPage[] {
  const script = projectState.global_script || '';
  const parsed = parseStoryScript(script);
  // An explicit empty author block hides the byline, including legacy fallback values.
  const author = parsed.author || (projectState.author_name && !getStoryTags(script)
    .some(tag => ['author', '作者'].includes(tag.key.toLowerCase())) ? projectState.author_name : '');
  const sources = imageSources || projectState.visible_images;
  const width = projectState.canvas_width || 1024;
  const height = projectState.canvas_height || 1024;
  const pageIds = getStoryboard(projectState).page_ids;
  const resolvedSources = new Map(projectState.visible_images.map((source, index) => [source, sources[index]]));
  const resolveSource = resolveImageSource ?? ((source: string) => resolvedSources.get(source) ?? source);

  return sources.map((source, index) => {
    const role = getStoryPageRole(index, parsed.hasTitle);
    const pageId = pageIds[index];
    const textHidden = isPageTextHidden(projectState, index);
    const legacyImage = buildImageLayer(source, projectState.image_adjustments?.[String(index)]);
    const defaultFontSize = role === 'cover' ? 40 : role === 'title' ? 32 : 20;
    if (pageId && requiresPageComposition(projectState, pageId)) {
      const composition = getPageComposition(projectState, pageId);
      if (composition) {
        const imageLayers = composition.image_regions.map(region => ({
          ...buildImageLayer(region.source ? resolveSource(region.source) : `blank://${region.id}`, region.adjustments),
          id: region.id,
          rect: region.rect,
          fit: region.fit,
        }));
        const emptyLegacyTextLayers: StoryTextLayer[] = [];
        const textLayers = composition.text_regions.flatMap(region => {
          const text = getPageRegionText(projectState, pageId, region);
          const { settings, overrides } = getPageRegionTextStyle(projectState, pageId, region);
          const layer: StoryTextLayer = {
            ...buildTextLayer(region.id, text, settings, region.role === 'author' ? 16 : defaultFontSize, overrides),
            slot: region.slot,
            role: region.role,
            ...(region.legacy_layout ? (!canMakeLegacyTextGeometryAutomatic(projectState, pageId, region.id) && { legacyFixedFrame: true })
              : { rect: region.rect, offsetX: 0, offsetY: 0,
              ...(region.auto_height !== undefined && { autoHeight: region.auto_height }) }),
          };
          if (!text && region.legacy_layout) emptyLegacyTextLayers.push(layer);
          // Fixed empty boxes use their stored rect without a publishing layer.
          return text || !region.legacy_layout && region.auto_height === true ? [layer] : [];
        });
        return {
          index, role, width, height,
          image: imageLayers.find(layer => !layer.source.startsWith('blank://')) ?? legacyImage,
          imageLayers,
          backgroundColor: composition.background_color || '#ffffff',
          ...(emptyLegacyTextLayers.length && { emptyLegacyTextLayers }),
          ...(textHidden ? { textLayers: [], hiddenTextLayers: textLayers } : { textLayers }),
        };
      }
    }
    const settings = role === 'cover'
      ? projectState.cover_text_settings
      : role === 'title'
        ? projectState.title_text_settings
        : projectState.inner_text_settings;
    const pageOverride = role === 'body' ? projectState.page_text_overrides?.[String(index)] : undefined;
    const layers = [buildTextLayer('main', parsed.pageText.get(index) ?? '', settings, defaultFontSize, pageOverride)];
    if (role === 'cover') layers.push(buildTextLayer('author', author, projectState.author_text_settings, 16));
    const textLayers = layers.filter(layer => layer.text);
    const emptyLegacyTextLayers = layers.filter(layer => !layer.text);

    return {
      index,
      role,
      width,
      height,
      image: legacyImage,
      ...(emptyLegacyTextLayers.length && { emptyLegacyTextLayers }),
      ...(textHidden ? { textLayers: [], hiddenTextLayers: textLayers } : { textLayers }),
    };
  });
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

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, allowGraphemeFallback = true): string[] {
  const fits = (line: string) => ctx.measureText(line).width <= maxWidth;

  return text.split(/\r\n?|[\n\u2028\u2029]/u).flatMap(paragraph => {
    if (fits(paragraph)) return [paragraph];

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
    if (!textEnd) return [''];
    breaks.push({ end: textEnd, nextStart: paragraph.length, preferred: true });

    const lines: string[] = [];
    let start = 0;
    let firstBreak = 0;
    while (firstBreak < breaks.length) {
      let next = firstBreak;
      let preferred = -1;
      while (next < breaks.length && fits(paragraph.slice(start, breaks[next].end))) {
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
      const keepTrailingSpace = chosen === breaks.length - 1 && end < paragraph.length && fits(paragraph.slice(start));
      lines.push(paragraph.slice(start, keepTrailingSpace ? paragraph.length : end));
      start = nextStart;
      firstBreak = chosen + 1;
    }

    return lines;
  });
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const safeRadius = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + safeRadius, y);
  ctx.lineTo(x + width - safeRadius, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + safeRadius);
  ctx.lineTo(x + width, y + height - safeRadius);
  ctx.quadraticCurveTo(x + width, y + height, x + width - safeRadius, y + height);
  ctx.lineTo(x + safeRadius, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - safeRadius);
  ctx.lineTo(x, y + safeRadius);
  ctx.quadraticCurveTo(x, y, x + safeRadius, y);
  ctx.closePath();
}

export function storyRegionViewport(rect: RegionRect, viewport: StoryPageViewport): StoryPageViewport {
  return {
    x: viewport.x + rect.x * viewport.width,
    y: viewport.y + rect.y * viewport.height,
    width: rect.width * viewport.width,
    height: rect.height * viewport.height,
  };
}

function textRegionInsets(layer: StoryTextLayer, fontSize: number, lineHeight: number) {
  const paint = getStoryTextReadabilityPaint(layer.readabilityMode, layer.color, fontSize,
    layer.readabilityStrength, layer.effects);
  const edge = Math.max(fontSize * .08, (paint.stroke?.width || 0) / 2,
    (paint.shadow?.spread || 0) + (paint.shadow?.blur || 0) * 2);
  const feather = (paint.backdrop?.feather || 0) * 3;
  return {
    insetX: Math.max(edge, (paint.backdrop?.paddingX || 0) + feather),
    // A wash extends below the baseline in the shared readability geometry.
    insetY: Math.max(edge, paint.backdrop ? paint.backdrop.paddingY + feather + lineHeight / 4 : 0),
  };
}

function measureLegacyText(ctx: CanvasRenderingContext2D, layer: StoryTextLayer, page: StoryPage,
  fontFamilyStack: string, viewport: StoryPageViewport, scale: number) {
  const fontSize = layer.fontSize * scale;
  const lineHeight = fontSize * normalizeStoryTextLineHeight(layer.lineHeightFactor);
  ctx.font = `${layer.fontWeight} ${fontSize}px ${fontFamilyStack}`;
  const maxWidth = Math.max(1, page.width * (layer.maxWidthPercent / 100) * scale);
  const frozenLines = wrapText(ctx, layer.text, maxWidth);
  return {
    fontSize, lineHeight, maxWidth, frozenLines,
    widths: frozenLines.map(line => ctx.measureText(line).width),
    centerX: viewport.x + viewport.width / 2 + layer.offsetX * scale,
    bottomY: viewport.y + viewport.height - (STORY_TEXT_BOTTOM - layer.offsetY) * scale,
  };
}

function textAnchorAt(centerX: number, width: number, alignment: TextAlignment) {
  return alignment === 'left' ? centerX - width / 2 : alignment === 'right' ? centerX + width / 2 : centerX;
}

/** Measure an explicit text box at the book's logical resolution so every output wraps it identically. */
function measureRegionText(ctx: CanvasRenderingContext2D, layer: StoryTextLayer, page: StoryPage,
  fontFamilyStack: string, viewport: StoryPageViewport, scale: number) {
  const storedRect = layer.rect!;
  const autoHeight = layer.autoHeight === true;
  const logicalWidth = storedRect.width * page.width;
  // A fixed box keeps its saved size. An automatic box may grow from its
  // saved top edge as far as the bottom of the page, independent of old height.
  const logicalHeight = (autoHeight ? Math.max(0, 1 - storedRect.y) : storedRect.height) * page.height;
  const lineHeightFactor = normalizeStoryTextLineHeight(layer.lineHeightFactor);
  const alignment = normalizeTextAlignment(layer.alignment);
  if (autoHeight) ctx.textBaseline = 'bottom';
  const measure = (fontSize: number) => {
    ctx.font = `${layer.fontWeight} ${fontSize}px ${fontFamilyStack}`;
    const lineHeight = fontSize * lineHeightFactor;
    const { insetX, insetY } = textRegionInsets(layer, fontSize, lineHeight);
    const maxWidth = Math.max(1, Math.min(logicalWidth * layer.maxWidthPercent / 100, logicalWidth - insetX * 2));
    const frozenLines = wrapText(ctx, layer.text, maxWidth, false);
    const metrics = frozenLines.map(line => ctx.measureText(line));
    const widths = metrics.map(metric => metric.width);
    const maxLineWidth = widths.reduce((maximum, width) => Math.max(maximum, width), 0);
    const textHeight = frozenLines.length * lineHeight;
    let extraTop = 0;
    let extraBottom = 0;
    if (autoHeight) {
      // Bottom-aligned glyphs can reach above their nominal line or below the
      // final baseline. Preserve the requested baseline spacing and make room
      // for the actual font and glyph envelope, even at tight line heights.
      metrics.forEach((metric, index) => {
        const ascent = Math.max(0, ...[metric.fontBoundingBoxAscent, metric.actualBoundingBoxAscent].filter(Number.isFinite));
        const descent = Math.max(0, ...[metric.fontBoundingBoxDescent, metric.actualBoundingBoxDescent].filter(Number.isFinite));
        extraTop = Math.max(extraTop, ascent - (index + 1) * lineHeight);
        extraBottom = Math.max(extraBottom, descent - (metrics.length - index - 1) * lineHeight);
      });
    }
    const requiredHeight = textHeight + extraTop + extraBottom + insetY * 2;
    const fits = maxLineWidth <= maxWidth && maxLineWidth + insetX * 2 <= logicalWidth
      && requiredHeight <= logicalHeight;
    return { fontSize, lineHeight, maxWidth, frozenLines, widths, maxLineWidth, insetY, textHeight, extraTop, extraBottom, requiredHeight, fits };
  };
  let result = measure(Math.max(1, layer.fontSize));
  if (!result.fits) {
    // Preserve every script line; reduce to the largest size that fits the region.
    let high = result.fontSize;
    let low = 1;
    result = measure(low);
    for (let step = 0; step < 16; step++) {
      const trial = measure((low + high) / 2);
      if (trial.fits) {
        low = trial.fontSize;
        result = trial;
      } else high = trial.fontSize;
    }
  }
  const rect = autoHeight ? { ...storedRect, height: Math.min(logicalHeight,
    Math.max(page.height * MIN_AUTO_REGION_HEIGHT, result.requiredHeight)) / page.height } : storedRect;
  const region = storyRegionViewport(rect, viewport);
  const centeredX = region.x + region.width / 2;
  const maxWidth = result.maxWidth * scale;
  // Alignment refers to the allocated text area. As in a traditional page, the
  // shorter lines share the anchor of the longest line.
  const availableLeft = centeredX - maxWidth / 2;
  const textWidth = result.maxLineWidth * scale;
  const centerX = alignment === 'left' ? availableLeft + textWidth / 2
    : alignment === 'right' ? availableLeft + maxWidth - textWidth / 2 : centeredX;
  return {
    rect,
    region,
    overflow: !result.fits,
    fontSize: result.fontSize * scale,
    lineHeight: result.lineHeight * scale,
    maxWidth,
    frozenLines: result.frozenLines,
    widths: result.widths.map(width => width * scale),
    centerX,
    extraTop: result.extraTop * scale,
    extraBottom: result.extraBottom * scale,
    // Automatic text stays attached to its top edge even on overflow, so the
    // editor can show the first lines without shifting them above their box.
    bottomY: autoHeight ? region.y + (result.insetY + result.extraTop + result.textHeight) * scale
      : region.y + region.height - result.insetY * scale,
  };
}

/** Derive a legal editor frame whose explicit layout retains the old anchor and baseline. */
function projectLegacyTextFrame(ctx: CanvasRenderingContext2D, layer: StoryTextLayer, page: StoryPage,
  fontFamilyStack: string, viewport: StoryPageViewport): RegionRect {
  const legacy = measureLegacyText(ctx, layer, page, fontFamilyStack, viewport, 1);
  const lineWidth = legacy.widths.reduce((max, width) => Math.max(max, width), 0);
  const fittedWidth = (layer.text ? lineWidth : legacy.fontSize * 4) + .001;
  const { insetX } = textRegionInsets(layer, legacy.fontSize, legacy.lineHeight);
  // Keep inherited width settings. The narrowest box containing the old
  // wrapped lines leaves room to move without reducing its current font size.
  const width = Math.min(1, Math.max(MIN_AUTO_REGION_HEIGHT,
    fittedWidth / Math.max(.01, layer.maxWidthPercent / 100) / page.width,
    (fittedWidth + 2 * insetX) / page.width));
  const frame = { x: 0, y: 0, width, height: 1 };
  const auto = measureRegionText(ctx, { ...layer, rect: frame, autoHeight: true }, page, fontFamilyStack, viewport, 1);
  const measured = layer.legacyFixedFrame ? measureRegionText(ctx,
    { ...layer, rect: auto.rect, autoHeight: false }, page, fontFamilyStack, viewport, 1) : auto;
  const measuredWidth = measured.widths.reduce((max, candidate) => Math.max(max, candidate), 0);
  const alignment = normalizeTextAlignment(layer.alignment);
  const x = (textAnchorAt(legacy.centerX, lineWidth, alignment)
    - textAnchorAt(measured.centerX, measuredWidth, alignment)) / page.width;
  const y = (legacy.bottomY - measured.bottomY) / page.height;
  return { ...measured.rect,
    x: Math.max(0, Math.min(1 - measured.rect.width, x)),
    y: Math.max(0, Math.min(1 - measured.rect.height, y)),
  };
}

/** Normalized editor bounds, including implicit legacy, hidden and empty boxes. */
export function getStoryTextRegionRects(ctx: CanvasRenderingContext2D, page: StoryPage): Record<string, RegionRect> {
  const viewport = { x: 0, y: 0, width: page.width, height: page.height };
  const rects: Record<string, RegionRect> = {};
  ctx.save();
  try {
    for (const layer of [...(page.hiddenTextLayers ?? page.textLayers), ...(page.emptyLegacyTextLayers ?? [])]) {
      const font = getFontFamilyStack(layer.fontFamily);
      const rect = layer.rect
        ? layer.autoHeight === true ? measureRegionText(ctx, layer, page, font, viewport, 1).rect : { ...layer.rect }
        : projectLegacyTextFrame(ctx, layer, page, font, viewport);
      rects[layer.id] = rect;
      if (!layer.rect && layer.id === 'main' && !page.imageLayers) rects['text-1'] = rect;
    }
  } finally {
    ctx.restore();
  }
  return rects;
}

export function layoutStoryPageText(
  ctx: CanvasRenderingContext2D,
  page: StoryPage,
  viewport: StoryPageViewport = { x: 0, y: 0, width: page.width, height: page.height },
): StoryTextLayout[] {
  const scale = Math.min(viewport.width / page.width, viewport.height / page.height);

  return page.textLayers.flatMap(layer => {
    if (!layer.text) return [];

    ctx.save();
    const fontFamilyStack = getFontFamilyStack(layer.fontFamily);
    const measuredRegion = layer.rect
      ? measureRegionText(ctx, layer, page, fontFamilyStack, viewport, scale)
      : undefined;
    const { fontSize, centerX, bottomY, maxWidth, frozenLines, widths, lineHeight } = measuredRegion
      ?? measureLegacyText(ctx, layer, page, fontFamilyStack, viewport, scale);
    ctx.font = `${layer.fontWeight} ${fontSize}px ${fontFamilyStack}`;
    const maxLineWidth = widths.reduce((maximum, width) => Math.max(maximum, width), 0);
    const alignment = normalizeTextAlignment(layer.alignment);
    const anchorX = textAnchorAt(centerX, maxLineWidth, alignment);
    const lines = frozenLines.map((text, lineIndex) => ({
      text,
      x: anchorX,
      y: bottomY - (frozenLines.length - 1 - lineIndex) * lineHeight,
      width: widths[lineIndex],
    }));
    const readability = getStoryTextReadabilityPaint(
      layer.readabilityMode,
      layer.color,
      fontSize,
      layer.readabilityStrength,
      layer.effects,
    );
    const paddingX = readability.backdrop?.paddingX ?? 0;
    const paddingY = readability.backdrop?.paddingY ?? 0;
    const nominalTextHeight = frozenLines.length * lineHeight;
    const textTop = bottomY - nominalTextHeight - (measuredRegion?.extraTop ?? 0);
    const textHeight = nominalTextHeight + (measuredRegion?.extraTop ?? 0) + (measuredRegion?.extraBottom ?? 0);
    const boundWidth = Math.max(1, maxLineWidth);
    const bounds = { x: centerX - boundWidth / 2, y: textTop, width: boundWidth, height: textHeight };
    const backdrop = readability.backdrop && frozenLines.length > 0
      ? {
          kind: readability.backdrop.kind,
          color: readability.backdrop.color,
          x: centerX - (maxLineWidth + paddingX * 2) / 2,
          y: textTop - paddingY + lineHeight * 0.25,
          width: maxLineWidth + paddingX * 2,
          height: textHeight + paddingY * 2,
          paddingX,
          paddingY,
          radius: readability.backdrop.radius,
          feather: readability.backdrop.feather,
          path: null as string | null,
          pigment: undefined as PigmentPass[] | undefined,
        }
      : null;
    if (backdrop?.kind === 'wash') {
      const effects = layer.effects ?? effectsFromLegacyMode('wash', layer.readabilityStrength);
      if (effects.wash_style === 'soft') {
        backdrop.radius = Math.min(backdrop.radius, backdrop.width / 2, backdrop.height / 2);
        backdrop.path = createSoftWashPath(backdrop.x, backdrop.y, backdrop.width, backdrop.height, backdrop.radius);
      } else {
        backdrop.path = createAdaptiveWashPath(backdrop.x, backdrop.y, backdrop.width, backdrop.height,
          alignment === 'center' ? widths : widths.map(() => maxLineWidth), paddingX, effects);
      }
      backdrop.pigment = createPigmentWash(backdrop, effects);
    }
    ctx.restore();

    return [{
      id: layer.id,
      sourceText: layer.text,
      fontFamily: layer.fontFamily,
      fontFamilyStack,
      fontWeight: layer.fontWeight,
      fontSize,
      lineHeight,
      color: layer.color,
      alignment,
      baseline: 'bottom',
      maxWidth,
      lines,
      bounds,
      ...(measuredRegion ? { region: measuredRegion.region, ...(measuredRegion.overflow && { regionOverflow: true }) } : {}),
      stroke: readability.stroke,
      shadow: readability.shadow,
      backdrop,
    }];
  });
}

export function drawStoryPageText(
  ctx: CanvasRenderingContext2D,
  page: StoryPage,
  viewport: StoryPageViewport = { x: 0, y: 0, width: page.width, height: page.height },
  requireFit = false,
): void {
  const layouts = layoutStoryPageText(ctx, page, viewport);
  if (requireFit && layouts.some(layout => layout.regionOverflow)) throw new Error('PUBLICATION_TEXT_REGION_TOO_SMALL');
  layouts.forEach(layout => {
    ctx.save();
    if (layout.region) {
      ctx.beginPath();
      ctx.rect(layout.region.x, layout.region.y, layout.region.width, layout.region.height);
      ctx.clip();
    }
    ctx.font = `${layout.fontWeight} ${layout.fontSize}px ${layout.fontFamilyStack}`;
    ctx.textAlign = layout.alignment;
    ctx.textBaseline = layout.baseline;

    if (layout.backdrop?.kind === 'wash' && layout.backdrop.path) {
      const wash = layout.backdrop;
      drawPigmentWash(ctx, wash, wash.color, wash.pigment ?? [
        { path: layout.backdrop.path, opacity: 1, blur: wash.feather, clip: false },
      ]);
    } else if (layout.backdrop) {
      ctx.fillStyle = layout.backdrop.color;
      drawRoundedRect(
        ctx,
        layout.backdrop.x,
        layout.backdrop.y,
        layout.backdrop.width,
        layout.backdrop.height,
        layout.backdrop.radius,
      );
      ctx.fill();
    }

    if (layout.shadow) {
      ctx.save();
      ctx.strokeStyle = layout.shadow.color;
      ctx.lineWidth = layout.shadow.spread * 2;
      ctx.lineJoin = 'round';
      ctx.shadowColor = layout.shadow.color;
      ctx.shadowBlur = layout.shadow.blur;
      for (const line of layout.lines) {
        ctx.strokeText(line.text, line.x, line.y);
      }
      ctx.restore();
    }

    if (layout.stroke) {
      ctx.strokeStyle = layout.stroke.color;
      ctx.lineWidth = layout.stroke.width;
      ctx.lineJoin = layout.stroke.lineJoin;
      ctx.miterLimit = 2;
      for (const line of layout.lines) {
        ctx.strokeText(line.text, line.x, line.y);
      }
    }

    ctx.fillStyle = layout.color;
    for (const line of layout.lines) {
      ctx.fillText(line.text, line.x, line.y);
    }
    ctx.restore();
  });
}

export function loadImage(source: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const image = new Image();
    image.crossOrigin = 'anonymous';
    const cleanup = () => {
      image.onload = null;
      image.onerror = null;
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      cleanup();
      image.removeAttribute('src');
      reject(signal?.reason);
    };
    image.onload = () => { cleanup(); resolve(image); };
    image.onerror = () => { cleanup(); reject(new Error(`Failed to load image: ${source}`)); };
    signal?.addEventListener('abort', abort, { once: true });
    image.src = source;
  });
}

function hasPixelAdjustments(adjustments: ProAdjustments): boolean {
  return adjustments.brightness !== 0
    || adjustments.exposure !== 0
    || adjustments.highlights !== 0
    || adjustments.shadows !== 0
    || adjustments.contrast !== 0
    || adjustments.saturate !== 0
    || adjustments.temperature !== 0
    || adjustments.tint !== 0
    || (adjustments.remove_white_bg ?? 0) > 0
    || (adjustments.selective_colors?.length ?? 0) > 0;
}

export function boundedRasterSize(width: number, height: number, maxDimension: number): [number, number] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('Invalid page dimensions');
  }
  const ratio = Math.min(1, maxDimension / Math.max(width, height));
  return [Math.max(1, Math.round(width * ratio)), Math.max(1, Math.round(height * ratio))];
}

/** Identical contain/cover, centered scale and local crop offsets for previews and export. */
export function getStoryImageDrawRect(layer: StoryImageLayer, viewport: StoryPageViewport,
  imageWidth: number, imageHeight: number): StoryPageViewport {
  const region = layer.rect ? storyRegionViewport(layer.rect, viewport) : viewport;
  const fit = layer.fit === 'cover' ? Math.max : Math.min;
  const imageScale = fit(region.width / imageWidth, region.height / imageHeight) * layer.scale;
  const width = imageWidth * imageScale;
  const height = imageHeight * imageScale;
  return {
    x: region.x + (region.width - width) / 2 + region.width * layer.offsetX / 100,
    y: region.y + (region.height - height) / 2 + region.height * layer.offsetY / 100,
    width,
    height,
  };
}

export async function renderStoryPageArtworkToCanvas(page: StoryPage, maxDimension?: number, signal?: AbortSignal): Promise<HTMLCanvasElement> {
  signal?.throwIfAborted();
  const canvas = document.createElement('canvas');
  const [width, height] = maxDimension === undefined
    ? [page.width, page.height] : boundedRasterSize(page.width, page.height, maxDimension);
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error(i18n.t('errors.canvasUnavailable'));

  const background = page.imageLayers ? page.backgroundColor : page.image.backgroundColor;
  ctx.fillStyle = !background || background === 'transparent' ? '#ffffff' : background;
  ctx.fillRect(0, 0, width, height);

  const viewport = { x: 0, y: 0, width, height };
  try {
    for (const layer of page.imageLayers ?? [page.image]) {
      signal?.throwIfAborted();
      const region = layer.rect ? storyRegionViewport(layer.rect, viewport) : viewport;
      if (layer.rect && layer.backgroundColor !== 'transparent') {
        ctx.fillStyle = layer.backgroundColor;
        ctx.fillRect(region.x, region.y, region.width, region.height);
      }
      if (layer.source.startsWith('blank://')) continue;
      const image = await loadImage(layer.source, signal);
      const processed = document.createElement('canvas');
      const [imageWidth, imageHeight] = maxDimension === undefined
        ? [image.naturalWidth, image.naturalHeight] : boundedRasterSize(image.naturalWidth, image.naturalHeight, maxDimension);
      processed.width = imageWidth;
      processed.height = imageHeight;
      try {
        const processedCtx = processed.getContext('2d', { willReadFrequently: true });
        if (!processedCtx) throw new Error(i18n.t('errors.canvasUnavailable'));
        processedCtx.drawImage(image, 0, 0, imageWidth, imageHeight);
        if (hasPixelAdjustments(layer.adjustments)) {
          const imageData = processedCtx.getImageData(0, 0, processed.width, processed.height);
          applyProAdjustments(imageData, layer.adjustments);
          processedCtx.putImageData(imageData, 0, 0);
        }
        const draw = getStoryImageDrawRect(layer, viewport, image.naturalWidth, image.naturalHeight);
        ctx.save();
        if (layer.rect) {
          ctx.beginPath();
          ctx.rect(region.x, region.y, region.width, region.height);
          ctx.clip();
        }
        ctx.drawImage(processed, draw.x, draw.y, draw.width, draw.height);
        ctx.restore();
      } finally {
        processed.width = processed.height = 0;
      }
    }
  } catch (error) {
    canvas.width = canvas.height = 0;
    throw error;
  }

  return canvas;
}

export async function renderStoryPageToCanvas(page: StoryPage, maxDimension?: number, signal?: AbortSignal, requireFit = false): Promise<HTMLCanvasElement> {
  const canvas = await renderStoryPageArtworkToCanvas(page, maxDimension, signal);
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error(i18n.t('errors.canvasUnavailable'));
    drawStoryPageText(ctx, page, maxDimension === undefined ? undefined : {
      x: 0, y: 0, width: canvas.width, height: canvas.height,
    }, requireFit);
    return canvas;
  } catch (error) {
    canvas.width = canvas.height = 0;
    throw error;
  }
}

export function getDefaultExportFilename(projectState: ProjectState, suffix = ''): string {
  let filename = '';
  for (const line of (projectState.global_script || '').split('\n')) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('[')) {
      filename = trimmed.substring(0, 30);
      break;
    }
  }

  if (!filename && projectState.project_name.trim() !== 'Untitled') {
    filename = projectState.project_name;
  }

  const safeName = (filename || i18n.t('common.untitled')).replace(/[/\\?%*:|"<>]/g, '-');
  return `${safeName}${suffix}`;
}
