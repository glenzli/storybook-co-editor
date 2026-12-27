import type html2canvas from 'html2canvas';
import { describe, expect, it, vi } from 'vitest';
import { rasterizePrintSheets } from './sheetRaster';

function raster(width = 0, height = 0) {
  const drawImage = vi.fn();
  const canvas = { width, height, style: {}, getContext: vi.fn(() => ({ drawImage })) };
  return { canvas: canvas as unknown as HTMLCanvasElement, drawImage };
}

function slot(index: number, width: number, height: number) {
  const append = vi.fn();
  const element = { dataset: { pageIdx: String(index) }, getBoundingClientRect: () => ({ width, height }), append };
  return { element: element as unknown as HTMLElement, append };
}

function documentWithCanvases(...canvases: HTMLCanvasElement[]) {
  const createElement = vi.fn(() => {
    const canvas = canvases.shift();
    if (!canvas) throw new Error('Unexpected canvas allocation');
    return canvas;
  });
  const removeFrame = vi.fn();
  const document = { createElement, defaultView: { frameElement: { remove: removeFrame } } };
  return { document: document as unknown as Document, createElement, removeFrame };
}

function side(ownerDocument: Document, ...slots: HTMLElement[]): HTMLElement {
  return {
    ownerDocument,
    dataset: {},
    getBoundingClientRect: () => ({ width: 600, height: 400 }),
    querySelector: () => slots[0] ?? null,
    querySelectorAll: () => slots,
  } as unknown as HTMLElement;
}

