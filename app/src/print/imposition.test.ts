import { describe, expect, it } from 'vitest';
import type { PrintSettings } from '../project/model';
import { calculateImposition, calculateSpineTrimLayout, countSaddleBodyPages, supportsSideTrim } from './imposition';

const baseSettings: PrintSettings = {
  paper_size: 'A4',
  paper_orientation: 'portrait',
  book_size: 'A5',
  layout_mode: '2-up',
  binding_method: 'saddle',
  has_back_cover: true,
  spine_mm: 5,
  binding_margin_mm: 10,
  hardware_margin_mm: 0,
  crop_marks: true,
  offset_x: 0,
  offset_y: 0,
  paper_alignment: 'left',
  auto_snap_content: true,
  double_sided: true,
};

describe('calculateImposition', () => {
  it('places the back and front covers on the cover sheet', () => {
    const sheets = calculateImposition(6, baseSettings);
    expect(sheets[0]).toEqual({
      id: 'sheet-cover',
      isCover: true,
      front: { left: 5, right: 0 },
    });
  });

  it('leaves the back cover blank when the front cover is the only source page', () => {
    const cover = { id: 'sheet-cover', isCover: true, front: { left: null, right: 0 } };

    expect(calculateImposition(1, baseSettings)).toEqual([cover]);
    expect(calculateImposition(2, baseSettings, 0)).toEqual([
      cover,
      { id: 'sheet-saddle-1', front: { left: null, right: 1 }, back: { left: null, right: null } },
    ]);
  });

  it('keeps generated publication matter in the body when it follows the configured back cover', () => {
    expect(calculateImposition(3, baseSettings, 1)).toEqual([
      { id: 'sheet-cover', isCover: true, front: { left: 1, right: 0 } },
      { id: 'sheet-saddle-1', front: { left: null, right: 2 }, back: { left: null, right: null } },
    ]);
  });

  it('pads saddle signatures without exposing sentinel page indexes', () => {
    const sheets = calculateImposition(6, baseSettings);
    expect(sheets[1]).toEqual({
      id: 'sheet-saddle-1',
      front: { left: 4, right: 1 },
      back: { left: 2, right: 3 },
    });
  });

  it('counts saddle padding on the inner sheets apart from the cover spread', () => {
    expect(countSaddleBodyPages(calculateImposition(6, baseSettings))).toEqual({ bodyPages: 4, blankPages: 0 });
    expect(countSaddleBodyPages(calculateImposition(4, baseSettings))).toEqual({ bodyPages: 2, blankPages: 2 });
    expect(countSaddleBodyPages(calculateImposition(6, { ...baseSettings, has_back_cover: false }))).toEqual({ bodyPages: 5, blankPages: 3 });
    expect(countSaddleBodyPages(calculateImposition(2, baseSettings))).toEqual({ bodyPages: 0, blankPages: 0 });
  });

  it('keeps one-up perfect binding in sequential front/back pairs', () => {
    const sheets = calculateImposition(3, {
      ...baseSettings,
      layout_mode: '1-up',
      binding_method: 'perfect',
      side_trim: 'spine',
    });
    expect(sheets).toEqual([
      {
        id: 'sheet-1up-1',
        isCover: false,
        front: { left: 0, right: null },
        back: { left: 1, right: null },
      },
      {
        id: 'sheet-1up-2',
        isCover: false,
        front: { left: 2, right: null },
        back: { left: null, right: null },
      },
    ]);
  });

  it('mirrors the back of each spine-trim sheet for a left-to-right flip', () => {
    const settings = { ...baseSettings, binding_method: 'perfect', side_trim: 'spine' } as const;
    const sheets = calculateImposition(10, settings);

    expect(sheets).toEqual([
      { id: 'sheet-cover', isCover: true, front: { left: 9, right: 0 } },
      { id: 'sheet-perfect-2up-1', front: { left: 1, right: 5 }, back: { left: 6, right: 2 } },
      { id: 'sheet-perfect-2up-2', front: { left: 3, right: 7 }, back: { left: 8, right: 4 } },
    ]);
    expect(calculateImposition(10, { ...settings, crop_marks: false, double_sided: false })).toEqual(sheets);
  });

  it('preserves empty and padded sides and defaults to the legacy outer-trim order', () => {
    const perfect = { ...baseSettings, binding_method: 'perfect' } as const;
    const spine = { ...perfect, side_trim: 'spine' } as const;

    expect(calculateImposition(0, spine)).toEqual([]);
    expect(calculateImposition(5, spine)[1]).toEqual({
      id: 'sheet-perfect-2up-1', front: { left: 1, right: 3 }, back: { left: null, right: 2 },
    });
    expect(calculateImposition(5, perfect)[1].back).toEqual({ left: 2, right: null });
    expect(calculateImposition(5, { ...perfect, side_trim: 'outer' })).toEqual(calculateImposition(5, perfect));
  });

  it('only offers side trim for two-up perfect binding', () => {
    expect(supportsSideTrim({ binding_method: 'perfect', layout_mode: '2-up' })).toBe(true);
    expect(supportsSideTrim({ binding_method: 'perfect', layout_mode: '1-up' })).toBe(false);
    for (const binding_method of ['saddle', 'butterfly'] as const) {
      const settings = { ...baseSettings, binding_method };
      expect(supportsSideTrim(settings)).toBe(false);
      expect(calculateImposition(10, { ...settings, side_trim: 'spine' })).toEqual(calculateImposition(10, settings));
    }
  });
});

