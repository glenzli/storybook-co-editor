import type { TextEffects, TextReadabilityMode, TextSettings } from '../project/model';
import type { StoryTextReadabilityPaint } from '../utils/storyPageRenderer';
const STORY_TEXT_DEFAULT_READABILITY_STRENGTH = 55;
const DEFAULT_WASH_FEATHER = 80;
const STORY_TEXT_DEFAULT_WIDTH_PERCENT = 90;
const STORY_TEXT_MIN_WIDTH_PERCENT = 30;
const STORY_TEXT_MAX_WIDTH_PERCENT = 96;
function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function isTextReadabilityMode(value: unknown): value is TextReadabilityMode {
  return value === 'none'
    || value === 'outline'
    || value === 'halo'
    || value === 'wash'
    || value === 'panel';
}

export function resolveTextReadabilityMode(settings?: TextSettings): TextReadabilityMode {
  if (isTextReadabilityMode(settings?.readability_mode)) return settings.readability_mode;
  if (settings?.has_backdrop) return 'panel';
  return settings?.has_shadow === false ? 'none' : 'outline';
}

export function normalizeTextReadabilityStrength(value?: number): number {
  return Number.isFinite(value) ? clamp(value!, 0, 100) : STORY_TEXT_DEFAULT_READABILITY_STRENGTH;
}

export function normalizeStoryTextWidthPercent(value?: number): number {
  return clamp(
    value ?? STORY_TEXT_DEFAULT_WIDTH_PERCENT,
    STORY_TEXT_MIN_WIDTH_PERCENT,
    STORY_TEXT_MAX_WIDTH_PERCENT,
  );
}

function getTextBrightness(hexColor: string): number {
  let hex = hexColor.replace('#', '');
  if (hex.length === 3) hex = hex.split('').map(char => char + char).join('');
  const red = Number.parseInt(hex.substring(0, 2), 16) || 0;
  const green = Number.parseInt(hex.substring(2, 4), 16) || 0;
  const blue = Number.parseInt(hex.substring(4, 6), 16) || 0;
  return ((red * 299) + (green * 587) + (blue * 114)) / 1000;
}

function getContrastRgba(hexColor: string, alpha: number, warm: boolean): string {
  if (getTextBrightness(hexColor) >= 128) {
    return `rgba(${warm ? '18,32,46' : '0,0,0'},${alpha.toFixed(3)})`;
  }
  return `rgba(${warm ? '255,250,235' : '255,255,255'},${alpha.toFixed(3)})`;
}

export function getDefaultBackdropTint(textColor: string, kind: 'wash' | 'panel' = 'wash'): string {
  if (getTextBrightness(textColor) < 128) return '#ffffff';
  return kind === 'wash' ? '#12202e' : '#000000';
}

export function getDefaultNaturalBackdropTint(textColor: string): string {
  return getTextBrightness(textColor) < 128 ? '#f9f3e9' : '#302820';
}

function tintedRgba(tint: string, alpha: number): string {
  const rgb = tint.slice(1).match(/../g)!.map(value => parseInt(value, 16));
  return `rgba(${rgb.join(',')},${alpha.toFixed(3)})`;
}

function washFeather(fontSize: number, amount = DEFAULT_WASH_FEATHER): number {
  return fontSize * (0.12 + amount * 0.002);
}

export function getStrokeColor(hexColor: string): string {
  return getContrastRgba(hexColor, 0.8, false);
}

export function getBackdropColor(color: string): string {
  return tintedRgba(getDefaultBackdropTint(color), 0.35);
}

export function getStoryTextReadabilityPaint(
  mode: TextReadabilityMode,
  color: string,
  fontSize: number,
  strength: number,
  effects?: TextEffects,
): StoryTextReadabilityPaint {
  if (effects) return compositePaint(effects, color, fontSize);
  const normalizedStrength = Math.max(mode === 'wash' ? 0 : 20, normalizeTextReadabilityStrength(strength));
  if (mode === 'wash' && normalizedStrength === 0) return { stroke: null, shadow: null, backdrop: null };
  if (mode === 'outline') {
    return {
      stroke: {
        color: getContrastRgba(color, 0.72 + normalizedStrength * 0.0016, false),
        width: fontSize * (0.045 + normalizedStrength * 0.00064),
        lineJoin: 'round',
      },
      shadow: null,
      backdrop: null,
    };
  }
  if (mode === 'halo') {
    return {
      stroke: null,
      shadow: {
        color: getContrastRgba(color, 0.5 + normalizedStrength * 0.0025, true),
        blur: fontSize * (0.09 + normalizedStrength * 0.0015),
        spread: fontSize * (0.018 + normalizedStrength * 0.00025),
      },
      backdrop: null,
    };
  }
  if (mode === 'panel' || mode === 'wash') {
    const wash = mode === 'wash';
    return {
      stroke: null,
      shadow: null,
      backdrop: {
        kind: mode,
        color: wash
          ? tintedRgba(getDefaultBackdropTint(color), normalizedStrength * 0.0095)
          : getContrastRgba(color, 0.23 + normalizedStrength * 0.0022, false),
        paddingX: fontSize * (wash ? 0.95 : 0.5),
        paddingY: fontSize * (wash ? 0.32 : 0.2),
        radius: fontSize * (wash ? 0.5 : 0.3),
        feather: wash ? washFeather(fontSize) : 0,
      },
    };
  }
  return { stroke: null, shadow: null, backdrop: null };
}


const finite = (value: number, fallback: number, min = 0, max = 100) =>
  Number.isFinite(value) ? clamp(value, min, max) : fallback;

