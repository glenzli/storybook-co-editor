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

export type ImageImportMode = 'fill-or-insert' | 'new-pages' | 'region';

export interface ImageImportAnchor {
  pageId: string | null;
  regionId?: string;
  source?: string;
}

export function planAnchoredRegionImageImport(state: ProjectState, images: ImportedImage[], anchor: ImageImportAnchor) {
  if (!anchor.pageId || !anchor.regionId) throw new Error('REGION_NOT_FOUND');
  const index = getStoryboard(state).page_ids.indexOf(anchor.pageId);
  const region = getPageComposition(state, anchor.pageId)?.image_regions.find(item => item.id === anchor.regionId);
  if (index < 0 || !region || region.source !== anchor.source) throw new Error('REGION_IMAGE_SOURCE_CHANGED');
  if (images.length > 1) throw new Error('IMAGE_IMPORT_REGION_SINGLE');
  const image = images[0];
  const trashed = image && (image.status === 'trashed' || state.trashed_images.includes(image.filename)) ? 1 : 0;
  const duplicates = image && !trashed && region.source === image.filename ? 1 : 0;
  const added = image && !trashed && !duplicates ? 1 : 0;
  return {
    updates: added ? adoptPageRegionArtwork(state, anchor.pageId, region.id, image.filename) : {},
    added, duplicates, trashed, selectedIndex: added ? index : null,
  };
}

export function planAnchoredImageImport(
  state: ProjectState,
  images: ImportedImage[],
  anchor: ImageImportAnchor,
  mode: ImageImportMode,
) {
  if (mode === 'region' || (mode === 'fill-or-insert' && anchor.regionId)) {
    return planAnchoredRegionImageImport(state, images, anchor);
  }
  const index = anchor.pageId === null ? -1 : getStoryboard(state).page_ids.indexOf(anchor.pageId);
  // Do not fill a different placeholder if the intended page changed while files were being read.
  const changed = index >= 0 && state.visible_images[index] !== anchor.source;
  return planImageImport(state, images, index < 0 ? null : index, changed ? 'new-pages' : mode);
}

export function planImageImport(
  state: ProjectState,
  images: ImportedImage[],
  afterIndex: number | null,
  mode: ImageImportMode = 'fill-or-insert',
) {
  if (mode === 'region') throw new Error('REGION_NOT_FOUND');
  const visible = getActiveArtworkSources(state);
  const trash = new Set(state.trashed_images);
  const added: ImportedImage[] = [];
  let duplicates = 0;
  let trashed = 0;
  for (const image of images) {
    if (image.status === 'trashed' || trash.has(image.filename)) {
      trashed += 1;
    } else if (visible.has(image.filename)) {
      duplicates += 1;
    } else {
      visible.add(image.filename);
      added.push(image);
    }
  }
  const insertionIndex = getPageInsertionIndex(state, afterIndex);
  const fillsPlaceholder = mode === 'fill-or-insert' && added.length > 0 && afterIndex !== null
    && state.visible_images[afterIndex]?.startsWith('blank://')
    && !requiresPageComposition(state, getStoryboard(state).page_ids[afterIndex]);
  const fill = fillsPlaceholder ? replacePageArtwork(state, afterIndex, added[0].filename) : {};
  const appended = fillsPlaceholder ? added.slice(1) : added;
  const updates: Partial<ProjectState> = appended.length > 0
    ? { ...fill, ...insertPages({ ...state, ...fill }, insertionIndex, appended, mode === 'new-pages') } : fill;
  const newFrontMatter = state.visible_images.length === 2 && getFrontMatterPageCount(state) === 2
    && state.visible_images.every(isStoryPlaceholder);
  if (added.length > 0 && (state.visible_images.length === 0 || newFrontMatter) && canAutoSizeCanvas(state)) {
    updates.canvas_width = added[0].width;
    updates.canvas_height = added[0].height;
  }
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
