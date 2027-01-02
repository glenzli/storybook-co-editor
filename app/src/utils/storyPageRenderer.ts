import { createPigmentWash, drawPigmentWash, type PigmentPass } from '../text-design/pigment';
import { getStoryTextReadabilityPaint, normalizeStoryTextWidthPercent, normalizeTextReadabilityStrength, resolveTextReadabilityMode, createAdaptiveWashPath, createSoftWashPath, effectsFromLegacyMode } from '../text-design/effects';
export { getStoryTextReadabilityPaint, normalizeStoryTextWidthPercent, normalizeTextReadabilityStrength, resolveTextReadabilityMode, getStrokeColor, getBackdropColor } from '../text-design/effects';
import type {
  CaptionFormatting,
  CaptionStyleSpan,
  ImageAdjustments,
  PageDecoration,
  RegionRect,
  TextEffects,
  PageTextOverride,
  ProjectState,
  PunctuationSpacing,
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
import { canMakeLegacyTextGeometryAutomatic, getPageComposition, getPageRegionText, getPageRegionTextStyle,
  normalizeTextRotation, regionTextKey, requiresPageComposition } from '../project/pageComposition';
import { isPageTextHidden } from '../project/pageSettings';
import { resolveCaptionSpans } from '../story/captionFormatting';
import { visiblePageDecorations } from '../project/decorations';
import { drawDecorations } from '../decorations/renderer';
import { compactApostrophes, fontNeedsNarrowApostrophe, hasCompactablePunctuation, opticalQuoteOffset, shapeCaption, simulatedBoldStroke, wrapStoryText,
  type ShapedCaptionLine, type StoryTextRun } from '../story/storyTextFlow';
export { STORY_TEXT_BOTTOM, STORY_TEXT_LINE_HEIGHT } from '../story/textLayout';
export const STORY_TEXT_DEFAULT_WIDTH_PERCENT = 90;
export const STORY_TEXT_MIN_WIDTH_PERCENT = 30;
export const STORY_TEXT_MAX_WIDTH_PERCENT = 96;
export const STORY_TEXT_DEFAULT_READABILITY_STRENGTH = 55;
const MIN_AUTO_REGION_HEIGHT = 0.01;
const TEXT_REGION_INSET_EM = 0.08;

export interface StoryTextLayer {
  id: string;
  slot?: number;
  role?: 'author';
  rect?: RegionRect;
  rotation?: number;
  autoHeight?: boolean;
  /** An older edition override has a fixed box and shares the height setting. */
  legacyFixedFrame?: true;
  effects?: TextEffects;
  text: string;
  fontFamily: string;
  fontWeight: number;
  simulateBold?: boolean;
  fontSize: number;
  lineHeightFactor?: number;
  punctuationSpacing?: PunctuationSpacing;
  opticalQuoteAlignment?: boolean;
  spans?: CaptionStyleSpan[];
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
  decorations?: PageDecoration[];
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
  runs?: StoryTextRun[];
}

export interface StoryTextLayout {
  id: StoryTextLayer['id'];
  sourceText: string;
  displayText?: string;
  fontFamily: string;
  fontFamilyStack: string;
  fontWeight: number;
  boldStroke?: number;
  fontSize: number;
  lineHeight: number;
  color: string;
  alignment: TextAlignment;
  baseline: 'bottom';
  maxWidth: number;
  lines: StoryTextLineLayout[];
  bounds: StoryPageViewport;
  region?: StoryPageViewport;
  rotation?: { degrees: number; x: number; y: number };
  /** The text-box clip when required. The page clips outlying paint otherwise. */
  clip?: StoryPageViewport;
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
  simulateBold?: boolean;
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
    ...((overrides?.simulate_bold ?? settings?.simulate_bold) && { simulateBold: true }),
    fontSize: overrides?.font_size || settings?.font_size || defaultFontSize,
    lineHeightFactor: normalizeStoryTextLineHeight(overrides?.line_height ?? settings?.line_height),
  };
}

export function resolvePunctuationSpacing(settings?: TextSettings, overrides?: PageTextOverride): PunctuationSpacing {
  if (overrides?.punctuation_spacing) return overrides.punctuation_spacing;
  if (overrides?.compact_apostrophes !== undefined) return overrides.compact_apostrophes ? 'apostrophes' : 'font';
  return settings?.punctuation_spacing ?? (settings?.compact_apostrophes === false ? 'font' : 'apostrophes');
}

