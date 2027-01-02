import { describe, expect, it, vi } from 'vitest';
import { clearPageTypography, hasPageTypographyOverride, imageCoverScale, replacePageImageAdjustments, resolveInspectorTypography } from './inspectorSettings';

vi.mock('../../i18n', () => ({ default: { t: (key: string) => key } }));

describe('page inspector settings', () => {
  it('resolves partial page typography independently and normalizes inherited defaults', () => {
    const defaults = { font_family: 'LXGW WenKai', font_weight: 300, font_size: 24, simulate_bold: true,
      line_height: 1.65, punctuation_spacing: 'apostrophes' as const };
    expect(resolveInspectorTypography(defaults, { font_size: 30 }, 20)).toEqual({ ...defaults, font_size: 30 });
    expect(resolveInspectorTypography(defaults, { font_family: 'Noto Serif SC', line_height: 3, compact_apostrophes: false }, 20)).toEqual({
      font_family: 'Noto Serif SC', font_weight: 400, font_size: 24, simulate_bold: true, line_height: 2.2, punctuation_spacing: 'font',
    });
    expect(resolveInspectorTypography(undefined, undefined, 20).line_height).toBe(1.5);
    expect(resolveInspectorTypography(defaults, { font_family: '', font_size: 0 }, 20)).toEqual(defaults);
    expect(resolveInspectorTypography(defaults, { simulate_bold: false }, 20).simulate_bold).toBe(false);
    expect(resolveInspectorTypography(defaults, { punctuation_spacing: 'compact', compact_apostrophes: false }, 20).punctuation_spacing)
      .toBe('compact');
  });

  it('restores only typography inheritance and leaves page-specific placement and effects intact', () => {
    const overrides = { '2': { font_family: 'sans', font_size: 27, line_height: 1.8, font_weight: 700, compact_apostrophes: false,
      punctuation_spacing: 'compact' as const, simulate_bold: true,
      offset_x: 10, text_align: 'left' as const }, '3': { font_size: 50 } };
    expect(hasPageTypographyOverride(overrides['2'])).toBe(true);
    expect(clearPageTypography(overrides, '2')).toEqual({ '2': { offset_x: 10, text_align: 'left' }, '3': { font_size: 50 } });
    expect(clearPageTypography(overrides, '3')).toEqual({ '2': overrides['2'] });
    expect(hasPageTypographyOverride({ text_align: 'left' })).toBe(false);
  });

  it('replaces complete pasted image adjustments, including absent and selective-color fields', () => {
    const existing = { '1': { contrast: 40, temperature: -20 }, '2': { brightness: 5 } };
    const copied = { selective_colors: [{ id: 'color', target_hue: 30, d_hue: 5, d_sat: 0, d_lum: 2 }] };
    const pasted = replacePageImageAdjustments(existing, '1', copied);
    expect(pasted).toEqual({ '1': copied, '2': existing['2'] });
    expect(pasted['1'].selective_colors).not.toBe(copied.selective_colors);
    expect(replacePageImageAdjustments(pasted, '1', {})).toEqual({ '2': existing['2'] });
  });

  it('calculates a centered fill using the actual artwork and canvas aspect ratios', () => {
    expect(imageCoverScale({ width: 800, height: 800 }, { width: 1600, height: 800 })).toBe(2);
    expect(imageCoverScale({ width: 800, height: 400 }, { width: 800, height: 800 })).toBe(2);
    expect(imageCoverScale({ width: 1000, height: 500 }, { width: 1200, height: 600 })).toBe(1);
    expect(imageCoverScale({ width: 1000, height: 500 }, { width: 0, height: 1 })).toBeUndefined();
  });
});
