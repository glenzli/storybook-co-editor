import type { TextEffects } from '../project/model';
import { normalizeEffects } from './effects';

/** Frozen paint passes shared by SVG previews and Canvas/PDF rendering. */
export interface PigmentPass {
  path: string;
  opacity: number;
  blur: number;
  clip: boolean;
  strokeWidth?: number;
}
interface WashGeometry {
  x: number; y: number; width: number; height: number;
  paddingX: number; feather: number; path: string | null;
}

export function createPigmentWash(wash: WashGeometry, raw: TextEffects): PigmentPass[] {
  if (!wash.path || wash.width <= 0 || wash.height <= 0) return [];
  const effects = normalizeEffects(raw);
  if (effects.wash_style === 'soft') {
    if (effects.strength === 0) return [];
    return [
      { path: wash.path, opacity: 0.27, blur: wash.feather * 1.75, clip: false },
      { path: wash.path, opacity: 0.92, blur: wash.feather, clip: false },
    ];
  }
  let seed = effects.seed >>> 0;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const { x, y, width: w, height: h } = wash;
  const unit = Math.min(h, wash.paddingX * 3);
  const rough = effects.roughness / 100;
  // Both coats share one contour, so long paragraphs cannot produce overlapping slabs.
  const passes: PigmentPass[] = [
    { path: wash.path, opacity: 0.24, blur: wash.feather * 2, clip: false },
    { path: wash.path, opacity: 0.92, blur: wash.feather, clip: false },
  ];
  const ellipse = (cx: number, cy: number, rx: number, ry: number) =>
    `M${cx - rx} ${cy}a${rx} ${ry} 0 1 0 ${rx * 2} 0a${rx} ${ry} 0 1 0 ${-rx * 2} 0Z`;
  // Slight pigment variation belongs at the wet edge, outside the quiet reading surface.
  for (let i = 0; i < 12; i++) {
    const cx = x + random() * w;
    const cy = y + (i % 2 ? 0.91 : 0.09) * h + (random() - 0.5) * h * 0.18;
    passes.push({ path: ellipse(cx, cy, w * (0.035 + random() * 0.08), unit * (0.1 + random() * 0.12)),
      opacity: 0.015 + random() * rough * 0.045, blur: unit * 0.12, clip: true });
  }
  // Broken edge accumulation is softly clipped; it must never look like an outline.
  passes.push({ path: wash.path, opacity: 0.025 + rough * 0.035,
    blur: Math.max(wash.feather, unit * 0.04), clip: true, strokeWidth: unit * 0.04 });
  let grains = '';
  for (let i = 0; i < 320; i++) {
    const cx = x + random() * w, t = random();
    const cy = y + t * h;
    if (t > 0.22 && t < 0.78 && random() < 0.82) continue;
    const radius = unit * (0.003 + random() * 0.007);
    grains += ellipse(cx, cy, radius, radius * 0.65);
  }
  passes.push({ path: grains, opacity: 0.012 + rough * 0.018, blur: unit * 0.006, clip: true });
  return passes;
}

function configureShadowOnlyBlur(ctx: CanvasRenderingContext2D, wash: WashGeometry, color: string, pass: PigmentPass) {
  const transform = ctx.getTransform();
  const centerX = transform.a * (wash.x + wash.width / 2)
    + transform.c * (wash.y + wash.height / 2) + transform.e;
  const strokeMargin = (pass.strokeWidth ?? 0) * Math.max(1, ctx.miterLimit);
  // All wash passes are within the parent contour or its nearby pigment edge.
  // Conservatively bound their transformed extent, including any stroke.
  const extent = Math.abs(transform.a) * (wash.width + strokeMargin)
    + Math.abs(transform.c) * (wash.height + strokeMargin);
  const shift = Math.max(1, Math.ceil(ctx.canvas.width - centerX + extent + 2));
  // WebKit Canvas shadows use device pixels and a blur radius of approximately
  // twice the Gaussian sigma. Move the opaque shape off-canvas and bring only
  // its colored shadow back to the original coordinates.
  ctx.setTransform(transform.a, transform.b, transform.c, transform.d, transform.e + shift, transform.f);
  ctx.shadowOffsetX = -shift;
  ctx.shadowOffsetY = 0;
  ctx.shadowBlur = pass.blur * 2;
  ctx.shadowColor = color;
  ctx.fillStyle = '#000000';
  ctx.strokeStyle = '#000000';
}

export function drawPigmentWash(ctx: CanvasRenderingContext2D, wash: WashGeometry, color: string, passes: PigmentPass[]): void {
  if (!wash.path) return;
  const supportsFilter = 'filter' in ctx;
  for (const pass of passes) {
    ctx.save();
    if (pass.clip) ctx.clip(new Path2D(wash.path));
    ctx.globalAlpha *= pass.opacity;
    if (pass.blur > 0 && !supportsFilter) {
      configureShadowOnlyBlur(ctx, wash, color, pass);
    } else {
      if (supportsFilter) ctx.filter = `blur(${pass.blur}px)`;
      ctx.fillStyle = color;
      ctx.strokeStyle = color;
    }
    if (pass.strokeWidth) {
      ctx.lineWidth = pass.strokeWidth;
      ctx.stroke(new Path2D(pass.path));
    } else ctx.fill(new Path2D(pass.path));
    ctx.restore();
  }
}