describe('calculateSpineTrimLayout', () => {
  const dimensions = {
    paperWidth: 600,
    paperHeight: 420,
    canvasWidth: 500,
    canvasHeight: 1000,
    hardwareMargin: 14,
    bindingMargin: 24,
    offsetX: 6,
    offsetY: 0,
  };

  it('preserves both original outer edges with equal finished widths and an inboard binding allowance', () => {
    const { leftPage, rightPage, leftCut, rightCut, bindingWidth, verticalGuides, horizontalGuides } = calculateSpineTrimLayout(dimensions);

    expect(leftPage).toMatchObject({ left: 14, width: 196, top: 14, height: 392 });
    expect(rightPage).toMatchObject({ left: 390, width: 196, top: 14, height: 392 });
    expect(leftPage.left + leftPage.width + rightPage.left).toBe(dimensions.paperWidth);
    expect(leftCut).toBe(dimensions.paperWidth - rightCut);
    expect(leftCut - (leftPage.left + leftPage.width)).toBe(dimensions.bindingMargin + dimensions.offsetX);
    expect(rightPage.left - rightCut).toBe(dimensions.bindingMargin + dimensions.offsetX);
    expect(bindingWidth).toBe(dimensions.bindingMargin);
    expect(verticalGuides).toEqual([240, 360]);
    expect(horizontalGuides).toEqual([14, 406]);
  });

  it('draws a single center cut when both leaves meet and keeps a requested vertical shift inside the paper', () => {
    const layout = calculateSpineTrimLayout({ ...dimensions, canvasWidth: 1000, offsetY: 40 });
    expect(layout.verticalGuides).toEqual([300]);
    expect(layout.horizontalGuides).toEqual([122, 378]);
    const shifted = calculateSpineTrimLayout({ ...dimensions, canvasWidth: 1000, offsetY: 1000 });
    expect(shifted.horizontalGuides).toEqual([150, dimensions.paperHeight - dimensions.hardwareMargin]);
  });

  it('uses one centered cut when two dashed marks would touch', () => {
    const layout = calculateSpineTrimLayout({ ...dimensions, canvasWidth: 511, canvasHeight: 784 });
    expect(layout.leftPage.width).toBe(255.5);
    expect(layout.verticalGuides).toEqual([300]);
    expect(layout.leftCut - (layout.leftPage.left + layout.leftPage.width)).toBe(30.5);
  });

  it('keeps cuts out of artwork when an offset consumes all the binding allowance', () => {
    const { leftPage, rightPage, leftCut, rightCut, bindingWidth, horizontalGuides } = calculateSpineTrimLayout({
      ...dimensions, hardwareMargin: 0, offsetX: -1000,
    });
    expect(bindingWidth).toBe(0);
    expect(leftCut).toBe(leftPage.left + leftPage.width);
    expect(rightCut).toBe(rightPage.left);
    expect(horizontalGuides).toEqual([]);
  });
});
