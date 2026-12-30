import { sameProjectValue } from './history';
import type { IllustrationBaseline, IllustrationContinuity, ImageAdjustments, PageImageRegion, ProjectState } from './model';
import { getArtworkTrashAfterChange, getPageComposition, isArtworkSource, pageCompositionSource, requiresPageComposition } from './pageComposition';
import { getIllustrationBaseline, getIllustrationContinuity, getStoryboard, LEGACY_ILLUSTRATION_SLOT, storyPlaceholder } from './storyboard';

export interface ArtworkLocation {
  pageId: string;
  regionId?: string;
}

export interface ArtworkTransfer {
  mode: 'move' | 'swap';
  from: ArtworkLocation;
  to: ArtworkLocation;
}

interface ArtworkContent {
  source?: string;
  scene: string;
  adjustments?: ImageAdjustments;
  baseline?: IllustrationBaseline;
  continuity?: IllustrationContinuity;
}

export interface ArtworkSlot {
  location: ArtworkLocation;
  frame: PageImageRegion;
  createFrame?: true;
}

export function getArtworkSlots(state: ProjectState, pageId: string): ArtworkSlot[] {
  const composition = getPageComposition(state, pageId);
  if (!composition) return [];
  const useRegion = requiresPageComposition(state, pageId);
  if (composition.image_regions.length) return composition.image_regions.map(frame => ({
    location: { pageId, ...(useRegion && { regionId: frame.id }) }, frame,
  }));

  return [{ location: { pageId }, createFrame: true,
    frame: { id: '', name: '', rect: { x: 0, y: 0, width: 1, height: 1 }, scene: '', fit: 'contain' } }];
}

export function sameArtworkLocation(a: ArtworkLocation, b: ArtworkLocation) {
  return a.pageId === b.pageId && a.regionId === b.regionId;
}

function resolveSlot(state: ProjectState, location: ArtworkLocation) {
  const slots = getArtworkSlots(state, location.pageId);
  return location.regionId === undefined && slots.length === 1
    ? slots[0] : slots.find(slot => sameArtworkLocation(slot.location, location));
}

function slotContent(board: ReturnType<typeof getStoryboard>, slot: ArtworkSlot, stored: boolean): ArtworkContent {
  const { source, scene, adjustments } = slot.frame;
  const { pageId, regionId } = slot.location;
  // The canvas background belongs to the page, including when it was stored in legacy image adjustments.
  const filters = adjustments && { ...adjustments };
  if (filters) delete filters.bg_color;
  return {
    source, scene, adjustments: filters && Object.keys(filters).length ? filters : undefined,
    baseline: getIllustrationBaseline(board, pageId, stored ? regionId : undefined),
    continuity: getIllustrationContinuity(board, pageId, stored ? regionId : undefined),
  };
}

/** A preview or AI turn may be applied after unrelated pages changed, but only to these same slots. */
export function artworkTransferBasis(state: ProjectState, transfer: ArtworkTransfer) {
  const board = getStoryboard(state);
  return [transfer.from, transfer.to].map(location => {
    const slot = resolveSlot(state, location);
    if (!slot) return null;
    const stored = Boolean(state.page_compositions?.[location.pageId]);
    return { slot, stored, content: slotContent(board, slot, stored) };
  });
}

function setSlotData<T>(pages: Record<string, Record<string, T>> | undefined, pageId: string, slot: string, value?: T) {
  const result = { ...pages };
  const entries = { ...result[pageId] };
  if (value === undefined) delete entries[slot];
  else entries[slot] = value;
  if (Object.keys(entries).length) result[pageId] = entries;
  else delete result[pageId];
  return Object.keys(result).length ? result : undefined;
}

/** Apply both assignments against one original state. Frame IDs and all page-owned data stay in place. */
export function applyArtworkTransfer(state: ProjectState, transfer: ArtworkTransfer): { state: ProjectState; transfer: ArtworkTransfer } {
  const from = resolveSlot(state, transfer.from);
  const to = resolveSlot(state, transfer.to);
  if (!from || !to) throw new Error('ARTWORK_TRANSFER_TARGET');
  if (sameArtworkLocation(from.location, to.location)) throw new Error('ARTWORK_TRANSFER_SAME_TARGET');
  const board = getStoryboard(state);
  const fromContent = slotContent(board, from, Boolean(state.page_compositions?.[from.location.pageId]));
  const toContent = slotContent(board, to, Boolean(state.page_compositions?.[to.location.pageId]));
  if (!isArtworkSource(fromContent.source)) throw new Error('ARTWORK_TRANSFER_SOURCE_EMPTY');
  if (isArtworkSource(toContent.source) !== (transfer.mode === 'swap')) throw new Error('ARTWORK_TRANSFER_DESTINATION');
  if (sameProjectValue(fromContent, toContent)) throw new Error('ARTWORK_TRANSFER_IDENTICAL');

  const next = { ...state, storyboard: board, visible_images: [...state.visible_images],
    image_adjustments: { ...state.image_adjustments }, page_compositions: { ...state.page_compositions } };
  const assign = (slot: ArtworkSlot, content: ArtworkContent): ArtworkLocation => {
    const { pageId } = slot.location;
    const index = board.page_ids.indexOf(pageId);
    const composition = next.page_compositions[pageId];
    let regionId: string | undefined;
    if (composition) {
      regionId = slot.location.regionId;
      const image_regions = [...composition.image_regions];
      if (slot.createFrame) {
        const reserved = new Set([...composition.text_regions.map(region => region.id), ...(composition.retired_region_ids ?? [])]);
        let number = 1;
        while (reserved.has(`image-${number}`)) number += 1;
        regionId = `image-${number}`;
        image_regions.push({ ...slot.frame, id: regionId, name: `Image ${number}`,
          source: content.source, scene: content.scene, adjustments: content.adjustments });
      } else {
        const position = image_regions.findIndex(region => region.id === regionId);
        image_regions[position] = { ...image_regions[position], source: content.source, scene: content.scene, adjustments: content.adjustments };
      }
      const updated = { ...composition, image_regions };
      next.page_compositions[pageId] = updated;
      next.visible_images[index] = pageCompositionSource(updated, pageId, content.source ?? storyPlaceholder(pageId));
    } else {
      next.visible_images[index] = content.source || storyPlaceholder(pageId);
      if (content.scene) board.scenes[pageId] = content.scene;
      else delete board.scenes[pageId];
      const bg_color = next.image_adjustments[String(index)]?.bg_color;
      if (bg_color || content.adjustments) next.image_adjustments[String(index)] = { ...content.adjustments, ...(bg_color && { bg_color }) };
      else delete next.image_adjustments[String(index)];
    }
    const owner = regionId ?? LEGACY_ILLUSTRATION_SLOT;
    board.illustration_baselines = setSlotData(board.illustration_baselines, pageId, owner, content.baseline);
    board.illustration_continuity = setSlotData(board.illustration_continuity, pageId, owner, content.continuity);
    const effectiveRegion = regionId ?? slot.location.regionId;
    return { pageId, ...(effectiveRegion && { regionId: effectiveRegion }) };
  };
  const source = assign(from, transfer.mode === 'swap' ? toContent : { scene: '' });
  const destination = assign(to, fromContent);
  return { state: { ...next, trashed_images: getArtworkTrashAfterChange(state, next) },
    transfer: { mode: transfer.mode, from: source, to: destination } };
}
