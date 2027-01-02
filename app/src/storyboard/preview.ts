import { resolveProjectLanguageState } from '../project/languages';
import { sameProjectValue } from '../project/history';
import type { ProjectInfo } from '../project/model';
import type { WorkspaceImageResolver } from '../project/instance';
import { isBackCoverPage, isPagePrintOnly, isPageTextHidden } from '../project/pageSettings';
import { getPageComposition, getPageRegionText, getPageRegionTextStyle, requiresPageComposition } from '../project/pageComposition';
import { getStoryboard, storyboardStyleReferences } from '../project/storyboard';
import { parseStoryScript } from '../story/script';
import { getStudioFontOptions, waitForProjectFonts } from '../utils/fonts';
import { boundedRasterSize, buildStoryPages, loadImage, renderStoryPageArtworkToCanvas, renderStoryPageToCanvas,
  resolveStoryTextTypography, type StoryTextLayer } from '../utils/storyPageRenderer';
import { STUDIO_CHARACTER_BOX_SCALE, type StudioCharacterBox, type StudioCharacterCropSource, type StudioContext, type StudioRegionContext } from './contract';

const PREVIEW_MAX_DIMENSION = 640;
const CHARACTER_ARTWORK_SCALE = 2;
const CHARACTER_REFERENCE_MAX_DIMENSION = 512;

function layerTextStyle(layer?: StoryTextLayer) {
  return layer && {
    color: layer.color,
    alignment: layer.alignment,
    effects: layer.effects,
    fontFamily: layer.fontFamily,
    fontSize: layer.fontSize,
    fontWeight: layer.fontWeight,
    ...(layer.simulateBold && { simulateBold: true }),
    lineHeightFactor: layer.lineHeightFactor,
    maxWidthPercent: layer.maxWidthPercent,
    offsetX: layer.offsetX,
    offsetY: layer.offsetY,
    readabilityMode: layer.readabilityMode,
    readabilityStrength: layer.readabilityStrength,
  };
}

export function buildStudioContext(snapshot: ProjectInfo, language: string, selectedPageId: string | null,
  systemFonts?: readonly string[], selectedRegionId?: string | null): StudioContext {
  const state = resolveProjectLanguageState(snapshot.state, language);
  const board = getStoryboard(state);
  const script = parseStoryScript(state.global_script || '');
  const selection = selectedPageId ? getPageComposition(snapshot.state, selectedPageId, language) : undefined;
  const validSelectedRegion = selectedRegionId && selection
    && [...selection.image_regions, ...selection.text_regions].some(region => region.id === selectedRegionId);
  return {
    workspaceId: snapshot.workspace_id,
    lastModified: state.last_modified,
    language,
    selectedPageId,
    selectedRegionId: validSelectedRegion ? selectedRegionId : null,
    canvasWidth: state.canvas_width,
    canvasHeight: state.canvas_height,
    author: script.author,
    coverText: script.pageText.get(0) ?? '',
    style: board.style,
    referenceCount: storyboardStyleReferences(board).length,
    characters: board.characters.map(({ id, name, description }) => ({ id, name, description })),
    fontOptions: getStudioFontOptions(state, systemFonts),
    bodyDefaultTypography: resolveStoryTextTypography(state.inner_text_settings, 20),
    pages: buildStoryPages(state).map(page => {
      const id = board.page_ids[page.index];
      const { source, ...imageAdjustments } = page.image;
      // Visual hiding is shared page presentation; AI retains reader text and style context.
      const contentLayers = page.hiddenTextLayers ?? page.textLayers;
      const main = contentLayers.find(layer => layer.id === 'main' || layer.slot === 1);
      const author = contentLayers.find(layer => layer.id === 'author' || layer.role === 'author');
      const composition = getPageComposition(snapshot.state, id, language);
      const regions: StudioRegionContext[] = composition ? [
        ...composition.image_regions.map(region => ({ ...region, kind: 'image' as const, hasImage: Boolean(region.source) })),
        ...composition.text_regions.map(region => {
          const { settings, overrides } = getPageRegionTextStyle(snapshot.state, id, region, language);
          return { kind: 'text' as const, id: region.id, name: region.name, rect: region.rect, slot: region.slot,
            role: region.role, legacy_layout: region.legacy_layout, auto_height: region.auto_height, rotation: region.rotation,
            text: getPageRegionText(snapshot.state, id, region, language), style: { ...settings, ...overrides } };
        }),
      ] : [];
      return {
        id,
        index: page.index,
        role: page.role,
        number: page.role === 'body' ? page.index - Number(script.hasTitle) : null,
        text: script.pageText.get(page.index) ?? '',
        scene: board.scenes[id] || '',
        hasImage: !source.startsWith('blank://'),
        printOnly: isPagePrintOnly(state, page.index),
        hideText: isPageTextHidden(state, page.index),
        editable: true,
        isBackCover: isBackCoverPage(state, page.index),
        textStyle: layerTextStyle(main),
        ...(author ? { authorTextStyle: layerTextStyle(author) } : {}),
        imageAdjustments,
        composed: requiresPageComposition(snapshot.state, id, language),
        layoutPreset: composition?.preset,
        regions,
        retiredRegionIds: composition?.retired_region_ids,
      };
    }),
  };
}

