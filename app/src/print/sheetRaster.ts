import type html2canvas from 'html2canvas';

const pageSlot = '[data-page-idx]';

interface SheetRasterOptions {
  capture: typeof html2canvas;
  renderPage: (pageIndex: number) => Promise<HTMLCanvasElement>;
  onProgress?: (current: number, total: number) => void;
  scale: number;
}

interface RasterizedPrintSide {
  canvas: HTMLCanvasElement;
  /** Physical sheet dimensions expressed in preview CSS pixels. */
  paperWidth: number;
  paperHeight: number;
}

function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

/** Yield each side in imposition order. The caller must consume its canvas before advancing. */
export async function* rasterizePrintSheets(
  targets: readonly HTMLElement[],
  options: SheetRasterOptions,
): AsyncGenerator<RasterizedPrintSide> {
  const { capture, renderPage, scale, onProgress } = options;
  const sheetTargets = new Set<Element>(targets);
  for (const [index, target] of targets.entries()) {
    // Preserve the existing policy of excluding completely blank imposed sides.
    if (target.querySelector(pageSlot)) {
      const sheet = target.ownerDocument.createElement('canvas');
      const bounds = target.getBoundingClientRect();
      const exactSize = target.dataset.printSizing === 'exact';
      const paperWidth = exactSize ? bounds.width : Math.ceil(bounds.width);
      const paperHeight = exactSize ? bounds.height : Math.ceil(bounds.height);
      const round = exactSize ? Math.round : Math.floor;
      sheet.width = round(paperWidth * scale);
      sheet.height = round(paperHeight * scale);
      const width = exactSize ? sheet.width / scale : paperWidth;
      const height = exactSize ? sheet.height / scale : paperHeight;
      try {
        const tiles: HTMLCanvasElement[] = [];
        const clone = { frame: null as Element | null };
        try {
          await capture(target, {
            canvas: sheet,
            width,
            height,
            // Center any raster rounding so the duplex mirror stays on the sheet's center.
            x: (paperWidth - width) / 2,
            y: (paperHeight - height) / 2,
            scale,
            useCORS: true,
            allowTaint: true,
            backgroundColor: '#ffffff',
            // Paper shells preserve flex wrapping and scroll geometry. Only clone the
            // selected side's layout, and replace its live page previews in onclone.
            ignoreElements: element => {
              const parent = element.parentElement;
              return parent !== null && (
                (parent !== target && sheetTargets.has(parent)) || parent.matches(pageSlot)
              );
            },
            onclone: async (document, side) => {
              clone.frame = document.defaultView?.frameElement ?? null;
              for (const slot of side.querySelectorAll<HTMLElement>(pageSlot)) {
                const slotBounds = slot.getBoundingClientRect();
                if (slotBounds.width <= 0 || slotBounds.height <= 0) continue;
                const pageIndex = Number.parseInt(slot.dataset.pageIdx || '', 10);
                if (!Number.isFinite(pageIndex)) throw new Error('Invalid imposed page index');
                const page = await renderPage(pageIndex);
                try {
                  const tile = document.createElement('canvas');
                  tiles.push(tile);
                  tile.width = Math.ceil(slotBounds.width * scale);
                  tile.height = Math.ceil(slotBounds.height * scale);
                  tile.style.cssText = 'display:block;width:100%;height:100%';
                  const context = tile.getContext('2d');
                  if (!context) throw new Error('Print page canvas unavailable');
                  context.drawImage(page, 0, 0, tile.width, tile.height);
                  slot.append(tile);
                } finally {
                  releaseCanvas(page);
                }
              }
            },
          });
        } finally {
          for (const tile of tiles) releaseCanvas(tile);
          // The capture library removes its iframe only after a successful render.
          clone.frame?.remove();
        }
        yield { canvas: sheet, paperWidth, paperHeight };
      } finally {
        releaseCanvas(sheet);
      }
    }
    onProgress?.(index + 1, targets.length);
  }
}
