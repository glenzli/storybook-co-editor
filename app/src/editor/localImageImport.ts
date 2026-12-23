import type { ProjectState } from '../project/model';
import { canAutoSizeCanvas } from '../project/canvasSize';
import { getStoryboard, isStoryPlaceholder } from '../project/storyboard';
import { adoptPageRegionArtwork, getActiveArtworkSources, getPageComposition, requiresPageComposition } from '../project/pageComposition';
import { getFrontMatterPageCount, getPageInsertionIndex, insertPages, replacePageArtwork } from './pageCollection';

export interface ImportedImage {
  filename: string;
  width: number;
  height: number;
  status: 'new' | 'duplicate' | 'trashed';
}

export interface ImageImportResult {
  images: ImportedImage[];
  failures: { name: string; error: string }[];
}

export type ImageImportMode = 'fill-or-insert' | 'new-pages' | 'region' | 'artwork';

export interface ImageImportAnchor {
  pageId: string | null;
  regionId?: string;
  source?: string;
}

function initialArtworkCanvasSize(state: ProjectState, image: ImportedImage): Partial<ProjectState> {
  const newFrontMatter = state.visible_images.length === 2 && getFrontMatterPageCount(state) === 2
    && state.visible_images.every(isStoryPlaceholder);
  return (state.visible_images.length === 0 || newFrontMatter) && canAutoSizeCanvas(state)
    ? { canvas_width: image.width, canvas_height: image.height } : {};
}

export function planAnchoredRegionImageImport(state: ProjectState, images: ImportedImage[], anchor: ImageImportAnchor) {
  if (!anchor.pageId || !anchor.regionId) throw new Error('REGION_NOT_FOUND');
  const index = getStoryboard(state).page_ids.indexOf(anchor.pageId);
  const region = getPageComposition(state, anchor.pageId)?.image_regions.find(item => item.id === anchor.regionId);
  if (index < 0 || !region || region.source !== anchor.source) throw new Error('REGION_IMAGE_SOURCE_CHANGED');
  if (images.length > 1) throw new Error('IMAGE_IMPORT_REGION_SINGLE');
  const image = images[0];
  // Native import reports 'trashed' only for artwork in the legacy physical
  // trash folder. A duplicate/new root asset can intentionally be reused in
  // this exact region even if the project lists it as logically trashed.
  const trashed = image?.status === 'trashed' ? 1 : 0;
  const duplicates = image && !trashed && region.source === image.filename ? 1 : 0;
  const added = image && !trashed && !duplicates ? 1 : 0;
  return {
    updates: added ? adoptPageRegionArtwork(state, anchor.pageId, region.id, image.filename) : {},
    added, duplicates, trashed, selectedIndex: added ? index : null,
  };
}

/** Replace the explicitly captured artwork only, regardless of reuse elsewhere in the project. */
function planAnchoredArtworkImageImport(state: ProjectState, images: ImportedImage[], anchor: ImageImportAnchor) {
  const index = anchor.pageId ? getStoryboard(state).page_ids.indexOf(anchor.pageId) : -1;
  if (index < 0 || !anchor.pageId) throw new Error('PAGE_NOT_FOUND');
  if (requiresPageComposition(state, anchor.pageId)) {
    if (!anchor.regionId) throw new Error('PAGE_REGION_TARGET_REQUIRED');
    return planAnchoredRegionImageImport(state, images, anchor);
  }
  if (anchor.regionId) throw new Error('STALE_PROJECT_STATE');
  const filename = state.visible_images[index];
  const source = filename && !filename.startsWith('blank://') ? filename : undefined;
  if (source !== anchor.source) throw new Error('STALE_PROJECT_STATE');
  if (images.length > 1) throw new Error('IMAGE_IMPORT_REGION_SINGLE');
  const image = images[0];
  const trashed = image?.status === 'trashed' ? 1 : 0;
  const duplicates = image && !trashed && source === image.filename ? 1 : 0;
  const added = image && !trashed && !duplicates ? 1 : 0;
  return {
    updates: added ? { ...replacePageArtwork(state, index, image.filename), ...initialArtworkCanvasSize(state, image) } : {},
    added, duplicates, trashed, selectedIndex: added ? index : null,
  };
}

export function planAnchoredImageImport(
  state: ProjectState,
  images: ImportedImage[],
  anchor: ImageImportAnchor,
  mode: ImageImportMode,
) {
  if (mode === 'artwork') return planAnchoredArtworkImageImport(state, images, anchor);
  if (mode === 'region' || (mode === 'fill-or-insert' && anchor.regionId)) {
    return planAnchoredRegionImageImport(state, images, anchor);
  }
  const index = anchor.pageId === null ? -1 : getStoryboard(state).page_ids.indexOf(anchor.pageId);
  if (mode === 'new-pages' && anchor.pageId !== null && index < 0) throw new Error('PAGE_NOT_FOUND');
  // Do not fill a different placeholder if the intended page changed while files were being read.
  const changed = index >= 0 && state.visible_images[index] !== anchor.source;
  return planImageImport(state, images, index < 0 ? null : index, mode, changed);
}

export function planImageImport(
  state: ProjectState,
  images: ImportedImage[],
  afterIndex: number | null,
  mode: ImageImportMode = 'fill-or-insert',
  forceInsert = false,
) {
  if (mode === 'region') throw new Error('REGION_NOT_FOUND');
  if (mode === 'artwork') throw new Error('PAGE_NOT_FOUND');
  const visible = getActiveArtworkSources(state);
  const trash = new Set(state.trashed_images);
  const added: ImportedImage[] = [];
  let duplicates = 0;
  let trashed = 0;
  for (const image of images) {
    if (image.status === 'trashed' || mode === 'fill-or-insert' && trash.has(image.filename)) {
      trashed += 1;
    } else if (mode === 'fill-or-insert' && visible.has(image.filename)) {
      duplicates += 1;
    } else {
      visible.add(image.filename);
      added.push(image);
    }
  }
  const insertionIndex = getPageInsertionIndex(state, afterIndex);
  const fillsPlaceholder = mode === 'fill-or-insert' && !forceInsert && added.length > 0 && afterIndex !== null
    && state.visible_images[afterIndex]?.startsWith('blank://')
    && !requiresPageComposition(state, getStoryboard(state).page_ids[afterIndex]);
  const fill = fillsPlaceholder ? replacePageArtwork(state, afterIndex, added[0].filename) : {};
  const appended = fillsPlaceholder ? added.slice(1) : added;
  const updates: Partial<ProjectState> = appended.length > 0
    ? { ...fill, ...insertPages({ ...state, ...fill }, insertionIndex, appended, mode === 'new-pages' || forceInsert) } : fill;
  if (added.length > 0) Object.assign(updates, initialArtworkCanvasSize(state, added[0]));
  const filledIndex = fillsPlaceholder && afterIndex !== null
    ? afterIndex + (insertionIndex <= afterIndex ? appended.length : 0) : null;
  return {
    updates,
    added: added.length,
    duplicates,
    trashed,
    selectedIndex: added.length > 0 ? filledIndex ?? insertionIndex : null,
  };
}