function workspaceStoryPage(snapshot: ProjectInfo, language: string, pageId: string, resolveImageSource: WorkspaceImageResolver) {
  const state = resolveProjectLanguageState(snapshot.state, language);
  const index = getStoryboard(state).page_ids.indexOf(pageId);
  if (index === -1) return undefined;
  const pages = buildStoryPages(state, state.visible_images.map(resolveImageSource), resolveImageSource);
  return { state, page: pages[index] };
}

export function sameWorkspacePagePreview(before: ProjectInfo, after: ProjectInfo, language: string, pageId: string): boolean {
  const renderedContent = (snapshot: ProjectInfo) => {
    const result = workspaceStoryPage(snapshot, language, pageId, filename => filename);
    if (!result) return undefined;
    const { width, height, image, imageLayers, backgroundColor, textLayers } = result.page;
    return { width, height, image, imageLayers, backgroundColor, textLayers };
  };
  const original = renderedContent(before);
  return original !== undefined && sameProjectValue(original, renderedContent(after));
}

function releaseCanvas(canvas: HTMLCanvasElement) {
  canvas.width = 0;
  canvas.height = 0;
}

export async function previewWorkspacePage(snapshot: ProjectInfo, language: string, pageId: string,
  resolveImageSource: WorkspaceImageResolver, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const result = workspaceStoryPage(snapshot, language, pageId, resolveImageSource);
  if (!result) throw new Error(`STUDIO_PAGE_MISSING: ${pageId}`);
  const { state, page } = result;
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

function cropCharacterReference(artwork: HTMLCanvasElement | HTMLImageElement, box: StudioCharacterBox): string | undefined {
  const sourceWidth = 'naturalWidth' in artwork ? artwork.naturalWidth : artwork.width;
  const sourceHeight = 'naturalHeight' in artwork ? artwork.naturalHeight : artwork.height;
  const left = Math.floor(sourceWidth * box.left / STUDIO_CHARACTER_BOX_SCALE);
  const top = Math.floor(sourceHeight * box.top / STUDIO_CHARACTER_BOX_SCALE);
  const right = Math.ceil(sourceWidth * box.right / STUDIO_CHARACTER_BOX_SCALE);
  const bottom = Math.ceil(sourceHeight * box.bottom / STUDIO_CHARACTER_BOX_SCALE);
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
  resolveImageSource: WorkspaceImageResolver,
  signal?: AbortSignal,
  cropSource: StudioCharacterCropSource = 'preview',
): AsyncGenerator<string | undefined> {
  signal?.throwIfAborted();
  let artwork: HTMLCanvasElement | HTMLImageElement | undefined;
  if (boxes.some(box => box !== null)) {
    const result = workspaceStoryPage(snapshot, language, pageId, resolveImageSource);
    if (!result) throw new Error(`STUDIO_PAGE_MISSING: ${pageId}`);
    const { page } = result;
    if (page.image.source.startsWith('blank://')) throw new Error('STUDIO_INVALID_CHARACTER_EXTRACTION');
    try {
      if (cropSource === 'artwork') {
        if (requiresPageComposition(snapshot.state, pageId, language)) throw new Error('STUDIO_REGION_REQUIRED');
        // Native artwork inspection uses the original file's aspect and no page transformations.
        artwork = await loadImage(page.image.source, signal);
      } else {
        const [width, height] = boundedRasterSize(page.width, page.height, PREVIEW_MAX_DIMENSION);
        // Scale the rounded preview raster so normalized boxes map to the exact same page geometry.
        artwork = await renderStoryPageArtworkToCanvas({ ...page, width: width * CHARACTER_ARTWORK_SCALE, height: height * CHARACTER_ARTWORK_SCALE },
          PREVIEW_MAX_DIMENSION * CHARACTER_ARTWORK_SCALE, signal);
      }
    } catch {
      signal?.throwIfAborted();
    }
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
    if (artwork && !('naturalWidth' in artwork)) releaseCanvas(artwork);
  }
}
