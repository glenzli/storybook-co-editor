import type { PrintSettings } from '../project/model';

export function supportsSideTrim(settings: Pick<PrintSettings, 'binding_method' | 'layout_mode'>): boolean {
  return settings.binding_method === 'perfect' && settings.layout_mode === '2-up';
}

export type PrintPageAlignment = 'left' | 'center' | 'right';

export interface FittedPrintPage {
  left: number;
  top: number;
  width: number;
  height: number;
  scale: number;
}

export function fitPrintPage(
  slotWidth: number,
  slotHeight: number,
  canvasWidth: number,
  canvasHeight: number,
  alignment: PrintPageAlignment,
): FittedPrintPage {
  const scale = Math.min(slotWidth / canvasWidth, slotHeight / canvasHeight);
  const width = canvasWidth * scale;
  const height = canvasHeight * scale;
  const slack = slotWidth - width;
  const left = alignment === 'left' ? 0 : alignment === 'right' ? slack : slack / 2;
  return { left, top: (slotHeight - height) / 2, width, height, scale };
}

interface SpineTrimDimensions {
  paperWidth: number;
  paperHeight: number;
  canvasWidth: number;
  canvasHeight: number;
  hardwareMargin: number;
  bindingMargin: number;
  offsetX: number;
  offsetY: number;
}

export interface SpineTrimLayout {
  leftPage: FittedPrintPage;
  rightPage: FittedPrintPage;
  leftCut: number;
  rightCut: number;
  bindingWidth: number;
  printableInset: number;
  verticalGuides: number[];
  horizontalGuides: number[];
}

/** Fit both leaves against the outside edges of the printable area. All lengths are sheet pixels. */
export function calculateSpineTrimLayout({
  paperWidth, paperHeight, canvasWidth, canvasHeight, hardwareMargin, bindingMargin, offsetX, offsetY,
}: SpineTrimDimensions): SpineTrimLayout {
  const printableInset = Math.max(0, Math.min(hardwareMargin, (Math.min(paperWidth, paperHeight) - 2) / 2));
  const halfWidth = paperWidth / 2 - printableInset;
  const printableHeight = paperHeight - 2 * printableInset;
  // Preserve space for artwork even when the requested binding offset exceeds the useful range.
  const allowance = Math.min(Math.max(0, bindingMargin + offsetX), halfWidth - 1);
  const page = fitPrintPage(halfWidth - allowance, printableHeight, canvasWidth, canvasHeight, 'left');
  const verticalSlack = Math.max(0, page.top);
  const top = printableInset + verticalSlack + Math.max(-verticalSlack, Math.min(verticalSlack, offsetY));
  const center = paperWidth / 2;
  const fittedCut = printableInset + page.width + allowance;
  // One centered cut keeps the glue allowance and avoids overlapping 1px strokes.
  const leftCut = center - fittedCut <= 0.5 ? center : fittedCut;
  const rightCut = paperWidth - leftCut;

  return {
    leftPage: { ...page, left: printableInset, top },
    rightPage: { ...page, left: paperWidth - printableInset - page.width, top },
    leftCut,
    rightCut,
    bindingWidth: Math.max(0, Math.min(bindingMargin, allowance)),
    printableInset,
    verticalGuides: leftCut === rightCut ? [leftCut] : [leftCut, rightCut],
    horizontalGuides: [top, top + page.height].filter(y => y >= 1 && y <= paperHeight - 1),
  };
}

export interface ImposedSheet {
  id: string;
  isCover?: boolean;
  front: { left: number | null; right: number | null };
  back?: { left: number | null; right: number | null };
}

export function countSaddleBodyPages(sheets: readonly ImposedSheet[]): { bodyPages: number; blankPages: number } {
  let bodyPages = 0;
  let blankPages = 0;
  for (const { isCover, front, back } of sheets) {
    if (isCover || !back) continue;
    const emptySlots = [front.left, front.right, back.left, back.right].filter(page => page === null).length;
    bodyPages += 4 - emptySlots;
    blankPages += emptySlots;
  }
  return { bodyPages, blankPages };
}

/** The final source page may precede generated publication matter in the export. */
export function calculateImposition(total: number, settings: PrintSettings, finalStoryExportIndex = total - 1): ImposedSheet[] {
  if (total === 0) return [];
  const sheets: ImposedSheet[] = [];

  if (settings.layout_mode === '1-up' && settings.binding_method === 'perfect') {
    for (let index = 0; index < total; index += 2) {
      sheets.push({
        id: `sheet-1up-${index / 2 + 1}`,
        isCover: false,
        front: { left: index, right: null },
        back: { left: index + 1 < total ? index + 1 : null, right: null },
      });
    }
    return sheets;
  }

  const backCoverIndex = settings.has_back_cover && finalStoryExportIndex > 0 && finalStoryExportIndex < total
    ? finalStoryExportIndex : null;
  const innerPages: number[] = [];
  for (let index = 1; index < total; index += 1) {
    if (index !== backCoverIndex) innerPages.push(index);
  }

  sheets.push({
    id: 'sheet-cover',
    isCover: true,
    front: { left: backCoverIndex, right: 0 },
  });

  if (innerPages.length === 0) return sheets;

  if (settings.binding_method === 'saddle') {
    while (innerPages.length % 4 !== 0) innerPages.push(-1);
    const sheetCount = innerPages.length / 4;
    for (let index = 0; index < sheetCount; index += 1) {
      const first = innerPages[innerPages.length - 1 - index * 2];
      const second = innerPages[index * 2];
      const third = innerPages[index * 2 + 1];
      const fourth = innerPages[innerPages.length - 2 - index * 2];
      sheets.push({
        id: `sheet-saddle-${index + 1}`,
        front: { left: first === -1 ? null : first, right: second === -1 ? null : second },
        back: { left: third === -1 ? null : third, right: fourth === -1 ? null : fourth },
      });
    }
  } else if (settings.binding_method === 'perfect') {
    while (innerPages.length % 4 !== 0) innerPages.push(-1);
    const half = innerPages.length / 2;
    const mirrorBack = supportsSideTrim(settings) && settings.side_trim === 'spine';
    for (let index = 0; index < innerPages.length / 4; index += 1) {
      const first = index * 2;
      const second = half + index * 2;
      const backLeft = innerPages[(mirrorBack ? second : first) + 1];
      const backRight = innerPages[(mirrorBack ? first : second) + 1];
      sheets.push({
        id: `sheet-perfect-2up-${index + 1}`,
        front: {
          left: innerPages[first] === -1 ? null : innerPages[first],
          right: innerPages[second] === -1 ? null : innerPages[second],
        },
        back: {
          left: backLeft === -1 ? null : backLeft,
          right: backRight === -1 ? null : backRight,
        },
      });
    }
  } else {
    while (innerPages.length % 2 !== 0) innerPages.push(-1);
    for (let index = 0; index < innerPages.length / 2; index += 1) {
      const first = innerPages[index * 2];
      const second = innerPages[index * 2 + 1];
      sheets.push({
        id: `sheet-butterfly-${index + 1}`,
        front: { left: first === -1 ? null : first, right: second === -1 ? null : second },
      });
    }
  }

  return sheets;
}
