import type { ImageAdjustments, PageSettings, ProjectLanguage, ProjectState } from '../project/model';
import { getDefaultProjectLanguage, getProjectLanguage, updateProjectLanguage } from '../project/languages';
import { blankPageSource, isBackCoverPage, isStoryDraftPlaceholder, setPagePrintOnly } from '../project/pageSettings';
import { getStoryboard, isStoryPlaceholder, newStoryPageId, storyPlaceholder } from '../project/storyboard';
import {
  adoptPageRegionArtwork, applyPageComposition, applyPageRegionEdits, getArtworkTrashAfterChange, getPageComposition,
  requiresPageComposition, synchronizePageCompositionSources,
} from '../project/pageComposition';
import { clearStoryAuthorText, clearStoryPageText, clearStoryRegionText, deleteStoryCoverBlocks, getStoryPageRole, getStoryTags, hasStoryTitle, parseStoryScript, remapStoryBodyPages, replaceStoryPageText } from '../story/script';

export type PageIndexMapping = (oldIndex: number) => number | null;
export type PageInsertionDirection = 'before' | 'after';
export type PageInsertionKind = 'story' | 'blank' | 'keep-script';
export type PageDeletionMode = 'with-script' | 'keep-script';

export interface PageInsertionRange {
  first: number;
  last: number;
}

export function remapMovedIndex(index: number, from: number, to: number): number {
  if (index === from) return to;
  if (from < to && index > from && index <= to) return index - 1;
  if (from > to && index >= to && index < from) return index + 1;
  return index;
}

export function createMoveMapping(from: number, to: number): PageIndexMapping {
  return index => remapMovedIndex(index, from, to);
}

export function remapPageIndexedState(
  projectState: ProjectState,
  itemCount: number,
  mapping: PageIndexMapping,
): Partial<Pick<ProjectState, 'image_adjustments' | 'page_text_overrides' | 'page_settings' | 'languages'>> {
  const imageAdjustments: Record<string, ImageAdjustments> = {};
  const pageSettings: Record<string, PageSettings> = {};

  const remapTextOverrides = (
    overrides: ProjectLanguage['page_text_overrides'] | ProjectState['page_text_overrides'],
  ): NonNullable<ProjectLanguage['page_text_overrides']> => {
    const result: NonNullable<ProjectLanguage['page_text_overrides']> = {};
    for (let oldIndex = 0; oldIndex < itemCount; oldIndex += 1) {
      const newIndex = mapping(oldIndex);
      if (newIndex === null) continue;
      const value = overrides?.[String(oldIndex)];
      if (value) result[String(newIndex)] = value;
    }
    return result;
  };

  for (let oldIndex = 0; oldIndex < itemCount; oldIndex += 1) {
    const newIndex = mapping(oldIndex);
    if (newIndex === null) continue;
    const oldKey = String(oldIndex);
    const newKey = String(newIndex);
    if (projectState.image_adjustments?.[oldKey]) {
      imageAdjustments[newKey] = projectState.image_adjustments[oldKey];
    }
    if (projectState.page_settings?.[oldKey]) {
      pageSettings[newKey] = projectState.page_settings[oldKey];
    }
  }

  const result: Partial<Pick<ProjectState, 'image_adjustments' | 'page_text_overrides' | 'page_settings' | 'languages'>> = {
    image_adjustments: imageAdjustments,
    page_settings: pageSettings,
  };

  if (projectState.languages) {
    result.languages = Object.fromEntries(Object.entries(projectState.languages).map(([language, content]) => [
      language,
      { ...content, page_text_overrides: remapTextOverrides(content.page_text_overrides) },
    ]));
  }
  if (projectState.page_text_overrides) {
    result.page_text_overrides = remapTextOverrides(projectState.page_text_overrides);
  }

  return result;
}

export function getFrontMatterPageCount(state: ProjectState): number {
  const scripts = Object.values(state.languages || {}).map(language => language.script);
  return scripts.concat(state.global_script || '').some(hasStoryTitle) ? 2 : 1;
}

/** Insertion slots are the indexes between existing pages, including the end. */
export function getPageInsertionRange(state: ProjectState): PageInsertionRange {
  const count = state.visible_images.length;
  const first = Math.min(getFrontMatterPageCount(state), count);
  // A configured back cover is protected when it has its own page after front matter.
  const last = count - 1 >= first && isBackCoverPage(state, count - 1) ? count - 1 : count;
  return { first, last };
}

