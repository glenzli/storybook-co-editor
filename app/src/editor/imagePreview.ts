import { applyProAdjustments, type ProAdjustments } from '../utils/imageProcessor';

export interface ThumbnailRequest {
  src: string;
  adjustments?: ProAdjustments;
  scale: number;
  offsetX: number;
  offsetY: number;
  bgColor: string;
}

/** Each load owns its cancellation state, including callbacks already queued by a WebView. */
export function loadPreviewImage(
  src: string,
  onLoad: (image: HTMLImageElement) => void,
  onError?: (image: HTMLImageElement) => void,
): () => void {
  let active = true;
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.onload = () => { if (active) onLoad(image); };
  image.onerror = () => { if (active) onError?.(image); };
  image.src = src;
  return () => {
    active = false;
    image.onload = null;
    image.onerror = null;
  };
}

/** Bound both axes: a narrow panorama/portrait must not allocate a full-height canvas. */
export function thumbnailSize(width: number, height: number): [number, number] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('Invalid preview dimensions');
  }
  const factor = Math.min(1, 480 / Math.max(width, height));
  return [Math.max(1, Math.round(width * factor)), Math.max(1, Math.round(height * factor))];
}

export function renderThumbnail(image: HTMLImageElement, request: ThumbnailRequest): string {
  const [width, height] = thumbnailSize(image.naturalWidth || image.width, image.naturalHeight || image.height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Preview canvas unavailable');
    if (request.bgColor && request.bgColor !== 'transparent') {
      context.fillStyle = request.bgColor;
      context.fillRect(0, 0, width, height);
    }
    context.save();
    context.translate(width / 2, height / 2);
    context.scale(request.scale, request.scale);
    context.translate(-width / 2 + request.offsetX / 100 * width, -height / 2 + request.offsetY / 100 * height);
    context.drawImage(image, 0, 0, width, height);
    context.restore();

    const adjustments = request.adjustments;
    if (adjustments && (
      adjustments.brightness !== 0 || adjustments.exposure !== 0 ||
      adjustments.highlights !== 0 || adjustments.shadows !== 0 ||
      adjustments.contrast !== 0 || adjustments.saturate !== 0 ||
      adjustments.temperature !== 0 || adjustments.tint !== 0 ||
      (adjustments.remove_white_bg ?? 0) > 0 ||
      (adjustments.selective_colors?.length ?? 0) > 0
    )) {
      const pixels = context.getImageData(0, 0, width, height);
      applyProAdjustments(pixels, adjustments);
      context.putImageData(pixels, 0, 0);
    }
    return canvas.toDataURL('image/png');
  } finally {
    // The data URL owns the result; release the temporary raster immediately.
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** A count limit alone doesn't bound PNG data URLs. Account conservatively for UTF-16 strings. */
export class ThumbnailCache {
  private readonly entries = new Map<string, string>();
  private bytes = 0;

  constructor(private readonly maxBytes = 32 * 1024 * 1024, private readonly maxEntries = 200) {}

  get(key: string): string | undefined {
    const value = this.entries.get(key);
    if (value !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: string): void {
    const previous = this.entries.get(key);
    if (previous !== undefined) {
      this.bytes -= (key.length + previous.length) * 2;
      this.entries.delete(key);
    }
    const size = (key.length + value.length) * 2;
    if (size > this.maxBytes || this.maxEntries < 1) return;
    this.entries.set(key, value);
    this.bytes += size;
    while (this.bytes > this.maxBytes || this.entries.size > this.maxEntries) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.bytes -= (oldest[0].length + oldest[1].length) * 2;
    }
  }
}
