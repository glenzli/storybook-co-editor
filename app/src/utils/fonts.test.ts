import { describe, expect, it } from 'vitest';
import {
  BUNDLED_FONT_FAMILIES,
  getAvailableFontWeights,
  getFontFamilyStack,
  getStudioFontOptions,
  MAX_STUDIO_FONT_OPTIONS,
  normalizeFontWeight,
} from './fonts';
import type { ProjectState } from '../project/model';

describe('bundled storybook fonts', () => {
  it('registers the lighter body-font choices and their fallback stacks', () => {
    expect(BUNDLED_FONT_FAMILIES).toContain('Yozai');
    expect(BUNDLED_FONT_FAMILIES).toContain('Xiaolai');
    expect(getFontFamilyStack('Yozai')).toContain('"Yozai"');
    expect(getFontFamilyStack('Xiaolai')).toContain('"Xiaolai"');
  });

  it('exposes only weights backed by bundled font files', () => {
    expect(getAvailableFontWeights('LXGW WenKai')).toEqual([300, 400]);
    expect(getAvailableFontWeights('Yozai')).toEqual([300, 400]);
    expect(getAvailableFontWeights('Xiaolai')).toEqual([400]);
    expect(normalizeFontWeight('Yozai', 700)).toBe(400);
    expect(normalizeFontWeight('LXGW WenKai', 300)).toBe(300);
  });

  it('advertises bounded real system and stored per-page font choices with available weights', () => {
    const state: ProjectState = {
      project_name: 'Fonts', last_modified: 'now', visible_images: [], trashed_images: [], canvas_width: 512, canvas_height: 512,
      languages: { 'en-US': { script: '', page_text_overrides: { '1': { font_family: 'Remembered Font' } } } },
    };
    const options = getStudioFontOptions(state, ['System Font', 'System Font', ' invalid ', 'bad\0font',
      ...Array.from({ length: 300 }, (_, index) => `Additional font ${index}`)]);
    expect(options).toHaveLength(MAX_STUDIO_FONT_OPTIONS);
    expect(options).toContainEqual({ family: 'Yozai', weights: [300, 400] });
    expect(options).toContainEqual({ family: 'Remembered Font', weights: [400] });
    expect(options.filter(option => option.family === 'System Font')).toEqual([{ family: 'System Font', weights: [400] }]);
    expect(options.some(option => option.family.includes('invalid') || option.family.includes('\0'))).toBe(false);
  });
});