function buildTextLayer(
  id: StoryTextLayer['id'],
  text: string,
  settings: TextSettings | undefined,
  defaultFontSize: number,
  overrides?: PageTextOverride,
  formatting?: CaptionFormatting,
): StoryTextLayer {
  const readabilityMode = overrides?.readability_mode ?? resolveTextReadabilityMode(settings);
  const spans = resolveCaptionSpans(formatting, text);
  return {
    id,
    text,
    ...resolveStoryTextTypography(settings, defaultFontSize, overrides),
    punctuationSpacing: resolvePunctuationSpacing(settings, overrides),
    opticalQuoteAlignment: overrides?.optical_quote_alignment ?? settings?.optical_quote_alignment,
    ...(spans.length > 0 && { spans }),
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
  const sources = imageSources ?? (resolveImageSource
    ? projectState.visible_images.map(source => source.startsWith('blank://') ? source : resolveImageSource(source))
    : projectState.visible_images);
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
            ...buildTextLayer(region.id, text, settings, region.role === 'author' ? 16 : defaultFontSize, overrides,
              projectState.region_text_overrides?.[regionTextKey(pageId, region.id)]?.formatting),
            slot: region.slot,
            role: region.role,
            ...(region.rotation && { rotation: region.rotation }),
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
          ...(composition.decorations?.length && { decorations: composition.decorations.map(layer => ({ ...layer,
            ...(layer.source && { source: resolveSource(layer.source) }),
          })) }),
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
    const layers = [buildTextLayer('main', parsed.pageText.get(index) ?? '', settings, defaultFontSize, pageOverride,
      projectState.region_text_overrides?.[regionTextKey(pageId, 'text-1')]?.formatting)];
    if (role === 'cover') layers.push(buildTextLayer('author', author, projectState.author_text_settings, 16, undefined,
      projectState.region_text_overrides?.[regionTextKey(pageId, 'author')]?.formatting));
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

export function intersectStoryViewports(rect: StoryPageViewport, page: StoryPageViewport): StoryPageViewport {
  const x = Math.max(page.x, rect.x);
  const y = Math.max(page.y, rect.y);
  const right = Math.min(page.x + page.width, rect.x + rect.width);
  const bottom = Math.min(page.y + page.height, rect.y + rect.height);
  return {
    x, y,
    width: x === rect.x && right === rect.x + rect.width ? rect.width : Math.max(0, right - x),
    height: y === rect.y && bottom === rect.y + rect.height ? rect.height : Math.max(0, bottom - y),
  };
}

function measureCaptionLines(ctx: CanvasRenderingContext2D, layer: StoryTextLayer, fontSize: number,
  lineHeight: number, maxWidth: number, allowGraphemeFallback: boolean) {
  if (layer.spans?.length || layer.punctuationSpacing === 'compact' && hasCompactablePunctuation(layer.text)) {
    const rich = shapeCaption(ctx, layer, fontSize, lineHeight, maxWidth, allowGraphemeFallback);
    if (layer.spans?.length || rich.punctuationTrimmed) {
      return { displayText: rich.displayText, frozenLines: rich.lines.map(line => line.text),
        widths: rich.lines.map(line => line.width), textHeight: rich.height, richLines: rich.lines, metrics: [] };
    }
  }
  const displayText = layer.punctuationSpacing !== 'font' && layer.text.includes('’') && fontNeedsNarrowApostrophe(ctx)
    ? compactApostrophes(layer.text, () => true) : layer.text;
  const frozenLines = wrapStoryText(displayText, maxWidth, (start, end) => ctx.measureText(displayText.slice(start, end)).width,
    allowGraphemeFallback).map(({ start, end }) => displayText.slice(start, end));
  const metrics = frozenLines.map(line => ctx.measureText(line));
  return { displayText, frozenLines, widths: metrics.map(metric => metric.width),
    textHeight: frozenLines.length * lineHeight, richLines: undefined, metrics };
}

function scaleShapedLines(lines: ShapedCaptionLine[], scale: number): ShapedCaptionLine[] {
  if (scale === 1) return lines;
  return lines.map(line => ({
    ...line, width: line.width * scale, baseline: line.baseline * scale, descent: line.descent * scale, opticalOffset: line.opticalOffset * scale,
    runs: line.runs.map(run => ({ ...run, x: run.x * scale, y: run.y * scale, fontSize: run.fontSize * scale, boldStroke: run.boldStroke * scale })),
  }));
}

function measureLegacyText(ctx: CanvasRenderingContext2D, layer: StoryTextLayer, page: StoryPage,
  fontFamilyStack: string, viewport: StoryPageViewport, scale: number) {
  const fontSize = layer.fontSize * scale;
  const lineHeight = fontSize * normalizeStoryTextLineHeight(layer.lineHeightFactor);
  ctx.font = `${layer.fontWeight} ${fontSize}px ${fontFamilyStack}`;
  const maxWidth = Math.max(1, page.width * (layer.maxWidthPercent / 100) * scale);
  return {
    ...measureCaptionLines(ctx, layer, fontSize, lineHeight, maxWidth, true),
    fontSize, lineHeight, maxWidth,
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
    const inset = fontSize * TEXT_REGION_INSET_EM;
    const maxWidth = Math.max(1, Math.min(logicalWidth * layer.maxWidthPercent / 100, logicalWidth - inset * 2));
    const measured = measureCaptionLines(ctx, layer, fontSize, lineHeight, maxWidth, false);
    const { metrics, widths, textHeight } = measured;
    const maxLineWidth = widths.reduce((maximum, width) => Math.max(maximum, width), 0);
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
    const requiredHeight = textHeight + extraTop + extraBottom + inset * 2;
    const fits = maxLineWidth <= maxWidth && maxLineWidth + inset * 2 <= logicalWidth
      && requiredHeight <= logicalHeight;
    return { ...measured, fontSize, lineHeight, maxWidth, maxLineWidth, inset, extraTop, extraBottom, requiredHeight, fits };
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
    displayText: result.displayText,
    textHeight: result.textHeight * scale,
    richLines: result.richLines && scaleShapedLines(result.richLines, scale),
    frozenLines: result.frozenLines,
    widths: result.widths.map(width => width * scale),
    centerX,
    extraTop: result.extraTop * scale,
    extraBottom: result.extraBottom * scale,
    // Automatic text stays attached to its top edge even on overflow, so the
    // editor can show the first lines without shifting them above their box.
    bottomY: autoHeight ? region.y + (result.inset + result.extraTop + result.textHeight) * scale
      : region.y + region.height - result.inset * scale,
  };
}

/** Derive a legal editor frame whose explicit layout retains the old anchor and baseline. */
function projectLegacyTextFrame(ctx: CanvasRenderingContext2D, layer: StoryTextLayer, page: StoryPage,
  fontFamilyStack: string, viewport: StoryPageViewport): RegionRect {
  const legacy = measureLegacyText(ctx, layer, page, fontFamilyStack, viewport, 1);
  const lineWidth = legacy.widths.reduce((max, width) => Math.max(max, width), 0);
  const fittedWidth = (layer.text ? lineWidth : legacy.fontSize * 4) + .001;
  const inset = legacy.fontSize * TEXT_REGION_INSET_EM;
  // Keep inherited width settings. The narrowest box containing the old
  // wrapped lines leaves room to move without reducing its current font size.
  const width = Math.min(1, Math.max(MIN_AUTO_REGION_HEIGHT,
    fittedWidth / Math.max(.01, layer.maxWidthPercent / 100) / page.width,
    (fittedWidth + 2 * inset) / page.width));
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
    const degrees = normalizeTextRotation(layer.rotation);
    // The projected legacy frame is also the one used for hit testing. Its
    // center rotates the existing glyphs without activating explicit reflow.
    const frame = degrees ? measuredRegion?.region ?? storyRegionViewport(projectLegacyTextFrame(ctx, layer, page,
      fontFamilyStack, { x: 0, y: 0, width: page.width, height: page.height }), viewport) : undefined;
    const { fontSize, centerX, bottomY, maxWidth, displayText, frozenLines, widths, lineHeight, textHeight: nominalTextHeight, richLines } = measuredRegion
      ?? measureLegacyText(ctx, layer, page, fontFamilyStack, viewport, scale);
    ctx.font = `${layer.fontWeight} ${fontSize}px ${fontFamilyStack}`;
    ctx.textAlign = 'left';
    const maxLineWidth = widths.reduce((maximum, width) => Math.max(maximum, width), 0);
    const alignment = normalizeTextAlignment(layer.alignment);
    const anchorX = textAnchorAt(centerX, maxLineWidth, alignment);
    const textTop = bottomY - nominalTextHeight - (measuredRegion?.extraTop ?? 0);
    const lines = frozenLines.map((text, lineIndex): StoryTextLineLayout => {
      const rich = richLines?.[lineIndex];
      const quoteOffset = layer.opticalQuoteAlignment && alignment === 'left' ? rich?.opticalOffset ?? opticalQuoteOffset(ctx, text) : 0;
      const x = anchorX - quoteOffset;
      const width = widths[lineIndex];
      if (!rich) return { text, x, y: bottomY - (frozenLines.length - 1 - lineIndex) * lineHeight, width };
      const left = alignment === 'center' ? x - width / 2 : alignment === 'right' ? x - width : x;
      const baseline = textTop + rich.baseline;
      return { text, x, y: baseline + rich.descent, width,
        runs: rich.runs.map(run => ({ ...run, x: left + run.x, y: baseline + run.y })) };
    });
    const readability = getStoryTextReadabilityPaint(
      layer.readabilityMode,
      layer.color,
      fontSize,
      layer.readabilityStrength,
      layer.effects,
    );
    const paddingX = readability.backdrop?.paddingX ?? 0;
    const paddingY = readability.backdrop?.paddingY ?? 0;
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
    // A fitted text box can paint a soft edge into the page around it. Keep the
    // box clip for overflowing drafts so they can still be edited in place.
    const clip = measuredRegion && (measuredRegion.overflow || (!backdrop && !readability.shadow)) ? measuredRegion.region : undefined;
    ctx.restore();

    return [{
      id: layer.id,
      sourceText: layer.text,
      ...(displayText !== layer.text && { displayText }),
      fontFamily: layer.fontFamily,
      fontFamilyStack,
      fontWeight: layer.fontWeight,
      ...(layer.simulateBold && !richLines && { boldStroke: simulatedBoldStroke(fontSize) }),
      fontSize,
      lineHeight,
      color: layer.color,
      alignment,
      baseline: 'bottom',
      maxWidth,
      lines,
      bounds,
      ...(measuredRegion ? { region: measuredRegion.region, ...(measuredRegion.overflow && { regionOverflow: true }) } : {}),
      ...(frame && { rotation: { degrees, x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 } }),
      ...(clip && { clip }),
      stroke: readability.stroke,
      shadow: readability.shadow,
      backdrop,
    }];
  });
}

