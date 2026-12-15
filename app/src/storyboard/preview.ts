import { resolveProjectLanguageState } from '../project/languages';
import type { ProjectInfo } from '../project/model';
import { isPagePrintOnly } from '../project/pageSettings';
import { getStoryboard } from '../project/storyboard';
import { parseStoryScript } from '../story/script';
import { waitForProjectFonts } from '../utils/fonts';
import { boundedRasterSize, buildStoryPages, renderStoryPageArtworkToCanvas, renderStoryPageToCanvas } from '../utils/storyPageRenderer';
import { STUDIO_CHARACTER_BOX_SCALE, type StudioCharacterBox, type StudioContext } from './contract';

const PREVIEW_MAX_DIMENSION = 640;
const CHARACTER_ARTWORK_SCALE = 2;
const CHARACTER_REFERENCE_MAX_DIMENSION = 512;

export function workspaceImageUrl(filename: string): string {
  return filename.startsWith('blank://') ? filename : `http://127.0.0.1:14320/images/${encodeURIComponent(filename)}`;
}

export function buildStudioContext(snapshot: ProjectInfo, language: string, selectedPageId: string | null): StudioContext {
  const state = resolveProjectLanguageState(snapshot.state, language);
  const board = getStoryboard(state);
  const script = parseStoryScript(state.global_script || '');
  return {
    workspaceId: snapshot.workspace_id,
    lastModified: state.last_modified,
    language,
    selectedPageId,
    canvasWidth: state.canvas_width,
    canvasHeight: state.canvas_height,
    author: script.author,
    style: board.style,
    referenceCount: board.references.length,
    characters: board.characters.map(({ id, name, description }) => ({ id, name, description })),
    pages: buildStoryPages(state).map(page => {
      const id = board.page_ids[page.index];
      const { source, ...imageAdjustments } = page.image;
      const main = page.textLayers.find(layer => layer.id === 'main');
      const textStyle = main && {
        color: main.color,
        effects: main.effects,
        fontFamily: main.fontFamily,
        fontSize: main.fontSize,
        fontWeight: main.fontWeight,
        maxWidthPercent: main.maxWidthPercent,
        offsetX: main.offsetX,
        offsetY: main.offsetY,
        readabilityMode: main.readabilityMode,
        readabilityStrength: main.readabilityStrength,
      };
      return {
        id,
        index: page.index,
        role: page.role,
        number: page.role === 'body' ? page.index - Number(script.hasTitle) : null,
        text: main?.text || '',
        scene: board.scenes[id] || '',
        hasImage: !source.startsWith('blank://'),
        printOnly: isPagePrintOnly(state, page.index),
        textStyle,
        imageAdjustments,
      };
    }),
  };
}

function workspaceStoryPage(snapshot: ProjectInfo, language: string, pageId: string) {
  const state = resolveProjectLanguageState(snapshot.state, language);
  const index = getStoryboard(state).page_ids.indexOf(pageId);
  if (index === -1) throw new Error(`STUDIO_PAGE_MISSING: ${pageId}`);
  const pages = buildStoryPages(state, state.visible_images.map(workspaceImageUrl));
  return { state, page: pages[index] };
}

function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

export async function previewWorkspacePage(snapshot: ProjectInfo, language: string, pageId: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const { state, page } = workspaceStoryPage(snapshot, language, pageId);
  try {
    await waitForProjectFonts(state);
    signal?.throwIfAborted();
    // Keep the render and its intermediate artwork raster bounded before PNG encoding.
    const canvas = await renderStoryPageToCanvas(page, PREVIEW_MAX_DIMENSION, signal);
    try {
      return canvas.toDataURL('image/png');
    } finally {
      releaseCanvas(canvas);
    }
  } catch {
    signal?.throwIfAborted();
    throw new Error('STUDIO_PREVIEW_FAILED');
  }
}

function cropCharacterReference(artwork: HTMLCanvasElement, box: StudioCharacterBox): string | undefined {
  const left = Math.floor(artwork.width * box.left / STUDIO_CHARACTER_BOX_SCALE);
  const top = Math.floor(artwork.height * box.top / STUDIO_CHARACTER_BOX_SCALE);
  const right = Math.ceil(artwork.width * box.right / STUDIO_CHARACTER_BOX_SCALE);
  const bottom = Math.ceil(artwork.height * box.bottom / STUDIO_CHARACTER_BOX_SCALE);
  const cropWidth = right - left;
  const cropHeight = bottom - top;
  const [width, height] = boundedRasterSize(cropWidth, cropHeight, CHARACTER_REFERENCE_MAX_DIMENSION);
  const crop = document.createElement('canvas');
  crop.width = width;
  crop.height = height;
  try {
    const context = crop.getContext('2d');
    if (!context) return undefined;
    context.drawImage(artwork, left, top, cropWidth, cropHeight, 0, 0, width, height);
    const dataUrl = crop.toDataURL('image/png');
    return dataUrl.startsWith('data:image/png;base64,') ? dataUrl : undefined;
  } finally {
    releaseCanvas(crop);
  }
}

export async function* renderCharacterReferenceCrops(
  snapshot: ProjectInfo,
  language: string,
  pageId: string,
  boxes: (StudioCharacterBox | null)[],
  signal?: AbortSignal,
): AsyncGenerator<string | undefined> {
  signal?.throwIfAborted();
  let artwork: HTMLCanvasElement | undefined;
  if (boxes.some(box => box !== null)) {
    const { page } = workspaceStoryPage(snapshot, language, pageId);
    if (page.image.source.startsWith('blank://')) throw new Error('STUDIO_INVALID_CHARACTER_EXTRACTION');
    const [width, height] = boundedRasterSize(page.width, page.height, PREVIEW_MAX_DIMENSION);
    // Scale the rounded preview raster so normalized boxes map to the exact same page geometry.
    artwork = await renderStoryPageArtworkToCanvas({ ...page, width: width * CHARACTER_ARTWORK_SCALE, height: height * CHARACTER_ARTWORK_SCALE },
      PREVIEW_MAX_DIMENSION * CHARACTER_ARTWORK_SCALE, signal).catch(() => {
      signal?.throwIfAborted();
      return undefined;
    });
  }
  try {
    for (const box of boxes) {
      signal?.throwIfAborted();
      let dataUrl: string | undefined;
      if (box && artwork) {
        try {
          dataUrl = cropCharacterReference(artwork, box);
        } catch {
          // The remaining cards can still retain their text or other valid crops.
        }
      }
      yield dataUrl;
    }
  } finally {
    if (artwork) releaseCanvas(artwork);
  }
}
