import type { PageDecoration } from '../project/model';
import { normalizeTextRotation } from '../project/pageComposition';
import { decorationBrushSource } from './brush';
import { DECORATION_PATHS } from './presets';

function loadDecorationImage(source: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const image = new Image();
    image.crossOrigin = 'anonymous';
    const cleanup = () => signal?.removeEventListener('abort', cancel);
    const cancel = () => { cleanup(); image.src = ''; reject(signal?.reason); };
    image.onload = () => { cleanup(); resolve(image); };
    image.onerror = () => { cleanup(); reject(new Error('DECORATION_IMAGE_UNAVAILABLE')); };
    signal?.addEventListener('abort', cancel, { once: true });
    image.src = source;
  });
}

export async function drawDecorations(ctx: CanvasRenderingContext2D, decorations: readonly PageDecoration[], width: number, height: number,
  signal?: AbortSignal) {
  for (const layer of decorations) {
    signal?.throwIfAborted();
    const rect = layer.rect;
    const w = rect.width * width;
    const h = rect.height * height;
    const brush = !layer.source && (layer.stroke_variation || layer.brush_texture) ? layer.shape : undefined;
    const source = layer.source || (brush ? decorationBrushSource(brush, layer, w, h) : undefined);
    const image = source ? await loadDecorationImage(source, signal) : undefined;
    ctx.save();
    try {
      ctx.globalAlpha = layer.opacity ?? 1;
      ctx.translate(rect.x * width + w / 2, rect.y * height + h / 2);
      const rotation = normalizeTextRotation(layer.rotation);
      if (rotation) ctx.rotate(rotation * Math.PI / 180);
      if (image && brush) {
        ctx.drawImage(image, -w / 2, -h / 2, w, h);
      } else if (image) {
        const scale = Math.min(w / image.naturalWidth, h / image.naturalHeight);
        const width = scale * image.naturalWidth;
        const height = scale * image.naturalHeight;
        ctx.drawImage(image, -width / 2, -height / 2, width, height);
      } else if (layer.shape) {
        ctx.translate(-w / 2, -h / 2);
        ctx.scale(w / 100, h / 100);
        // SVG clips to the same object viewport, including wide strokes.
        ctx.clip(new Path2D('M0 0H100V100H0Z'));
        ctx.strokeStyle = layer.color ?? '#252525';
        ctx.lineWidth = layer.stroke_width ?? 5;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.stroke(new Path2D(DECORATION_PATHS[layer.shape]));
      }
    } finally {
      ctx.restore();
    }
  }
}

/** Paint receives the local object on transparency. Placement and opacity stay with the Storybook layer. */
export async function renderDecorationInput(layer: PageDecoration, width: number, height: number): Promise<HTMLCanvasElement> {
  const canvas = document.createElement('canvas');
  const w = width * layer.rect.width;
  const h = height * layer.rect.height;
  const scale = Math.min(3072 / Math.max(w, h), Math.max(2, 768 / Math.max(w, h)));
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('DECORATION_IMAGE_UNAVAILABLE');
  await drawDecorations(ctx, [{ ...layer, opacity: 1, rotation: 0, rect: { x: 0, y: 0, width: 1, height: 1 } }],
    canvas.width, canvas.height);
  return canvas;
}