export function normalizeEffects(effects: TextEffects): TextEffects {
  return {
    outline: finite(effects.outline, 0), halo: finite(effects.halo, 0),
    backdrop: effects.backdrop === 'wash' || effects.backdrop === 'panel' ? effects.backdrop : 'none',
    strength: finite(effects.strength, 55, effects.backdrop === 'wash' ? 0 : 20),
    seed: Math.floor(finite(effects.seed, 1, 0, 4294967295)),
    roughness: finite(effects.roughness, 35), feather: finite(effects.feather, DEFAULT_WASH_FEATHER),
    color: /^#[\da-f]{6}$/i.test(effects.color || '') ? effects.color : undefined,
    ...(effects.wash_style === 'soft' ? { wash_style: effects.wash_style } : {}),
  };
}

export function effectsFromLegacyMode(mode: TextReadabilityMode, strength: number): TextEffects {
  strength = Math.max(mode === 'wash' ? 0 : 20, normalizeTextReadabilityStrength(strength));
  return normalizeEffects({ outline: mode === 'outline' ? strength : 0,
    halo: mode === 'halo' ? strength : 0, backdrop: mode === 'wash' || mode === 'panel' ? mode : 'none',
    strength, seed: 1, roughness: 35, feather: DEFAULT_WASH_FEATHER });
}

export function effectsFromMode(mode: TextReadabilityMode, strength: number): TextEffects {
  const effects = effectsFromLegacyMode(mode, strength);
  return mode === 'wash' ? { ...effects, wash_style: 'soft', roughness: 0 } : effects;
}

function compositePaint(raw: TextEffects, color: string, fontSize: number): StoryTextReadabilityPaint {
  const effects = normalizeEffects(raw);
  const paint = getStoryTextReadabilityPaint(effects.backdrop === 'none' ? 'none' : effects.backdrop, color, fontSize, effects.strength);
  if (effects.outline > 0) paint.stroke = getStoryTextReadabilityPaint('outline', color, fontSize, effects.outline).stroke;
  if (effects.halo > 0) paint.shadow = getStoryTextReadabilityPaint('halo', color, fontSize, effects.halo).shadow;
  if (paint.backdrop?.kind === 'wash' && effects.wash_style === 'soft') {
    paint.backdrop.color = tintedRgba(effects.color ?? getDefaultNaturalBackdropTint(color), effects.strength / 100);
    paint.backdrop.paddingX = fontSize * 1.04;
    paint.backdrop.paddingY = fontSize * 0.68;
    paint.backdrop.radius = fontSize * 1.15;
    paint.backdrop.feather = fontSize * (0.35 + effects.feather * 0.00525);
  } else if (paint.backdrop) {
    if (effects.backdrop === 'wash') paint.backdrop.feather = washFeather(fontSize, effects.feather);
    if (effects.color) {
      const alpha = effects.backdrop === 'wash'
        ? effects.strength * 0.0095
        : 0.18 + effects.strength * 0.0025;
      paint.backdrop.color = tintedRgba(effects.color, alpha);
    }
  }
  return paint;
}

export function createSoftWashPath(x: number, y: number, width: number, height: number, radius: number): string {
  const right = x + width;
  const bottom = y + height;
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  return [
    `M ${x + r} ${y}`,
    `H ${right - r} Q ${right} ${y} ${right} ${y + r}`,
    `V ${bottom - r} Q ${right} ${bottom} ${right - r} ${bottom}`,
    `H ${x + r} Q ${x} ${bottom} ${x} ${bottom - r}`,
    `V ${y + r} Q ${x} ${y} ${x + r} ${y} Z`,
  ].join(' ');
}

/** A paragraph-wide wet edge, with a slow taper instead of separate shapes around each line. */
export function createAdaptiveWashPath(x: number, y: number, width: number, height: number,
  lineWidths: number[], padding: number, raw: TextEffects): string {
  const effects = normalizeEffects(raw);
  let seed = effects.seed >>> 0;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const widths = lineWidths.length ? lineWidths : [Math.max(0, width - padding * 2)];
  const rows = widths.length;
  const samples = Math.max(12, rows * 4);
  const corner = Math.min(padding * 0.9, height * 0.22, width * 0.12);
  const points: [number, number][] = [];
  const half = (t: number) => {
    // A long line protects its neighbours too. Short lines never pinch the readable body.
    const envelope = Math.max(...widths.map((line, i) =>
      line / 2 + padding - Math.abs(t * rows - i - 0.5) * padding * 0.3));
    return Math.min(width / 2, Math.max(width * 0.4, envelope));
  };
  const rough = effects.roughness / 100;
  const wave = () => (random() - 0.5) * rough * Math.min(padding * 0.35, height * 0.08);
  for (const side of [-1, 1]) {
    for (let i = 0; i <= samples; i++) {
      const t = side === -1 ? i / samples : 1 - i / samples;
      const yy = corner + (height - corner * 2) * t;
      points.push([x + width / 2 + side * (half(yy / height) + wave()), y + yy]);
    }
    const end = side === -1 ? 1 : 0;
    const capHalf = half(end);
    // Rounded shoulders leave the full line width covered; irregularity stays at the perimeter.
    points.push([x + width / 2 + side * capHalf, y + height * end]);
    for (let i = 1; i < 12; i++) {
      const t = i / 12;
      points.push([x + width / 2 + side * (capHalf - corner) * (1 - 2 * t),
        y + height * end + wave()]);
    }
    points.push([x + width / 2 - side * capHalf, y + height * end]);
  }
  const mid = (a: number[], b: number[]) => `${((a[0] + b[0]) / 2).toFixed(2)} ${((a[1] + b[1]) / 2).toFixed(2)}`;
  return `M${mid(points[points.length - 1], points[0])} ` + points.map((p, i) =>
    `Q${p[0].toFixed(2)} ${p[1].toFixed(2)} ${mid(p, points[(i + 1) % points.length])}`).join(' ') + ' Z';
}
