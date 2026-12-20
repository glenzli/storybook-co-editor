import type { ProjectState } from '../project/model';
import { canAutoSizeCanvas } from '../project/canvasSize';
import { isStoryPlaceholder } from '../project/storyboard';
import { getFrontMatterPageCount, hasPlannedPages, insertPages, replacePageArtwork } from './pageCollection';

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

export function planImageImport(
  state: ProjectState,
  images: ImportedImage[],
  afterIndex: number | null,
) {
  const visible = new Set(state.visible_images);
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
  const requestedIndex = afterIndex === null
    ? state.visible_images.length
    : Math.max(0, Math.min(state.visible_images.length, afterIndex + 1));
  const insertionIndex = hasPlannedPages(state)
    ? Math.min(state.visible_images.length, Math.max(getFrontMatterPageCount(state), requestedIndex)) : requestedIndex;
  const fillsPlaceholder = added.length > 0 && afterIndex !== null
    && state.visible_images[afterIndex]?.startsWith('blank://');
  const fill = fillsPlaceholder ? replacePageArtwork(state, afterIndex, added[0].filename) : {};
  const appended = fillsPlaceholder ? added.slice(1) : added;
  const updates: Partial<ProjectState> = appended.length > 0
    ? { ...fill, ...insertPages({ ...state, ...fill }, insertionIndex, appended) } : fill;
  const newFrontMatter = state.visible_images.length === 2 && getFrontMatterPageCount(state) === 2
    && state.visible_images.every(isStoryPlaceholder);
  if (added.length > 0 && (state.visible_images.length === 0 || newFrontMatter) && canAutoSizeCanvas(state)) {
    updates.canvas_width = added[0].width;
    updates.canvas_height = added[0].height;
  }
  return {
    updates,
    added: added.length,
    duplicates,
    trashed,
    selectedIndex: added.length > 0 ? fillsPlaceholder ? afterIndex : insertionIndex : null,
  };
}
