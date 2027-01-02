import type { ImageAdjustments, PageTextOverride, TextSettings } from '../../project/model';
import { resolvePunctuationSpacing, resolveStoryTextTypography } from '../../utils/storyPageRenderer';

const TYPOGRAPHY_FIELDS = ['font_family', 'font_size', 'font_weight', 'simulate_bold', 'line_height', 'punctuation_spacing', 'compact_apostrophes'] as const;
export type TypographyFields = Pick<TextSettings, Exclude<typeof TYPOGRAPHY_FIELDS[number], 'compact_apostrophes'>>;

export function resolveInspectorTypography(shared: TextSettings | undefined, page: PageTextOverride | undefined, fontSize: number): Required<TypographyFields> {
  const typography = resolveStoryTextTypography(shared, fontSize, page);
  return {
    font_family: typography.fontFamily,
    font_size: typography.fontSize,
    font_weight: typography.fontWeight,
    simulate_bold: typography.simulateBold ?? false,
    line_height: typography.lineHeightFactor,
    punctuation_spacing: resolvePunctuationSpacing(shared, page),
  };
}

export function hasPageTypographyOverride(override?: PageTextOverride): boolean {
  return Boolean(override && TYPOGRAPHY_FIELDS.some(field => override[field] !== undefined));
}

export function clearPageTypography(overrides: Record<string, PageTextOverride>, key: string): Record<string, PageTextOverride> {
  const next = { ...overrides };
  const override = { ...next[key] };
  for (const field of TYPOGRAPHY_FIELDS) delete override[field];
  if (Object.values(override).some(value => value !== undefined)) next[key] = override;
  else delete next[key];
  return next;
}

export function replacePageImageAdjustments(overrides: Record<string, ImageAdjustments>, key: string, adjustments: ImageAdjustments): Record<string, ImageAdjustments> {
  const next = { ...overrides };
  if (Object.values(adjustments).some(value => value !== undefined)) next[key] = structuredClone(adjustments);
  else delete next[key];
  return next;
}

/** Image rendering starts at contain scale, so cover uses the ratio of the two fit factors. */
export function imageCoverScale(canvas: { width: number; height: number }, image?: { width: number; height: number } | null): number | undefined {
  if (!image || ![canvas.width, canvas.height, image.width, image.height].every(value => Number.isFinite(value) && value > 0)) return undefined;
  const x = canvas.width / image.width;
  const y = canvas.height / image.height;
  return Math.max(x, y) / Math.min(x, y);
}