export function getPageInsertionIndex(
  state: ProjectState,
  anchorIndex: number | null,
  direction: PageInsertionDirection = 'after',
): number {
  const { first, last } = getPageInsertionRange(state);
  const requested = anchorIndex === null ? state.visible_images.length : anchorIndex + (direction === 'after' ? 1 : 0);
  return Math.max(first, Math.min(last, requested));
}

export function hasPlannedPages(state: ProjectState): boolean {
  return state.storyboard?.page_ids.some(id => id.startsWith('draft-')) === true
    || state.visible_images.some(isStoryPlaceholder)
    || Object.keys(state.page_compositions || {}).length > 0
    || [...Object.values(state.languages || {}).map(content => content.script), state.global_script || ''].some(script =>
      [...parseStoryScript(script).pageRegions.values()].some(slots => [...slots.keys()].some(slot => slot > 1)));
}

function hasFixedFrontMatter(state: ProjectState): boolean {
  return hasPlannedPages(state) || state.print_settings?.has_back_cover === true
    || [...Object.values(state.languages || {}).map(content => content.script), state.global_script || '']
      .some(script => getStoryTags(script).length > 0);
}

export function canDeletePage(state: ProjectState, index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < state.visible_images.length
    && (state.visible_images.length === 1 || !hasFixedFrontMatter(state) || index >= getFrontMatterPageCount(state));
}

/** Inclusive range of movable physical pages, excluding fixed front/back matter. */
export function getPageMoveRange(state: ProjectState): PageInsertionRange {
  const count = state.visible_images.length;
  return { first: hasFixedFrontMatter(state) ? getFrontMatterPageCount(state) : 0,
    last: isBackCoverPage(state, count - 1) ? count - 2 : count - 1 };
}

export function canMovePage(state: ProjectState, index: number): boolean {
  const { first, last } = getPageMoveRange(state);
  return Number.isInteger(index) && first < last && index >= first && index <= last;
}

function mapScripts(
  state: ProjectState,
  transform: (script: string) => string,
): Partial<Pick<ProjectState, 'languages' | 'global_script'>> {
  const updates: Partial<Pick<ProjectState, 'languages' | 'global_script'>> = {};
  if (state.languages) {
    updates.languages = Object.fromEntries(Object.entries(state.languages).map(([tag, content]) => [
      tag, { ...content, script: transform(content.script) },
    ]));
  }
  if (typeof state.global_script === 'string') {
    updates.global_script = transform(state.global_script);
  }
  return updates;
}

/** Apply one index mapping to the visible collection and every page-owned field. */
export function changePageCollection(
  state: ProjectState,
  visibleImages: string[],
  mapping: PageIndexMapping,
  insertedIds: Record<number, string> = {},
  remapScripts = true,
): Partial<ProjectState> {
  const previousCount = state.visible_images.length;
  const board = getStoryboard(state);
  const nextIds: string[] = [];
  board.page_ids.forEach((id, index) => {
    const target = mapping(index);
    if (target !== null) nextIds[target] = id;
  });
  const ids = visibleImages.map((_filename, index) => nextIds[index] ?? insertedIds[index] ?? newStoryPageId());
  const moved = board.page_ids.some((_id, index) => mapping(index) !== index);
  const remapped = remapPageIndexedState(state, previousCount, mapping);
  const updates: Partial<ProjectState> = { visible_images: visibleImages, storyboard: remappedStoryboard(board, ids) };
  const retained = new Set(ids);
  if (state.page_compositions) {
    updates.page_compositions = Object.fromEntries(Object.entries(state.page_compositions).filter(([id]) => retained.has(id)));
  }
  const keepRegionOverrides = (overrides: ProjectLanguage['region_text_overrides']) => overrides
    && Object.fromEntries(Object.entries(overrides).filter(([key]) => retained.has(key.split('/')[0])));
  if (remapped.languages) {
    remapped.languages = Object.fromEntries(Object.entries(remapped.languages).map(([tag, content]) => [
      tag, { ...content, ...(content.region_text_overrides && { region_text_overrides: keepRegionOverrides(content.region_text_overrides) }) },
    ]));
  }
  if (state.region_text_overrides) updates.region_text_overrides = keepRegionOverrides(state.region_text_overrides);
  if (remapScripts && moved && mapping(0) === 0) {
    const moveScript = (script: string) => (!hasStoryTitle(script) || mapping(1) === 1)
      ? remapStoryBodyPages(script, previousCount, visibleImages.length, mapping) : script;
    Object.assign(updates, mapScripts({ ...state, ...remapped }, moveScript));
  }
  const next = { ...state, ...remapped, ...updates };
  return { ...remapped, ...updates, ...synchronizePageCompositionSources(next) };
}