describe('rasterizePrintSheets', () => {
  it('captures nonblank sides and composes their slots in order at the print scale', async () => {
    const opening = raster();
    const closing = raster();
    const leftTile = raster();
    const rightTile = raster();
    const backTile = raster();
    const main = documentWithCanvases(opening.canvas, closing.canvas);
    const frontClone = documentWithCanvases(leftTile.canvas, rightTile.canvas);
    const backClone = documentWithCanvases(backTile.canvas);
    const leftSlot = slot(7, 279.5, 300);
    const rightSlot = slot(0, 280, 300.5);
    const backSlot = slot(1, 280, 300);
    const front = side(main.document, leftSlot.element, rightSlot.element);
    const blank = side(main.document);
    const back = side(main.document, backSlot.element);
    const logicalPages = [raster(1024, 1024).canvas, raster(1024, 1024).canvas, raster(1024, 1024).canvas];
    const renderPage = vi.fn()
      .mockResolvedValueOnce(logicalPages[0])
      .mockImplementationOnce(async () => {
        expect([logicalPages[0].width, logicalPages[0].height]).toEqual([0, 0]);
        return logicalPages[1];
      })
      .mockResolvedValueOnce(logicalPages[2]);
    const onProgress = vi.fn();
    const capture = vi.fn<typeof html2canvas>(async (target, options) => {
      const document = target === front ? frontClone.document : backClone.document;
      expect(options).toMatchObject({ width: 600, height: 400, scale: 5 });
      if (target === back) expect([opening.canvas.width, opening.canvas.height]).toEqual([0, 0]);
      await options!.onclone!(document, target);
      return options!.canvas!;
    });

    const exported: HTMLCanvasElement[] = [];
    for await (const { canvas, paperWidth, paperHeight } of rasterizePrintSheets([front, blank, back], { scale: 5, capture, renderPage, onProgress })) {
      expect([canvas.width, canvas.height]).toEqual([3000, 2000]);
      expect([paperWidth, paperHeight]).toEqual([600, 400]);
      exported.push(canvas);
    }

    expect(exported).toEqual([opening.canvas, closing.canvas]);
    expect(capture.mock.calls.map(([target]) => target)).toEqual([front, back]);
    expect(renderPage.mock.calls).toEqual([[7], [0], [1]]);
    expect(onProgress.mock.calls).toEqual([[1, 3], [2, 3], [3, 3]]);
    expect(leftTile.drawImage).toHaveBeenCalledExactlyOnceWith(logicalPages[0], 0, 0, 1398, 1500);
    expect(rightTile.drawImage).toHaveBeenCalledExactlyOnceWith(logicalPages[1], 0, 0, 1400, 1503);
    expect(leftSlot.append).toHaveBeenCalledExactlyOnceWith(leftTile.canvas);
    expect(rightSlot.append).toHaveBeenCalledExactlyOnceWith(rightTile.canvas);
    expect(backSlot.append).toHaveBeenCalledExactlyOnceWith(backTile.canvas);
    expect(frontClone.removeFrame).toHaveBeenCalledOnce();
    expect(backClone.removeFrame).toHaveBeenCalledOnce();
    for (const canvas of [...exported, leftTile.canvas, rightTile.canvas, backTile.canvas, ...logicalPages]) {
      expect([canvas.width, canvas.height]).toEqual([0, 0]);
    }
  });

  it('retains the exact A5 width and centers the rounded spine-trim raster', async () => {
    const main = documentWithCanvases(raster().canvas);
    const clone = documentWithCanvases(raster().canvas);
    const target = Object.assign(side(main.document, slot(0, 150, 300).element), {
      dataset: { printSizing: 'exact' },
      getBoundingClientRect: () => ({ width: 371.25, height: 525 }),
    });
    const capture = vi.fn<typeof html2canvas>(async (element, options) => {
      await options!.onclone!(clone.document, element);
      return options!.canvas!;
    });

    for await (const { canvas, paperWidth, paperHeight } of rasterizePrintSheets([target], {
      scale: 5, capture, renderPage: async () => raster(1024, 1024).canvas,
    })) {
      expect([paperWidth, paperHeight]).toEqual([371.25, 525]);
      expect([canvas.width, canvas.height]).toEqual([1856, 2625]);
      const options = capture.mock.calls[0][1]!;
      expect(options).toMatchObject({ width: 371.2, height: 525, y: 0 });
      expect((paperWidth / 2 - options.x!) * 5).toBeCloseTo(canvas.width / 2);
    }
    expect(capture).toHaveBeenCalledOnce();
  });

  it('clones only the selected side layout while keeping all paper shells', async () => {
    const main = documentWithCanvases(raster().canvas, raster().canvas);
    const clone = documentWithCanvases(raster().canvas, raster().canvas);
    const elementIn = (parentElement: Element | null, isPageSlot = false) => ({
      parentElement,
      matches: (selector: string) => isPageSlot && selector === '[data-page-idx]',
    }) as unknown as Element;
    const row = elementIn(null);
    const front = Object.assign(side(main.document, slot(0, 250, 250).element), elementIn(row));
    const back = Object.assign(side(main.document, slot(1, 250, 250).element), elementIn(row));
    const frontCropGuide = elementIn(front);
    const backCropGuide = elementIn(back);
    const capture: typeof html2canvas = async (target, options) => {
      const ignore = options!.ignoreElements!;
      const pageLayout = elementIn(target);
      const pageSlot = elementIn(pageLayout, true);
      expect(ignore(row)).toBe(false);
      expect(ignore(front)).toBe(false);
      expect(ignore(back)).toBe(false);
      expect(ignore(frontCropGuide)).toBe(target !== front);
      expect(ignore(backCropGuide)).toBe(target !== back);
      expect(ignore(pageLayout)).toBe(false);
      expect(ignore(pageSlot)).toBe(false);
      expect(ignore(elementIn(pageSlot))).toBe(true);
      await options!.onclone!(clone.document, target);
      return options!.canvas!;
    };
    for await (const { canvas } of rasterizePrintSheets([front, back], {
      scale: 5, capture, renderPage: async () => raster(1024, 1024).canvas,
    })) {
      expect(canvas.width).toBe(3000);
    }
  });

  it('releases the output, prior tiles, and the capture iframe when another page fails to render', async () => {
    const sheet = raster();
    const tile = raster();
    const main = documentWithCanvases(sheet.canvas);
    const clone = documentWithCanvases(tile.canvas);
    const first = slot(0, 250, 250);
    const second = slot(1, 250, 250);
    const front = side(main.document, first.element, second.element);
    const followingSide = side(main.document, first.element);
    const renderPage = vi.fn()
      .mockResolvedValueOnce(raster(1024, 1024).canvas)
      .mockRejectedValueOnce(new Error('image load failed'));
    const capture = vi.fn<typeof html2canvas>(async (target, options) => {
      await options!.onclone!(clone.document, target);
      return options!.canvas!;
    });

    const sheets = rasterizePrintSheets([front, followingSide], { scale: 5, capture, renderPage });
    await expect(sheets.next()).rejects.toThrow('image load failed');
    expect(capture).toHaveBeenCalledOnce();
    expect(clone.removeFrame).toHaveBeenCalledOnce();
    expect([sheet.canvas.width, sheet.canvas.height, tile.canvas.width, tile.canvas.height]).toEqual([0, 0, 0, 0]);
  });

  it('releases the current logical raster if painting its tile fails', async () => {
    const sheet = raster();
    const tile = raster();
    const page = raster(1024, 1024);
    tile.drawImage.mockImplementation(() => { throw new Error('draw failed'); });
    const main = documentWithCanvases(sheet.canvas);
    const clone = documentWithCanvases(tile.canvas);
    const front = side(main.document, slot(0, 250, 250).element);
    const capture: typeof html2canvas = async (target, options) => {
      await options!.onclone!(clone.document, target);
      return options!.canvas!;
    };
    const sheets = rasterizePrintSheets([front], { scale: 5, capture, renderPage: async () => page.canvas });

    await expect(sheets.next()).rejects.toThrow('draw failed');
    for (const { canvas } of [sheet, tile, page]) {
      expect([canvas.width, canvas.height]).toEqual([0, 0]);
    }
    expect(clone.removeFrame).toHaveBeenCalledOnce();
  });

  it('releases a yielded sheet if PDF encoding throws', async () => {
    const sheet = raster();
    const main = documentWithCanvases(sheet.canvas);
    const clone = documentWithCanvases(raster().canvas);
    const front = side(main.document, slot(0, 250, 250).element);
    const capture = vi.fn<typeof html2canvas>(async (target, options) => {
      await options!.onclone!(clone.document, target);
      return options!.canvas!;
    });
    const consume = async () => {
      for await (const { canvas } of rasterizePrintSheets([front, front], {
        scale: 5, capture, renderPage: async () => raster(1024, 1024).canvas,
      })) {
        expect(canvas.width).toBe(3000);
        throw new Error('JPEG encoding failed');
      }
    };

    await expect(consume()).rejects.toThrow('JPEG encoding failed');
    expect(capture).toHaveBeenCalledOnce();
    expect([sheet.canvas.width, sheet.canvas.height]).toEqual([0, 0]);
  });
});
