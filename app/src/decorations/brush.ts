import type { DecorationShape, PageDecoration } from '../project/model';
import { DECORATION_PATHS } from './presets';

type BrushSample = { x: number; y: number; nx: number; ny: number };
type BrushStroke = { closed: boolean; length: number; samples: BrushSample[] };
const strokeSamples = new Map<DecorationShape, BrushStroke[]>();
const DRY_BRUSH = `<filter id="dry-brush" filterUnits="userSpaceOnUse" x="0" y="0" width="100" height="100" color-interpolation-filters="sRGB">
    <feTurbulence type="fractalNoise" baseFrequency=".56 .74" numOctaves="2" seed="27" result="grain"/>
    <feColorMatrix in="grain" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 3.9 0 -.72" result="ink"/>
    <feComposite in="SourceGraphic" in2="ink" operator="in"/>
  </filter>`;

function sampleStrokes(shape: DecorationShape): BrushStroke[] {
  const cached = strokeSamples.get(shape);
  if (cached) return cached;
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  // Presets use an absolute M for every separate mark. Sample each mark without joining the gaps.
  const strokes = (DECORATION_PATHS[shape].match(/M[^M]+/g) ?? []).map(data => {
    const closed = data.trimEnd().endsWith('Z');
    path.setAttribute('d', data);
    const length = path.getTotalLength();
    const steps = Math.max(3, Math.ceil(length / 1.35));
    const points = Array.from({ length: closed ? steps : steps + 1 }, (_, index) => path.getPointAtLength(length * index / steps));
    const last = points.length - 1;
    const samples = points.map(({ x, y }, index) => {
      const previous = points[index > 0 ? index - 1 : closed ? last : 0];
      const next = points[index < last ? index + 1 : closed ? 0 : last];
      const dx = next.x - previous.x;
      const dy = next.y - previous.y;
      const tangent = Math.hypot(dx, dy) || 1;
      return { x, y, nx: -dy / tangent, ny: dx / tangent };
    });
    return { closed, length, samples };
  });
  strokeSamples.set(shape, strokes);
  return strokes;
}

const rounded = (value: number) => Math.round(value * 100) / 100;

function brushPoints({ closed, length, samples }: BrushStroke, strokeWidth: number, phase: number) {
  const variation = Math.min(1, length / 24);
  const movement = Math.min(1.65, strokeWidth * .38) * variation;
  const waves = Math.max(1, Math.round(length / 48));
  const steps = closed ? samples.length : samples.length - 1;
  return samples.map(({ x, y, nx, ny }, index) => {
    const t = index / steps;
    const turn = t * Math.PI * 2;
    const tip = closed ? 1 : Math.sin(t * Math.PI) ** .55;
    const pressure = 1 + variation * (.29 * Math.sin(turn * 2 + phase) + .13 * Math.sin(turn * 3 + phase * .6));
    const wobble = movement * tip * (.78 * Math.sin(turn * waves + phase) + .22 * Math.sin(turn * (waves + 3) + phase * .4));
    return { coordinates: `${rounded(x + nx * wobble)} ${rounded(y + ny * wobble)}`,
      pressure: pressure * (closed ? 1 : .56 + .44 * tip) };
  });
}

function brushMarks(shape: DecorationShape, strokeWidth: number): string {
  const marks = new Map<number, string[]>();
  sampleStrokes(shape).forEach((stroke, index) => {
    const points = brushPoints(stroke, strokeWidth, .4 + index * 1.8);
    if (stroke.closed) points.push(points[0]);
    for (let i = 1; i < points.length; i += 1) {
      const from = points[i - 1];
      const to = points[i];
      // Nearby widths share a path. Overlapping round caps keep sharp joins and loops continuous.
      const pressure = Math.round((from.pressure + to.pressure) * 10) / 20;
      const bucket = marks.get(pressure) ?? [];
      bucket.push(`M${from.coordinates}L${to.coordinates}`);
      marks.set(pressure, bucket);
    }
  });
  return [...marks].map(([pressure, segments]) =>
    `<path d="${segments.join('')}" stroke-width="${rounded(pressure * strokeWidth)}"/>`).join('');
}

/** Both the editor and raster exports render this brush in the decoration's local coordinates. */
export function decorationBrushSource(shape: DecorationShape,
  style: Pick<PageDecoration, 'color' | 'stroke_width' | 'stroke_variation' | 'brush_texture'>,
  width = 100, height = 100): string {
  const color = style.color && /^#[0-9a-f]{6}$/i.test(style.color) ? style.color : '#252525';
  const strokeWidth = Math.min(24, Math.max(.5, style.stroke_width ?? 5));
  const strokes = style.stroke_variation ? brushMarks(shape, strokeWidth)
    : `<path d="${DECORATION_PATHS[shape]}" stroke-width="${strokeWidth}"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.max(1, Math.round(width))}" height="${Math.max(1, Math.round(height))}"
    viewBox="0 0 100 100" preserveAspectRatio="none">
    ${style.brush_texture ? DRY_BRUSH : ''}
    <g fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round"
      ${style.brush_texture ? 'filter="url(#dry-brush)"' : ''}>${strokes}</g>
  </svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