function remappedStoryboard(board: ReturnType<typeof getStoryboard>, ids: string[]) {
  const retained = new Set(ids);
  const { illustration_continuity, illustration_baselines, ...materials } = board;
  const continuity = illustration_continuity && Object.fromEntries(Object.entries(illustration_continuity).filter(([id]) => retained.has(id)));
  const baselines = illustration_baselines && Object.fromEntries(Object.entries(illustration_baselines).filter(([id]) => retained.has(id)));
  return {
    ...materials,
    page_ids: ids,
    scenes: Object.fromEntries(Object.entries(board.scenes).filter(([id]) => retained.has(id))),
    ...(continuity && Object.keys(continuity).length > 0 && { illustration_continuity: continuity }),
    ...(baselines && Object.keys(baselines).length > 0 && { illustration_baselines: baselines }),
  };
}

export function insertPages(
  state: ProjectState,
  index: number,
  incoming: { filename: string; id?: string }[],
  shiftUnplacedText = false,
  remapScripts = true,
): Partial<ProjectState> {
  const start = Math.max(0, Math.min(index, state.visible_images.length));
  const images = [...state.visible_images];
  images.splice(start, 0, ...incoming.map(page => page.filename));
  const insertedIds = Object.fromEntries(incoming.flatMap((page, i) => page.id ? [[start + i, page.id]] : []));
  const updates = changePageCollection(state, images, old => old < start ? old : old + incoming.length, insertedIds, remapScripts);
  if (remapScripts && shiftUnplacedText && start === state.visible_images.length) {
    // At the end, ordinary artwork imports can materialize captions that already exist.
    // An explicit new page instead opens a new body slot, even in the unplaced manuscript.
    const bodyStart = Math.max(start, getFrontMatterPageCount(state));
    const bodyCount = Math.max(0, images.length - bodyStart);
    if (bodyCount > 0) {
      Object.assign(updates, mapScripts({ ...state, ...updates }, script => (
        remapStoryBodyPages(script, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, old => (
          old < bodyStart ? old : old + bodyCount
        ))
      )));
    }
  }
  return updates;
}

export function movePage(state: ProjectState, from: number, to: number): Partial<ProjectState> {
  const count = state.visible_images.length;
  if (!canMovePage(state, from) || !Number.isInteger(to) || to < 0 || to >= count) return {};
  const { first, last } = getPageMoveRange(state);
  to = Math.max(first, Math.min(last, to));
  if (from === to) return {};
  const images = [...state.visible_images];
  const [image] = images.splice(from, 1);
  images.splice(to, 0, image);
  return changePageCollection(state, images, createMoveMapping(from, to));
}

export function deletePage(state: ProjectState, index: number, mode: PageDeletionMode = 'with-script'): Partial<ProjectState> {
  if (!canDeletePage(state, index)) return {};
  const images = state.visible_images.filter((_filename, i) => i !== index);
  const updates = changePageCollection(state, images, old => old === index ? null : old < index ? old : old - 1,
    {}, mode === 'with-script');
  if (index === 0 && mode === 'with-script') {
    Object.assign(updates, mapScripts({ ...state, ...updates }, deleteStoryCoverBlocks));
  }
  if (isBackCoverPage(state, index) && state.print_settings) {
    updates.print_settings = { ...state.print_settings, has_back_cover: false };
  }
  const trash = getArtworkTrashAfterChange(state, { ...state, ...updates });
  if (trash.length !== state.trashed_images.length || trash.some((source, i) => source !== state.trashed_images[i])) {
    updates.trashed_images = trash;
  }
  return updates;
}

export function replacePageArtwork(state: ProjectState, index: number, filename: string): Partial<ProjectState> {
  const previous = state.visible_images[index];
  if (previous === undefined || previous === filename) return {};
  const id = getStoryboard(state).page_ids[index];
  if (requiresPageComposition(state, id)) {
    const composition = getPageComposition(state, id);
    if (composition?.image_regions.length !== 1) throw new Error('PAGE_REGION_TARGET_REQUIRED');
    return adoptPageRegionArtwork(state, id, composition.image_regions[0].id, filename);
  }
  const visibleImages = [...state.visible_images];
  visibleImages[index] = filename;
  const storyboard = state.storyboard?.page_ids[index] === id && !state.storyboard.illustration_continuity
    ? state.storyboard : getStoryboard({ ...state, visible_images: visibleImages });
  const updates = { visible_images: visibleImages, storyboard };
  return { ...updates, trashed_images: getArtworkTrashAfterChange(state, { ...state, ...updates }) };
}

