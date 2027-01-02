import { getFontFamilyStack } from '../utils/fonts';
import {
  layoutStoryPageText, renderStoryPageArtworkToCanvas, rotateTextBounds,
  type StoryPage, type StoryTextLayer, type StoryTextLayout,
} from '../utils/storyPageRenderer';

type Rgb = [number, number, number];
type PixelBounds = { left: number; top: number; right: number; bottom: number };

const ARTWORK_SIZE = 512;
const MAX_SAMPLES = 4096;
const MIN_SAMPLE_ALPHA = 224;
const MIN_TINT_CONTRAST = 4.5;

function parseColor(color: string): Rgb | undefined {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return undefined;
  const hex = match[1].length === 3 ? [...match[1]].map(char => char + char).join('') : match[1];
  return [Number.parseInt(hex.slice(0, 2), 16), Number.parseInt(hex.slice(2, 4), 16), Number.parseInt(hex.slice(4, 6), 16)];
}

function relativeLuminance(rgb: Rgb) {
  const [red, green, blue] = rgb.map(channel => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRatio(first: number, second: number) {
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function mixToward(rgb: Rgb, endpoint: number, amount: number): Rgb {
  return rgb.map(channel => Math.round(channel * (1 - amount) + endpoint * amount)) as Rgb;
}

function ensureContrast(tint: Rgb, textLuminance: number, endpoint: number): Rgb {
  if (contrastRatio(relativeLuminance(tint), textLuminance) >= MIN_TINT_CONTRAST) return tint;

  // Keep as much of the sampled hue as possible when the first blend is still too similar
  // to the text. The more contrasting black/white endpoint can always reach this ratio.
  let low = 0;
  let high = 1;
  for (let step = 0; step < 10; step++) {
    const middle = (low + high) / 2;
    const candidate = mixToward(tint, endpoint, middle);
    if (contrastRatio(relativeLuminance(candidate), textLuminance) >= MIN_TINT_CONTRAST) high = middle;
    else low = middle;
  }
  return mixToward(tint, endpoint, high);
}

// Sample one pixel per stratum with deterministic jitter to avoid aliasing repeated patterns.
function samplePosition(index: number, sampleCount: number, pixelCount: number) {
  const start = Math.floor(index * pixelCount / sampleCount);
  const end = Math.floor((index + 1) * pixelCount / sampleCount);
  const hash = Math.imul(index ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  return start + hash % (end - start);
}

function chooseTint(pixels: Uint8ClampedArray, textColor: string, mask?: Uint8Array): string | undefined {
  const text = parseColor(textColor);
  if (!text || !pixels.length || pixels.length % 4 !== 0 || (mask && mask.length !== pixels.length / 4)) return undefined;

  const usable = (offset: number) => pixels[offset + 3] >= MIN_SAMPLE_ALPHA && (!mask || mask[offset / 4] !== 0);
  let pixelCount = 0;
  for (let offset = 0; offset < pixels.length; offset += 4) if (usable(offset)) pixelCount++;
  if (!pixelCount) return undefined;

  const sampleCount = Math.min(pixelCount, MAX_SAMPLES);
  const samples: Array<{ rgb: Rgb; brightness: number }> = [];
  let rank = 0;
  let next = samplePosition(0, sampleCount, pixelCount);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (!usable(offset)) continue;
    if (rank === next) {
      const rgb: Rgb = [pixels[offset], pixels[offset + 1], pixels[offset + 2]];
      samples.push({ rgb, brightness: 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] });
      if (samples.length === sampleCount) break;
      next = samplePosition(samples.length, sampleCount, pixelCount);
    }
    rank++;
  }
  samples.sort((first, second) => first.brightness - second.brightness);

  const textLuminance = relativeLuminance(text);
  const darkBackdrop = contrastRatio(textLuminance, 0) >= contrastRatio(textLuminance, 1);
  // Ignore the extreme tails and use a band from the contrasting side of the local palette.
  const band = samples.slice(Math.floor(sampleCount * (darkBackdrop ? 0.09 : 0.68)),
    Math.ceil(sampleCount * (darkBackdrop ? 0.37 : 0.94)));
  const total: Rgb = [0, 0, 0];
  for (const { rgb } of band) {
    total[0] += rgb[0];
    total[1] += rgb[1];
    total[2] += rgb[2];
  }
  const average: Rgb = [total[0] / band.length, total[1] / band.length, total[2] / band.length];
  const endpoint = darkBackdrop ? 0 : 255;
  const tint = mixToward(average, endpoint, darkBackdrop ? 0.37 : 0.35);
  return `#${ensureContrast(tint, textLuminance, endpoint).map(channel => channel.toString(16).padStart(2, '0')).join('')}`;
}

export function chooseNaturalBackdropTint(pixels: Uint8ClampedArray, textColor: string): string | undefined {
  return chooseTint(pixels, textColor);
}

function paddedTextLines(layout: StoryTextLayout, width: number, height: number): PixelBounds[] {
  if (!Number.isFinite(layout.fontSize) || layout.fontSize <= 0) return [];
  const padding = layout.fontSize * 0.65;
  const rectangles: PixelBounds[] = [];
  for (const line of layout.lines) {
    if (!line.text.trim() || !Number.isFinite(line.x) || !Number.isFinite(line.y)
      || !Number.isFinite(line.width) || line.width <= 0) continue;
    const start = layout.alignment === 'left' ? line.x : layout.alignment === 'right' ? line.x - line.width : line.x - line.width / 2;
    const rotated = rotateTextBounds({ x: start - padding, y: line.y - layout.fontSize - padding,
      width: line.width + padding * 2, height: layout.fontSize + padding * 2 }, layout.rotation);
    const left = Math.max(0, Math.floor(rotated.x));
    const right = Math.min(width, Math.ceil(rotated.x + rotated.width));
    const top = Math.max(0, Math.floor(rotated.y));
    const bottom = Math.min(height, Math.ceil(rotated.y + rotated.height));
    if (left < right && top < bottom) rectangles.push({ left, right, top, bottom });
  }
  return rectangles;
}

function sampleTextRegion(ctx: CanvasRenderingContext2D, layout: StoryTextLayout, width: number, height: number) {
  const rectangles = paddedTextLines(layout, width, height);
  if (!rectangles.length) return undefined;
  const bounds = rectangles.reduce((union, rect) => ({
    left: Math.min(union.left, rect.left), top: Math.min(union.top, rect.top),
    right: Math.max(union.right, rect.right), bottom: Math.max(union.bottom, rect.bottom),
  }));
  const sampleWidth = bounds.right - bounds.left;
  const sampleHeight = bounds.bottom - bounds.top;
  const pixels = ctx.getImageData(bounds.left, bounds.top, sampleWidth, sampleHeight).data;

  // Ragged lines need smaller regions than the paragraph envelope. Count overlapping padded
  // lines once, leaving adjacent artwork outside their actual text anchors out of the palette.
  const mask = new Uint8Array(sampleWidth * sampleHeight);
  for (const rect of rectangles) {
    for (let y = rect.top; y < rect.bottom; y++) {
      const row = (y - bounds.top) * sampleWidth;
      mask.fill(1, row + rect.left - bounds.left, row + rect.right - bounds.left);
    }
  }
  return chooseTint(pixels, layout.color, mask);
}

async function waitForTextFont(layer: StoryTextLayer, signal?: AbortSignal) {
  if (typeof document === 'undefined' || !document.fonts) return;
  const fonts = document.fonts;
  const ready = fonts.load(`${layer.fontWeight} ${layer.fontSize}px ${getFontFamilyStack(layer.fontFamily)}`, layer.text)
    .catch(() => []).then(() => fonts.ready);
  if (!signal) {
    await ready;
    return;
  }

  signal.throwIfAborted();
  let rejectAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(signal.reason);
    signal.addEventListener('abort', rejectAbort, { once: true });
  });
  try {
    await Promise.race([ready, cancelled]);
  } finally {
    if (rejectAbort) signal.removeEventListener('abort', rejectAbort);
  }
}

/** Sample the adjusted, cropped artwork at the existing caption's painted position. */
export async function sampleNaturalBackdropTint(page: StoryPage, layerId: StoryTextLayer['id'], signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted();
  const layer = page.textLayers.find(item => item.id === layerId);
  if (!layer?.text.trim() || !parseColor(layer.color)
      || !(page.imageLayers ?? [page.image]).some(image => image.source && !image.source.startsWith('blank://'))) return undefined;

  let canvas: HTMLCanvasElement | undefined;
  try {
    await waitForTextFont(layer, signal);
    signal?.throwIfAborted();
    canvas = await renderStoryPageArtworkToCanvas(page, ARTWORK_SIZE, signal);
    signal?.throwIfAborted();
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return undefined;
    const layout = layoutStoryPageText(ctx, page, { x: 0, y: 0, width: canvas.width, height: canvas.height })
      .find(item => item.id === layerId);
    const tint = layout && sampleTextRegion(ctx, layout, canvas.width, canvas.height);
    signal?.throwIfAborted();
    return tint;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
