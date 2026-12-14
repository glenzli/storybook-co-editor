import type { ImageAdjustments, PageSettings, ProjectLanguage, ProjectState } from '../project/model';
import { getProjectLanguage, updateProjectLanguage } from '../project/languages';
import { getStoryboard, isStoryPlaceholder, newStoryPageId, storyPlaceholder } from '../project/storyboard';
import { hasStoryTitle, remapStoryBodyPages, replaceStoryPageText } from '../story/script';

export type PageIndexMapping = (oldIndex: number) => number | null;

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

export function hasPlannedPages(state: ProjectState): boolean {
  return state.storyboard?.page_ids.some(id => id.startsWith('draft-')) === true
    || state.visible_images.some(isStoryPlaceholder);
}

/** Apply one index mapping to the visible collection and every page-owned field. */
export function changePageCollection(
  state: ProjectState,
  visibleImages: string[],
  mapping: PageIndexMapping,
  insertedIds: Record<number, string> = {},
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
  if (moved && mapping(0) === 0) {
    const moveScript = (script: string) => (!hasStoryTitle(script) || mapping(1) === 1)
      ? remapStoryBodyPages(script, previousCount, visibleImages.length, mapping) : script;
    if (remapped.languages) {
      remapped.languages = Object.fromEntries(Object.entries(remapped.languages).map(([tag, content]) => [
        tag, { ...content, script: moveScript(content.script) },
      ]));
    }
    if (typeof state.global_script === 'string') {
      updates.global_script = moveScript(state.global_script);
    }
  }
  return { ...remapped, ...updates };
}

function remappedStoryboard(board: ReturnType<typeof getStoryboard>, ids: string[]) {
  const retained = new Set(ids);
  return {
    ...board,
    page_ids: ids,
    scenes: Object.fromEntries(Object.entries(board.scenes).filter(([id]) => retained.has(id))),
  };
}

export function insertPages(
  state: ProjectState,
  index: number,
  incoming: { filename: string; id?: string }[],
): Partial<ProjectState> {
  const start = Math.max(0, Math.min(index, state.visible_images.length));
  const images = [...state.visible_images];
  images.splice(start, 0, ...incoming.map(page => page.filename));
  const insertedIds = Object.fromEntries(incoming.flatMap((page, i) => page.id ? [[start + i, page.id]] : []));
  return changePageCollection(state, images, old => old < start ? old : old + incoming.length, insertedIds);
}

export function movePage(state: ProjectState, from: number, to: number): Partial<ProjectState> {
  const count = state.visible_images.length;
  if (from < 0 || from >= count || to < 0 || to >= count) return {};
  if (hasPlannedPages(state)) {
    const front = getFrontMatterPageCount(state);
    if (from < front) return {};
    to = Math.max(to, front);
  }
  if (from === to) return {};
  const images = [...state.visible_images];
  const [image] = images.splice(from, 1);
  images.splice(to, 0, image);
  return changePageCollection(state, images, createMoveMapping(from, to));
}

export function deletePage(state: ProjectState, index: number): Partial<ProjectState> {
  const target = state.visible_images[index];
  if (target === undefined) return {};
  if (hasPlannedPages(state) && index < getFrontMatterPageCount(state) && state.visible_images.length > 1) {
    return {};
  }
  const images = state.visible_images.filter((_filename, i) => i !== index);
  const updates = changePageCollection(state, images, old => old === index ? null : old < index ? old : old - 1);
  const inUse = images.includes(target) || state.storyboard?.references.includes(target);
  if (!target.startsWith('blank://') && !inUse && !state.trashed_images.includes(target)) {
    updates.trashed_images = [...state.trashed_images, target];
  }
  return updates;
}

export function replacePageArtwork(state: ProjectState, index: number, filename: string): Partial<ProjectState> {
  const previous = state.visible_images[index];
  if (previous === undefined || previous === filename) return {};
  const visibleImages = [...state.visible_images];
  visibleImages[index] = filename;
  const trash = state.trashed_images.filter(image => image !== filename);
  if (!previous.startsWith('blank://') && !visibleImages.includes(previous)
      && !state.storyboard?.references.includes(previous) && !trash.includes(previous)) {
    trash.push(previous);
  }
  return { visible_images: visibleImages, trashed_images: trash };
}

export function insertStoryPage(state: ProjectState, afterIndex: number | null, language: string) {
  const front = getFrontMatterPageCount(state);
  const id = newStoryPageId(true);
  const requiredPages = Math.max(front - state.visible_images.length, 0) + 1;
  const pages = Array.from({ length: requiredPages }, (_item, i) => {
    const pageId = i === requiredPages - 1 ? id : newStoryPageId(true);
    return { id: pageId, filename: storyPlaceholder(pageId) };
  });
  const target = Math.max(front, afterIndex === null ? state.visible_images.length : afterIndex + 1);
  const updates = insertPages(state, target, pages);
  const next = { ...state, ...updates };
  let script = getProjectLanguage(next, language).script;
  if (target >= state.visible_images.length) {
    script = remapStoryBodyPages(script, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, index => (
      index < target ? index : index + 1
    ));
  }
  script = replaceStoryPageText(script, target, '', true);
  return { id, updates: { ...updates, ...updateProjectLanguage(next, language, { script }) } };
}