export function insertBlankPage(state: ProjectState, anchorIndex: number | null, direction: PageInsertionDirection = 'after') {
  const id = newStoryPageId();
  const index = getPageInsertionIndex(state, anchorIndex, direction);
  const updates = insertPages(state, index, [{ id, filename: blankPageSource(id) }], true);
  return { id, updates: { ...updates, page_settings: setPagePrintOnly(updates.page_settings, index, true) } };
}

/** Add one physical slot without shifting any of the existing manuscript labels. */
export function insertPageKeepingScript(state: ProjectState, anchorIndex: number | null, direction: PageInsertionDirection = 'after') {
  const id = newStoryPageId(true);
  const index = getPageInsertionIndex(state, anchorIndex, direction);
  const updates = insertPages(state, index, [{ id, filename: storyPlaceholder(id) }], false, false);
  return { id, updates };
}

export function insertStoryPage(
  state: ProjectState,
  anchorIndex: number | null,
  language: string,
  direction: PageInsertionDirection = 'after',
) {
  const front = getFrontMatterPageCount(state);
  const id = newStoryPageId(true);
  const requiredPages = Math.max(front - state.visible_images.length, 0) + 1;
  const pages = Array.from({ length: requiredPages }, (_item, i) => {
    const pageId = i === requiredPages - 1 ? id : newStoryPageId(true);
    return { id: pageId, filename: storyPlaceholder(pageId) };
  });
  const start = getPageInsertionIndex(state, anchorIndex, direction);
  const target = start + pages.length - 1;
  const updates = insertPages(state, start, pages, true);
  const next = { ...state, ...updates };
  const script = replaceStoryPageText(getProjectLanguage(next, language).script, target, '', true);
  if (!Object.keys(next.languages || {}).length) {
    return { id, updates: { ...updates, global_script: script } };
  }
  return { id, updates: { ...updates, ...updateProjectLanguage(next, language, { script }) } };
}

function isArtwork(source?: string): source is string {
  return Boolean(source && !source.startsWith('blank://'));
}

export function pageHasArtwork(state: ProjectState, index: number): boolean {
  if (state.visible_images[index] === undefined) return false;
  const id = getStoryboard(state).page_ids[index];
  const composition = state.page_compositions?.[id];
  return composition ? composition.image_regions.some(region => isArtwork(region.source))
    : isArtwork(state.visible_images[index]);
}

/** Clear this page's illustrations while retaining the page and all of its editorial content. */
export function clearPageArtwork(state: ProjectState, index: number): Partial<ProjectState> {
  if (!pageHasArtwork(state, index)) return {};
  const board = getStoryboard(state);
  const id = board.page_ids[index];
  if (requiresPageComposition(state, id)) {
    const language = getDefaultProjectLanguage(state);
    const composition = getPageComposition(state, id, language);
    if (!composition) throw new Error('PAGE_NOT_FOUND');
    return applyPageRegionEdits(state, id, language, composition.image_regions
      .filter(region => isArtwork(region.source))
      .map(region => ({ id: region.id, kind: 'image', action: 'update', clear_artwork: true })));
  }
  const visibleImages = [...state.visible_images];
  visibleImages[index] = storyPlaceholder(id);
  const updates = { visible_images: visibleImages,
    storyboard: board.illustration_continuity ? getStoryboard({ ...state, storyboard: board, visible_images: visibleImages }) : board };
  return { ...updates, trashed_images: getArtworkTrashAfterChange(state, { ...state, ...updates }) };
}

function blankPageScript(script: string, index: number): string {
  const parsed = parseStoryScript(script);
  const slots = parsed.pageRegions.get(index);
  // A numbered page can be declared entirely by secondary captions.
  let cleared = slots && !slots.has(1) && getStoryPageRole(index, parsed.hasTitle) === 'body'
    ? replaceStoryPageText(script, index, '', true) : script;
  for (const slot of slots?.keys() || []) {
    if (slot > 1) cleared = clearStoryRegionText(cleared, index, slot);
  }
  cleared = clearStoryPageText(cleared, index);
  return index === 0 ? clearStoryAuthorText(cleared) : cleared;
}

