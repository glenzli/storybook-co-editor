import { describe, expect, it } from 'vitest';
import { applyCaptionStyle, resolveCaptionSpans, sliceCaptionFormatting, validCaptionSelection } from './captionFormatting';

describe('caption formatting', () => {
  it('combines styles on overlaps and clears only the chosen range', () => {
    const font = applyCaptionStyle([], 2, 8, { font_family: 'Yozai', font_size: 36 });
    const overlapping = applyCaptionStyle(font, 5, 10, { bold: true, baseline_shift: .2 });
    expect(applyCaptionStyle(overlapping, 4, 6, null)).toEqual([
      { start: 2, end: 4, font_family: 'Yozai', font_size: 36 },
      { start: 6, end: 8, font_family: 'Yozai', font_size: 36, bold: true, baseline_shift: .2 },
      { start: 8, end: 10, bold: true, baseline_shift: .2 },
    ]);
  });

  it('tracks unchanged text after a RAW edit and rebases a split to its new text box', () => {
    const text = 'Then Mom smiles.';
    const spans = resolveCaptionSpans({ source: text, spans: [{ start: 9, end: 15, font_size: 54 }] }, 'Then she smiles.');
    expect(spans).toEqual([{ start: 9, end: 15, font_size: 54 }]);
    expect(sliceCaptionFormatting(spans, 'smiles.', 9)).toEqual({
      source: 'smiles.', spans: [{ start: 0, end: 6, font_size: 54 }],
    });
    expect(resolveCaptionSpans({ source: text, spans: [{ start: 5, end: 8, bold: true }] }, 'Then she smiles.')).toEqual([]);
    expect(validCaptionSelection({ text: '🌦️ sunny', start: 1, end: 3 })).toBe(false);
  });

  it('applies and clears one color across spans without changing other styles', () => {
    const spans = [{ start: 0, end: 3, bold: true }, { start: 3, end: 6, baseline_shift: .2 }];
    const colored = applyCaptionStyle(spans, 1, 5, { text_color: '#E35234' });
    expect(colored).toEqual([
      { start: 0, end: 1, bold: true },
      { start: 1, end: 3, bold: true, text_color: '#e35234' },
      { start: 3, end: 5, baseline_shift: .2, text_color: '#e35234' },
      { start: 5, end: 6, baseline_shift: .2 },
    ]);
    expect(applyCaptionStyle(colored, 1, 5, { text_color: undefined })).toEqual(spans);
  });
});