export function rotateTextBounds(bounds: StoryPageViewport, rotation: StoryTextLayout['rotation']): StoryPageViewport {
  if (!rotation) return bounds;
  const radians = rotation.degrees * Math.PI / 180;
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  const dx = bounds.x + bounds.width / 2 - rotation.x;
  const dy = bounds.y + bounds.height / 2 - rotation.y;
  const width = Math.abs(cosine) * bounds.width + Math.abs(sine) * bounds.height;
  const height = Math.abs(sine) * bounds.width + Math.abs(cosine) * bounds.height;
  return { x: rotation.x + cosine * dx - sine * dy - width / 2,
    y: rotation.y + sine * dx + cosine * dy - height / 2, width, height };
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
    let clip = layout.clip;
    if (layout.rotation) {
      const { degrees, x, y } = layout.rotation;
      ctx.beginPath();
      ctx.rect(viewport.x, viewport.y, viewport.width, viewport.height);
      ctx.clip();
      ctx.translate(x, y);
      ctx.rotate(degrees * Math.PI / 180);
      ctx.translate(-x, -y);
    } else if (layout.region) {
      clip = clip ? intersectStoryViewports(clip, viewport) : viewport;
    }
    if (clip) {
      ctx.beginPath();
      ctx.rect(clip.x, clip.y, clip.width, clip.height);
      ctx.clip();
    }
    ctx.font = `${layout.fontWeight} ${layout.fontSize}px ${layout.fontFamilyStack}`;
    ctx.textAlign = layout.alignment;
    ctx.textBaseline = layout.baseline;
    const paintText = (paint: (text: string, x: number, y: number, boldStroke: number, color: string) => void) => {
      for (const line of layout.lines) {
        if (!line.runs) {
          paint(line.text, line.x, line.y, layout.boldStroke ?? 0, layout.color);
          continue;
        }
        for (const run of line.runs) {
          ctx.font = `${run.fontWeight} ${run.fontSize}px ${run.fontFamilyStack}`;
          ctx.textBaseline = 'alphabetic';
          ctx.textAlign = 'left';
          ctx.direction = run.direction;
          paint(run.text, run.x, run.y, run.boldStroke, run.color ?? layout.color);
        }
      }
    };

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
      ctx.lineJoin = 'round';
      ctx.shadowColor = layout.shadow.color;
      ctx.shadowBlur = layout.shadow.blur;
      const spread = layout.shadow.spread * 2;
      paintText((text, x, y, boldStroke) => { ctx.lineWidth = spread + boldStroke; ctx.strokeText(text, x, y); });
      ctx.restore();
    }

    if (layout.stroke) {
      ctx.strokeStyle = layout.stroke.color;
      ctx.lineJoin = layout.stroke.lineJoin;
      ctx.miterLimit = 2;
      const outline = layout.stroke.width;
      paintText((text, x, y, boldStroke) => { ctx.lineWidth = outline + boldStroke; ctx.strokeText(text, x, y); });
    }

    ctx.lineJoin = 'round';
    paintText((text, x, y, boldStroke, color) => {
      if (boldStroke) {
        ctx.strokeStyle = color;
        ctx.lineWidth = boldStroke;
        ctx.strokeText(text, x, y);
      }
      ctx.fillStyle = color;
      ctx.fillText(text, x, y);
    });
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
  const { layers: decorations, replacesArt } = visiblePageDecorations(page.decorations);
  try {
    for (const layer of replacesArt ? [] : page.imageLayers ?? [page.image]) {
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
    if (decorations.length) await drawDecorations(ctx, decorations, width, height, signal);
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