function hasPageRegionOverrides(overrides: ProjectLanguage['region_text_overrides'], pageId: string): boolean {
  return Object.keys(overrides || {}).some(key => key.startsWith(`${pageId}/`));
}

function withoutPageRegionOverrides(overrides: ProjectLanguage['region_text_overrides'], pageId: string) {
  return overrides && Object.fromEntries(Object.entries(overrides).filter(([key]) => !key.startsWith(`${pageId}/`)));
}

/** An existing page can be made intentional blank if it has content or is still a draft. */
export function canSetStoryPageBlank(state: ProjectState, index: number): boolean {
  const source = state.visible_images[index];
  if (source === undefined) return false;
  if (isArtwork(source) || isStoryDraftPlaceholder(source, getStoryPageRole(index, getFrontMatterPageCount(state) === 2))) return true;
  const board = getStoryboard(state);
  const id = board.page_ids[index];
  const composition = state.page_compositions?.[id];
  if (composition && (composition.image_regions.length > 0 || composition.text_regions.length > 0 || Boolean(composition.decorations?.length)
      || composition.background_color !== undefined || (composition.preset !== undefined && composition.preset !== 'free'))) return true;
  if (Object.prototype.hasOwnProperty.call(board.scenes, id) || (index === 0 && state.author_name)
      || state.image_adjustments?.[String(index)]?.bg_color !== undefined
      || hasPageRegionOverrides(state.region_text_overrides, id)) return true;
  return (typeof state.global_script === 'string' && blankPageScript(state.global_script, index) !== state.global_script)
    || Object.values(state.languages || {}).some(content => blankPageScript(content.script, index) !== content.script
      || hasPageRegionOverrides(content.region_text_overrides, id));
}

/** Remove the page's content in every edition, preserving its identity and print settings. */
export function setStoryPageBlank(state: ProjectState, index: number): Partial<ProjectState> {
  if (!canSetStoryPageBlank(state, index)) return {};
  const board = getStoryboard(state);
  const id = board.page_ids[index];
  let regionUpdates: Partial<ProjectState> = {};
  if (requiresPageComposition(state, id)) {
    const composition = getPageComposition(state, id);
    if (!composition) throw new Error('PAGE_NOT_FOUND');
    const retired = [...new Set([...(composition.retired_region_ids || []),
      ...composition.image_regions.map(region => region.id), ...composition.text_regions.map(region => region.id)])];
    // Retain a tombstone so previously generated candidates cannot find their
    // retired region again when the user lays out this page anew.
    regionUpdates = applyPageComposition(state, id, {
      image_regions: [], text_regions: [], ...(retired.length && { retired_region_ids: retired }),
    });
  }
  const visibleImages = [...state.visible_images];
  visibleImages[index] = blankPageSource(id);
  const scenes = { ...board.scenes };
  delete scenes[id];
  const scripts = mapScripts(state, script => blankPageScript(script, index));
  if (scripts.languages) {
    scripts.languages = Object.fromEntries(Object.entries(scripts.languages).map(([tag, content]) => [
      tag, { ...content, ...(content.region_text_overrides && { region_text_overrides: withoutPageRegionOverrides(content.region_text_overrides, id) }) },
    ]));
  }
  const updates: Partial<ProjectState> = {
    ...regionUpdates,
    visible_images: visibleImages,
    storyboard: board.illustration_continuity || board.illustration_baselines ? getStoryboard({ ...state, ...regionUpdates, visible_images: visibleImages,
      storyboard: { ...board, scenes } }) : { ...board, scenes },
    ...scripts,
    ...(state.region_text_overrides && { region_text_overrides: withoutPageRegionOverrides(state.region_text_overrides, id) }),
    ...(index === 0 && state.author_name && { author_name: '' }),
  };
  if (state.image_adjustments) {
    const imageAdjustments = { ...state.image_adjustments };
    const current = imageAdjustments[String(index)];
    if (current?.bg_color !== undefined) {
      const adjustment = { ...current };
      delete adjustment.bg_color;
      if (Object.keys(adjustment).length) imageAdjustments[String(index)] = adjustment;
      else delete imageAdjustments[String(index)];
    }
    updates.image_adjustments = imageAdjustments;
  }
  updates.trashed_images = getArtworkTrashAfterChange(state, { ...state, ...updates });
  return updates;
}
