import type html2canvas from 'html2canvas';

const pageSlot = '[data-page-idx]';

interface SheetRasterOptions {
  capture: typeof html2canvas;
  renderPage: (pageIndex: number) => Promise<HTMLCanvasElement>;
  onProgress?: (current: number, total: number) => void;
  scale: number;
}

function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

/** Yield each side in imposition order. The caller must consume its canvas before advancing. */
export async function* rasterizePrintSheets(
  targets: readonly HTMLElement[],
  options: SheetRasterOptions,
): AsyncGenerator<HTMLCanvasElement> {
  const { capture, renderPage, scale, onProgress } = options;
  for (const [index, target] of targets.entries()) {
    // Preserve the existing policy of excluding completely blank imposed sides.
    if (target.querySelector(pageSlot)) {
      const sheet = target.ownerDocument.createElement('canvas');
      const bounds = target.getBoundingClientRect();
      const width = Math.ceil(bounds.width);
      const height = Math.ceil(bounds.height);
      sheet.width = Math.floor(width * scale);
      sheet.height = Math.floor(height * scale);
      try {
        const tiles: HTMLCanvasElement[] = [];
        const clone = { frame: null as Element | null };
        try {
          await capture(target, {
            canvas: sheet,
            width,
            height,
            scale,
            useCORS: true,
            allowTaint: true,
            backgroundColor: '#ffffff',
            // html2canvas clones the whole document. Keep fixed-size slots for layout,
            // but omit every slot's live image, text and full-size preview canvas.
            ignoreElements: element => element.parentElement?.matches(pageSlot) ?? false,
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
        yield sheet;
      } finally {
        releaseCanvas(sheet);
      }
    }
    onProgress?.(index + 1, targets.length);
  }
}
